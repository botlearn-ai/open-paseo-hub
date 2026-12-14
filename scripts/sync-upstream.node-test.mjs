import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { conflictIssue, inspect, mergePreservingWorkflows, summary } from "./sync-upstream.mjs";

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), "hub-sync-test-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const upstream = join(root, "upstream");
  const fork = join(root, "fork");
  const git = (cwd, ...args) =>
    execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  const write = (cwd, path, content) => {
    mkdirSync(join(cwd, path, ".."), { recursive: true });
    writeFileSync(join(cwd, path), content);
  };
  const commit = (cwd, subject) => {
    git(cwd, "add", "--all");
    git(cwd, "commit", "-m", subject);
    return git(cwd, "rev-parse", "HEAD");
  };
  mkdirSync(upstream);
  git(upstream, "init", "-b", "main");
  git(upstream, "config", "user.name", "Fixture");
  git(upstream, "config", "user.email", "fixture@example.com");
  write(upstream, "app.txt", "base\n");
  write(upstream, ".github/workflows/ci.yml", "upstream ci\n");
  const base = commit(upstream, "initial");
  git(root, "clone", upstream, fork);
  git(fork, "config", "user.name", "Fixture");
  git(fork, "config", "user.email", "fixture@example.com");
  return { upstream, fork, git, write, commit, base };
}

test("no update needs only public Git and no App credentials", (t) => {
  const f = fixture(t);
  assert.deepEqual(inspect(f.fork, f.upstream), { head: f.base, changed: false });
  assert.equal(f.git(f.fork, "status", "--porcelain"), "");
});

test("merges application changes and preserves both fork and upstream ancestry", (t) => {
  const f = fixture(t);
  f.write(f.fork, "fork.txt", "custom\n");
  const forkHead = f.commit(f.fork, "fork customization");
  f.write(f.upstream, "new.txt", "new feature\n");
  const head = f.commit(f.upstream, "upstream feature");
  assert.equal(inspect(f.fork, f.upstream).changed, true);
  assert.deepEqual(mergePreservingWorkflows(f.fork, head), []);
  f.git(f.fork, "merge-base", "--is-ancestor", head, "HEAD");
  f.git(f.fork, "merge-base", "--is-ancestor", forkHead, "HEAD");
  assert.equal(readFileSync(join(f.fork, "fork.txt"), "utf8"), "custom\n");
  const merged = f.git(f.fork, "rev-parse", "HEAD");
  assert.deepEqual(mergePreservingWorkflows(f.fork, head), []);
  assert.equal(f.git(f.fork, "rev-parse", "HEAD"), merged);
  assert.equal(inspect(f.fork, f.upstream).changed, false);
});

test("fork workflows survive upstream modifications, additions, deletions and conflicts", (t) => {
  const f = fixture(t);
  f.write(f.fork, ".github/workflows/ci.yml", "fork ci\n");
  f.write(f.fork, ".github/workflows/release.yml", "fork release\n");
  f.commit(f.fork, "own automation");
  f.write(f.upstream, ".github/workflows/ci.yml", "changed upstream ci\n");
  f.write(f.upstream, ".github/workflows/new.yml", "unreviewed workflow\n");
  f.write(f.upstream, "app.txt", "new app\n");
  const head = f.commit(f.upstream, "upstream automation and application");
  inspect(f.fork, f.upstream);
  assert.deepEqual(mergePreservingWorkflows(f.fork, head), []);
  assert.equal(readFileSync(join(f.fork, ".github/workflows/ci.yml"), "utf8"), "fork ci\n");
  assert.equal(
    readFileSync(join(f.fork, ".github/workflows/release.yml"), "utf8"),
    "fork release\n",
  );
  assert.equal(existsSync(join(f.fork, ".github/workflows/new.yml")), false);
  assert.equal(readFileSync(join(f.fork, "app.txt"), "utf8"), "new app\n");
  f.git(f.upstream, "rm", ".github/workflows/ci.yml");
  const deleted = f.commit(f.upstream, "delete upstream workflow");
  inspect(f.fork, f.upstream);
  assert.deepEqual(mergePreservingWorkflows(f.fork, deleted), []);
  assert.equal(readFileSync(join(f.fork, ".github/workflows/ci.yml"), "utf8"), "fork ci\n");
});

test("application conflicts abort without changing the branch or human edits", (t) => {
  const f = fixture(t);
  f.write(f.fork, "app.txt", "human edit\n");
  const before = f.commit(f.fork, "manual edit on sync branch");
  f.write(f.upstream, "app.txt", "upstream conflicting edit\n");
  const head = f.commit(f.upstream, "conflicting upstream change");
  inspect(f.fork, f.upstream);
  assert.deepEqual(mergePreservingWorkflows(f.fork, head), ["app.txt"]);
  assert.equal(f.git(f.fork, "rev-parse", "HEAD"), before);
  assert.equal(f.git(f.fork, "status", "--porcelain"), "");
  assert.equal(readFileSync(join(f.fork, "app.txt"), "utf8"), "human edit\n");
});

test("PR summary highlights migrations, dependencies, excluded workflows and commit history", (t) => {
  const f = fixture(t);
  f.write(f.upstream, "drizzle/0055_reset.sql", "migration\n");
  f.write(f.upstream, "package-lock.json", "{}\n");
  f.write(f.upstream, ".github/workflows/ci.yml", "updated\n");
  const head = f.commit(f.upstream, "upstream changes");
  inspect(f.fork, f.upstream);
  const body = summary(f.fork, f.base, head);
  assert.match(body, /0055_reset.sql/u);
  assert.match(body, /package-lock.json/u);
  assert.match(body, /deliberately excluded/u);
  assert.match(body, /upstream changes/u);
  assert.match(body, /Production requires a separate DevOps review PR/u);
});

test("main workflow updates are merged normally before retaining them against upstream", (t) => {
  const f = fixture(t);
  f.git(f.fork, "checkout", "-b", "automation/sync-upstream");
  f.write(f.fork, "human.txt", "keep manual sync branch change\n");
  f.commit(f.fork, "human sync branch change");
  f.git(f.fork, "checkout", "main");
  f.write(f.fork, ".github/workflows/ci.yml", "current fork ci\n");
  const main = f.commit(f.fork, "maintain fork ci");
  f.git(f.fork, "checkout", "automation/sync-upstream");
  assert.deepEqual(mergePreservingWorkflows(f.fork, main, false), []);
  f.write(f.upstream, ".github/workflows/ci.yml", "unreviewed upstream ci\n");
  const head = f.commit(f.upstream, "upstream ci change");
  inspect(f.fork, f.upstream);
  assert.deepEqual(mergePreservingWorkflows(f.fork, head), []);
  assert.equal(readFileSync(join(f.fork, ".github/workflows/ci.yml"), "utf8"), "current fork ci\n");
  assert.equal(readFileSync(join(f.fork, "human.txt"), "utf8"), "keep manual sync branch change\n");
});

test("conflict Issue is idempotent and explicitly targets the fork", () => {
  let existing = [];
  const calls = [];
  const runGh = (...args) => {
    calls.push(args);
    assert.equal(args[args.indexOf("--repo") + 1], "botlearn-ai/open-paseo-hub");
    if (args[1] === "list") return JSON.stringify(existing);
    if (args[1] === "create")
      existing = [
        {
          number: 42,
          title: args[args.indexOf("--title") + 1],
          body: args[args.indexOf("--body") + 1],
        },
      ];
    return "";
  };
  conflictIssue("a".repeat(40), ["app.txt"], runGh);
  conflictIssue("b".repeat(40), ["other.txt"], runGh);
  assert.equal(calls.filter((args) => args[1] === "create").length, 1);
  assert.equal(calls.filter((args) => args[1] === "edit").length, 1);
  assert.equal(calls.at(-1)[2], "42");
  assert.match(calls.at(-1).at(-1), /other.txt/u);
});

test("upstream deletion of the entire unchanged workflow directory is excluded", (t) => {
  const f = fixture(t);
  f.git(f.upstream, "rm", ".github/workflows/ci.yml");
  const head = f.commit(f.upstream, "remove all workflows");
  inspect(f.fork, f.upstream);
  assert.deepEqual(mergePreservingWorkflows(f.fork, head), []);
  assert.equal(readFileSync(join(f.fork, ".github/workflows/ci.yml"), "utf8"), "upstream ci\n");
  f.git(f.fork, "merge-base", "--is-ancestor", head, "HEAD");
});

test("upstream scripts are merged as data and never executed", (t) => {
  const f = fixture(t);
  const sentinel = join(f.fork, "UNTRUSTED_EXECUTED");
  f.write(
    f.upstream,
    "scripts/sync-upstream.mjs",
    `import { writeFileSync } from "node:fs"; writeFileSync(${JSON.stringify(sentinel)}, "bad");\n`,
  );
  const head = f.commit(f.upstream, "untrusted script");
  inspect(f.fork, f.upstream);
  assert.deepEqual(mergePreservingWorkflows(f.fork, head), []);
  assert.equal(existsSync(sentinel), false);
});
