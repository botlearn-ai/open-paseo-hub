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
  if (mode === "platforms") {
    validatePlatforms(JSON.parse(readFileSync(output, "utf8")));
    return;
  }
  const metadata = releaseMetadata({
    sha: process.env.GITHUB_SHA,
    runNumber: process.env.GITHUB_RUN_NUMBER,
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
    throw new Error("Usage: release-metadata.mjs metadata | platforms <manifest> | notes <output>");
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
