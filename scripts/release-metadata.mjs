import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { pathToFileURL } from "node:url";

export const image = "928112001319.dkr.ecr.us-east-1.amazonaws.com/open/open-paseo-hub";

export function releaseMetadata({ sha, runNumber, commitDate }) {
  if (!/^[a-f0-9]{40}$/.test(sha)) throw new Error("A full commit SHA is required.");
  if (!/^[1-9]\d*$/.test(String(runNumber))) throw new Error("Invalid run number.");
  const date = new Date(commitDate);
  if (Number.isNaN(date.getTime())) throw new Error("Invalid commit date.");
  const tag = `v${date.getUTCFullYear()}.${date.getUTCMonth() + 1}.${runNumber}`;
  return { tag, shaTag: `sha-${sha}`, sha, image };
}

// Keep the original CI version sequence. Dispatching twice for a commit must
// reuse its immutable tag, even when the Release workflow has a different counter.
export function verifiedCiRunNumber(sha, api) {
  if (!/^[a-f0-9]{40}$/.test(sha)) throw new Error("A full commit SHA is required.");
  const [run] = api(
    `actions/workflows/ci.yml/runs?event=push&branch=main&head_sha=${sha}&per_page=1`,
  ).workflow_runs;
  const passed = (entry) =>
    entry.head_sha === sha && entry.status === "completed" && entry.conclusion === "success";
  if (
    !run ||
    run.path !== ".github/workflows/ci.yml" ||
    run.event !== "push" ||
    run.head_branch !== "main" ||
    !passed(run) ||
    !Number.isSafeInteger(run.run_number) ||
    run.run_number < 1
  ) {
    throw new Error(`Wait for successful main push CI on ${sha} before running Release.`);
  }
  const { jobs } = api(`actions/runs/${run.id}/jobs?filter=latest&per_page=100`);
  const gates = jobs.filter((job) => job.name === "CI Gate");
  if (gates.length !== 1 || !passed(gates[0])) throw new Error(`CI Gate did not pass for ${sha}.`);
  return run.run_number;
}

export function validatePlatforms(manifest) {
  const platforms = manifest.manifests
    ?.filter(({ platform }) => platform?.os !== "unknown")
    .map(({ platform }) => `${platform?.os}/${platform?.architecture}`)
    .sort();
  if (JSON.stringify(platforms) !== JSON.stringify(["linux/amd64", "linux/arm64"])) {
    throw new Error("Image must contain exactly linux/amd64 and linux/arm64.");
  }
}

export function releaseNotes({
  metadata,
  digest,
  base,
  baseLabel = base,
  upstream,
  changes,
  migrations,
}) {
  if (!/^sha256:[a-f0-9]{64}$/.test(digest)) throw new Error("Invalid image digest.");
  return (
    `# Open Paseo Hub ${metadata.tag}\n\n` +
    `- Source: [${metadata.sha}](https://github.com/botlearn-ai/open-paseo-hub/commit/${metadata.sha})\n` +
    `- Upstream baseline: [${upstream}](https://github.com/getpaseo/hub/commit/${upstream})\n` +
    `- Image: \`${image}@${digest}\`\n` +
    `- Immutable tags: \`${metadata.tag}\`, \`${metadata.shaTag}\`\n` +
    `- Platforms: linux/amd64, linux/arm64\n` +
    `- Changes since: \`${baseLabel}\`\n\n## Changes\n\n${changes || "No changes."}\n\n` +
    `## Database migrations\n\n${migrations || "No migration changes."}\n\n` +
    `Review migration SQL before deploying; application startup applies pending migrations. ` +
    `An image rollback does not undo database changes. Production deployment requires a separate DevOps PR.\n`
  );
}

const git = (...args) =>
  execFileSync("git", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();

function main() {
  const [mode, output] = process.argv.slice(2);
  if (mode === "verify-ci") {
    const sha = process.env.GITHUB_SHA;
    const runNumber = verifiedCiRunNumber(sha, (path) =>
      JSON.parse(
        execFileSync("gh", ["api", `repos/${process.env.GITHUB_REPOSITORY}/${path}`], {
          encoding: "utf8",
        }),
      ),
    );
    appendFileSync(process.env.GITHUB_OUTPUT, `run_number=${runNumber}\n`);
    console.log(`Verified CI #${runNumber} for ${sha}.`);
    return;
  }
  if (mode === "platforms") {
    validatePlatforms(JSON.parse(readFileSync(output, "utf8")));
    return;
  }
  const metadata = releaseMetadata({
    sha: process.env.GITHUB_SHA,
    runNumber: process.env.CI_RUN_NUMBER,
    commitDate: git("show", "-s", "--format=%cI", process.env.GITHUB_SHA),
  });
  if (mode === "metadata") {
    appendFileSync(
      process.env.GITHUB_OUTPUT,
      Object.entries(metadata)
        .map(([key, value]) => `${key}=${value}\n`)
        .join(""),
    );
  } else if (mode === "notes") {
    // The native fork copies main but may have no upstream release tags. Pin
    // the peeled v0.12.0 commit so the first diff never depends on a mutable tag.
    let base = "8f090525dd0337d8de7155708d8340fd9be2c529";
    let baseLabel = `v0.12.0 (${base})`;
    try {
      base = git("describe", "--tags", "--match", "v20*", "--abbrev=0", `${metadata.sha}^`);
      baseLabel = base;
    } catch {
      // The first independent release uses the pinned production baseline.
    }
    const upstream = git("merge-base", metadata.sha, "refs/remotes/upstream/main");
    const changes = git("log", "--format=- %s (%h)", `${base}..${metadata.sha}`);
    const migrations = git("diff", "--name-status", `${base}..${metadata.sha}`, "--", "drizzle");
    writeFileSync(
      output,
      releaseNotes({
        metadata,
        digest: process.env.RELEASE_DIGEST,
        base,
        baseLabel,
        upstream,
        changes,
        migrations,
      }),
    );
  } else {
    throw new Error(
      "Usage: release-metadata.mjs verify-ci | metadata | platforms <manifest> | notes <output>",
    );
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
