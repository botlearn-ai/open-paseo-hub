import { execFileSync } from "node:child_process";
import { appendFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

export const repository = "botlearn-ai/open-paseo-hub";
const upstream = "https://github.com/getpaseo/hub.git";
const branch = "automation/sync-upstream";
const marker = "<!-- open-paseo-hub:upstream-sync -->";
const issueTitle = "Upstream sync needs manual conflict resolution";

function command(executable, args, cwd = process.cwd()) {
  return execFileSync(executable, args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}
function git(cwd, ...args) {
  return command("git", args, cwd);
}
function ancestor(cwd, older, newer) {
  try {
    git(cwd, "merge-base", "--is-ancestor", older, newer);
    return true;
  } catch (error) {
    if (error.status === 1) return false;
    throw error;
  }
}

export function inspect(cwd, source = upstream) {
  git(cwd, "fetch", "--no-tags", source, "main");
  const head = git(cwd, "rev-parse", "FETCH_HEAD");
  return { head, changed: !ancestor(cwd, head, "HEAD") };
}

// Merge commits retain upstream ancestry. Restore the fork's workflow tree even when
// upstream modifies, removes, or adds workflows: those changes require a separate PR.
export function mergePreservingWorkflows(cwd, revision, preserveWorkflows = true) {
  if (ancestor(cwd, revision, "HEAD")) return [];
  const before = git(cwd, "rev-parse", "HEAD");
  try {
    git(cwd, "merge", "--no-commit", "--no-ff", revision);
  } catch (error) {
    if (error.status !== 1) throw error;
  }
  const paths =
    git(cwd, "ls-files", "--", ".github/workflows") ||
    git(cwd, "ls-tree", "-r", "--name-only", before, "--", ".github/workflows");
  if (paths && preserveWorkflows)
    git(cwd, "restore", `--source=${before}`, "--staged", "--worktree", "--", ".github/workflows");
  const conflicts = git(cwd, "diff", "--name-only", "--diff-filter=U").split("\n").filter(Boolean);
  if (conflicts.length) {
    git(cwd, "merge", "--abort");
    return conflicts;
  }
  git(cwd, "commit", "--no-verify", "-m", `Merge upstream ${revision} (retain fork workflows)`);
  return [];
}

export function summary(cwd, base, head) {
  const files = git(cwd, "diff", "--name-only", `${base}...${head}`).split("\n").filter(Boolean);
  const section = (title, matches) =>
    `### ${title}\n${matches.length ? matches.map((file) => `- \`${file}\``).join("\n") : "None."}\n`;
  return `${marker}\n## Upstream main sync\n\nUpstream: https://github.com/getpaseo/hub/commit/${head}\nFork base: \`${base}\`\n\nReview and merge this PR only after CI passes. Production requires a separate DevOps review PR.\n\n### Upstream commits\n${git(cwd, "log", "--format=- %h %s", `${base}..${head}`)}\n\n${section(
    "Database migrations — review before deployment",
    files.filter((file) => /migrat|drizzle\//iu.test(file)),
  )}\n${section(
    "Dependencies",
    files.filter((file) => /(^|\/)(package(-lock)?\.json|[^/]*lock[^/]*)$/u.test(file)),
  )}\n${section(
    "Upstream workflows — deliberately excluded; port manually in a separate reviewed PR",
    files.filter((file) => file.startsWith(".github/workflows/")),
  )}\nFork workflow files and existing branch changes are preserved. All upstream commits remain in the merge history.\n`;
}

function gh(...args) {
  return command("gh", args);
}
function pullRequests() {
  return JSON.parse(
    gh(
      "pr",
      "list",
      "--repo",
      repository,
      "--state",
      "open",
      "--head",
      branch,
      "--base",
      "main",
      "--json",
      "number,body,headRepository,headRepositoryOwner",
    ),
  );
}
export function conflictIssue(head, conflicts, runGh = gh) {
  const body = `${marker}\nUpstream: https://github.com/getpaseo/hub/commit/${head}\n\nSync stopped without pushing or overwriting changes. Resolve these conflicts manually on \`${branch}\`, then rerun upstream sync:\n${conflicts.map((file) => `- \`${file}\``).join("\n")}\n\nUpstream workflows must be reviewed separately and are not imported automatically.`;
  const issues = JSON.parse(
    runGh(
      "issue",
      "list",
      "--repo",
      repository,
      "--state",
      "open",
      "--search",
      `${issueTitle} in:title`,
      "--json",
      "number,title,body",
    ),
  );
  const issue = issues.find((entry) => entry.title === issueTitle && entry.body.includes(marker));
  if (issue) runGh("issue", "edit", String(issue.number), "--repo", repository, "--body", body);
  else runGh("issue", "create", "--repo", repository, "--title", issueTitle, "--body", body);
}

function publish(cwd, head) {
  if (!/^[a-f0-9]{40}$/u.test(head)) throw new Error("Expected an exact upstream commit SHA");
  git(cwd, "fetch", "--no-tags", "origin", "main");
  const base = git(cwd, "rev-parse", "origin/main");
  git(cwd, "fetch", "--no-tags", upstream, "main");
  git(cwd, "cat-file", "-e", `${head}^{commit}`);
  if (ancestor(cwd, head, base)) return;
  const prs = pullRequests();
  if (prs.length > 1) throw new Error("Multiple sync PRs found; refusing ambiguous updates");
  const pr = prs[0];
  if (
    pr &&
    (!pr.body.includes(marker) ||
      pr.headRepository?.name !== "open-paseo-hub" ||
      pr.headRepositoryOwner?.login !== "botlearn-ai")
  ) {
    throw new Error("Existing sync PR is not an owned fork sync PR; refusing changes");
  }
  if (pr) {
    git(cwd, "fetch", "--no-tags", "origin", `refs/heads/${branch}`);
    git(cwd, "checkout", "-B", branch, "FETCH_HEAD");
  } else {
    // A stale branch must not be overwritten after a closed PR or manual push.
    if (git(cwd, "ls-remote", "--heads", "origin", `refs/heads/${branch}`))
      throw new Error("Sync branch exists without an open owned PR; refusing to overwrite it");
    git(cwd, "checkout", "-b", branch, base);
  }
  for (const revision of [base, head]) {
    const conflicts = mergePreservingWorkflows(cwd, revision, revision !== base);
    if (conflicts.length) {
      conflictIssue(head, conflicts);
      console.log(`Sync blocked by conflicts: ${conflicts.join(", ")}`);
      return;
    }
  }
  const body = summary(cwd, base, head);
  const bodyFile = join(process.env.RUNNER_TEMP || tmpdir(), "open-paseo-hub-upstream-pr.md");
  writeFileSync(bodyFile, body);
  git(cwd, "push", "origin", `HEAD:refs/heads/${branch}`);
  if (pr)
    gh(
      "pr",
      "edit",
      String(pr.number),
      "--repo",
      repository,
      "--title",
      "chore: sync upstream main",
      "--body-file",
      bodyFile,
    );
  else
    gh(
      "pr",
      "create",
      "--repo",
      repository,
      "--base",
      "main",
      "--head",
      branch,
      "--title",
      "chore: sync upstream main",
      "--body-file",
      bodyFile,
    );
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  if (process.env.GITHUB_REPOSITORY !== repository || process.env.GITHUB_REF !== "refs/heads/main")
    throw new Error("Sync is restricted to botlearn-ai/open-paseo-hub main");
  if (process.argv[2] === "inspect") {
    const result = inspect(process.cwd());
    if (process.env.GITHUB_OUTPUT)
      appendFileSync(process.env.GITHUB_OUTPUT, `changed=${result.changed}\nhead=${result.head}\n`);
    console.log(
      result.changed
        ? `Upstream update available: ${result.head}`
        : "Upstream main is already included; no App credentials needed.",
    );
  } else if (process.argv[2] === "publish") publish(process.cwd(), process.argv[3]);
  else throw new Error("Usage: sync-upstream.mjs inspect | publish <upstream-sha>");
}
