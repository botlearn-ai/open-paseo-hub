import assert from "node:assert/strict";
import test from "node:test";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  image,
  releaseMetadata,
  releaseNotes,
  validatePlatforms,
  verifiedCiRunNumber,
} from "./release-metadata.mjs";

const sha = "a".repeat(40);
const metadata = releaseMetadata({ sha, runNumber: 42, commitDate: "2026-12-31T23:30:00-02:00" });

test("release version uses the commit UTC month and stable workflow run number", () => {
  assert.equal(metadata.tag, "v2027.1.42");
  assert.equal(metadata.shaTag, `sha-${sha}`);
  assert.equal(metadata.image, image);
  assert.deepEqual(
    releaseMetadata({ sha, runNumber: 42, commitDate: "2027-01-01T01:30:00Z" }),
    metadata,
  );
});

test("invalid release inputs cannot enter output tags", () => {
  for (const input of [
    { sha: "main" },
    { runNumber: "1\nlatest" },
    { runNumber: 0 },
    { commitDate: "invalid" },
  ]) {
    assert.throws(() =>
      releaseMetadata({ sha, runNumber: 42, commitDate: "2026-12-14", ...input }),
    );
  }
});

test("manual releases use the successful main push CI number, even on repeat dispatch", () => {
  const run = {
    id: 123,
    run_number: 42,
    event: "push",
    head_branch: "main",
    head_sha: sha,
    path: ".github/workflows/ci.yml",
    status: "completed",
    conclusion: "success",
  };
  const gate = { name: "CI Gate", head_sha: sha, status: "completed", conclusion: "success" };
  const verify = (runs, jobs = [gate]) =>
    verifiedCiRunNumber(sha, (path) => {
      if (
        path === `actions/workflows/ci.yml/runs?event=push&branch=main&head_sha=${sha}&per_page=1`
      )
        return { workflow_runs: runs };
      assert.equal(path, "actions/runs/123/jobs?filter=latest&per_page=100");
      return { jobs };
    });
  assert.equal(verify([run]), 42);
  assert.throws(() => verify([]), /CI/);
  for (const changed of [
    { event: "pull_request" },
    { head_branch: "other" },
    { head_sha: "b".repeat(40) },
    { path: ".github/workflows/other.yml" },
    { status: "in_progress" },
    { conclusion: "failure" },
    { conclusion: "cancelled" },
    { run_number: 0 },
  ])
    assert.throws(() => verify([{ ...run, ...changed }, run]), /CI/);
  for (const jobs of [
    [],
    [{ ...gate, name: "test" }],
    [{ ...gate, head_sha: "b".repeat(40) }],
    [{ ...gate, conclusion: "skipped" }],
    [{ ...gate, conclusion: "failure" }],
  ])
    assert.throws(() => verify([run], jobs), /CI Gate/);
});

test("manifest requires both Linux architectures and permits build attestations", () => {
  const manifests = ["amd64", "arm64"].map((architecture) => ({
    platform: { os: "linux", architecture },
  }));
  assert.doesNotThrow(() => validatePlatforms({ manifests }));
  assert.doesNotThrow(() =>
    validatePlatforms({
      manifests: [...manifests, { platform: { os: "unknown", architecture: "unknown" } }],
    }),
  );
  assert.throws(() => validatePlatforms({ manifests: manifests.slice(0, 1) }));
  assert.throws(() => validatePlatforms({ manifests: [...manifests, manifests[0]] }));
  assert.throws(() => validatePlatforms({}));
});

test("notes record digest, source, upstream provenance, changes and migration warning", () => {
  const notes = releaseNotes({
    metadata,
    digest: `sha256:${"b".repeat(64)}`,
    base: "v0.12.0",
    upstream: sha,
    changes: "- Fix pairing",
    migrations: "A drizzle/0055_clear.sql",
  });
  for (const expected of [
    image,
    sha,
    "Upstream baseline",
    "Fix pairing",
    "0055_clear.sql",
    "does not undo database changes",
    "separate DevOps PR",
  ])
    assert.ok(notes.includes(expected));
  assert.throws(() => releaseNotes({ metadata, digest: "latest" }));
});

test("release contract guards publisher scope, signed digest and immutable promotion order", () => {
  const workflow = readFileSync(
    new URL("../.github/workflows/release.yml", import.meta.url),
    "utf8",
  );
  assert.equal(image, "928112001319.dkr.ecr.us-east-1.amazonaws.com/open/open-paseo-hub");
  assert.ok(workflow.includes("IMAGE: " + image));
  const registry = readFileSync(new URL("./release-registry.sh", import.meta.url), "utf8");
  assert.match(registry, /^repository=open\/open-paseo-hub$/m);
  const ci = readFileSync(new URL("../.github/workflows/ci.yml", import.meta.url), "utf8");
  assert.doesNotMatch(ci, /release\.yml|^  release:|contents: write|id-token: write/m);
  assert.match(ci, /name: CI Gate/);
  assert.match(workflow, /^on:\n  workflow_dispatch:\n/m);
  assert.doesNotMatch(workflow, /^  (push|workflow_call|workflow_run|schedule|pull_request):/m);
  assert.ok(workflow.includes("needs: verify\n    if: ${{ !inputs.verify_only }}"));
  assert.ok(workflow.includes("CI_RUN_NUMBER: ${{ needs.verify.outputs.run_number }}"));
  const verify = workflow.split("\n  release:\n")[0];
  assert.match(verify, /node scripts\/release-metadata\.mjs verify-ci/);
  assert.doesNotMatch(verify, /id-token: write|contents: write|configure-aws-credentials/);
  assert.match(
    workflow,
    /group: open-paseo-hub-release\n  queue: max\n  cancel-in-progress: false/,
  );
  assert.ok(workflow.includes("GH_REPO: ${{ github.repository }}"), "gh must target this fork");
  assert.match(workflow, /github\.repository == 'botlearn-ai\/open-paseo-hub'/);
  assert.match(workflow, /github\.event_name == 'workflow_dispatch'/);
  assert.match(workflow, /github\.ref == 'refs\/heads\/main'/);
  assert.match(workflow, /role\/open-paseo-hub-prod-us-publish/);
  assert.match(workflow, /cosign-release: v2\.6\.1/);
  assert.match(
    workflow,
    /--certificate-identity 'https:\/\/github.com\/botlearn-ai\/open-paseo-hub\/\.github\/workflows\/release.yml@refs\/heads\/main'/,
  );
  assert.match(workflow, /--certificate-github-workflow-sha "\$GITHUB_SHA"/);
  assert.ok(
    workflow.indexOf("Sign and verify image digest") <
      workflow.indexOf("Publish immutable version tag"),
  );
  assert.ok(workflow.indexOf("Publish immutable version tag") < workflow.indexOf("Promote latest"));
  assert.doesNotMatch(workflow, /npm publish|packages: write|ghcr.io/);
});

// Exercise the actual registry shell script against an isolated fake AWS CLI.
// This covers partial release retries and stale jobs without cloud credentials.
function registryFixture(t, tags = {}, main = sha) {
  const directory = mkdtempSync(join(tmpdir(), "hub-release-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const state = join(directory, "state.json");
  const output = join(directory, "output");
  writeFileSync(state, JSON.stringify(tags));
  writeFileSync(output, "");
  writeFileSync(
    join(directory, "aws"),
    `#!/usr/bin/env node
const fs = require("node:fs");
const args = process.argv.slice(2);
const state = JSON.parse(fs.readFileSync(process.env.REGISTRY_STATE, "utf8"));
const value = (flag) => args[args.indexOf(flag) + 1];
if (args[1] === "batch-get-image") {
  const id = value("--image-ids");
  if (id.startsWith("imageDigest=")) console.log(JSON.stringify({ digest: id.slice(12) }));
  else {
    const digest = state[id.slice(9)];
    console.log(JSON.stringify(digest ? { failures: [], images: [{ imageId: { imageDigest: digest } }] } : { failures: [{ failureCode: "ImageNotFound" }], images: [] }));
  }
} else if (args[1] === "put-image") {
  state[value("--image-tag")] = JSON.parse(value("--image-manifest")).digest;
  fs.writeFileSync(process.env.REGISTRY_STATE, JSON.stringify(state));
} else process.exit(1);
`,
  );
  writeFileSync(join(directory, "git"), `#!/bin/sh\nprintf '%s\trefs/heads/main\n' '${main}'\n`);
  chmodSync(join(directory, "aws"), 0o755);
  chmodSync(join(directory, "git"), 0o755);
  const digest = `sha256:${"b".repeat(64)}`;
  const run = (operation) =>
    execFileSync("bash", [new URL("release-registry.sh", import.meta.url).pathname, operation], {
      encoding: "utf8",
      env: {
        ...process.env,
        PATH: `${directory}:${process.env.PATH}`,
        REGISTRY_STATE: state,
        GITHUB_OUTPUT: output,
        GITHUB_SHA: sha,
        SHA_TAG: `sha-${sha}`,
        RELEASE_TAG: metadata.tag,
        RELEASE_DIGEST: digest,
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
  return {
    run,
    digest,
    state: () => JSON.parse(readFileSync(state, "utf8")),
    output: () => readFileSync(output, "utf8"),
  };
}

test("registry discovery handles first build and reuses an existing SHA image", (t) => {
  const first = registryFixture(t);
  first.run("discover");
  assert.equal(first.output(), "digest=\n");
  const previous = registryFixture(t, { [`sha-${sha}`]: first.digest });
  previous.run("discover");
  assert.equal(previous.output(), `digest=${first.digest}\n`);
});

test("version publication is idempotent and refuses to overwrite another digest", (t) => {
  const fixture = registryFixture(t);
  fixture.run("version");
  fixture.run("version");
  assert.equal(fixture.state()[metadata.tag], fixture.digest);
  const conflict = registryFixture(t, { [metadata.tag]: `sha256:${"c".repeat(64)}` });
  assert.throws(() => conflict.run("version"), /already points to another digest/);
  assert.equal(conflict.state()[metadata.tag], `sha256:${"c".repeat(64)}`);
});

test("only a current main release can move latest", (t) => {
  const current = registryFixture(t, { latest: "old" });
  current.run("latest");
  assert.equal(current.state().latest, current.digest);
  assert.equal(current.output(), "promoted=true\n");
  const stale = registryFixture(t, { latest: "newer" }, "c".repeat(40));
  stale.run("latest");
  assert.equal(stale.state().latest, "newer");
  assert.equal(stale.output(), "promoted=false\n");
});
