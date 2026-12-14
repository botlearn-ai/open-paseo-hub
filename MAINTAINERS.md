# Maintaining Open Paseo Hub

This guide covers repository operations for maintainers. Product usage belongs in the
[public Hub documentation](https://paseo.sh/docs/hub); architecture decisions live under
[`docs/`](docs/).

## Verify a change

The required checks match the jobs in [CI](.github/workflows/ci.yml):

```sh
actionlint
npm run typecheck
npm run lint
npm run format:check
npm test
npm run db:check
npm run build
npm run docker:smoke
npm run test:e2e:browser
npm run test:e2e:hub:source
```

The source-built browser and Hub suites use the exact Paseo commit in `PASEO_E2E_COMMIT`.
When a Hub change depends on a Paseo protocol or CLI change, update that immutable SHA and
prove the combined contract before merging. Do not replace it with a branch or another mutable
reference.

Use the repository formatter through `npm run format` or `npm run format:files`. This repository
uses Oxfmt, not Prettier.

## Integrate upstream

The [sync workflow](.github/workflows/sync-upstream.yml) polls `getpaseo/hub:main` at
16:00 UTC daily (00:00 Asia/Shanghai). Use **Run workflow** on main to catch up after a delay.
An unchanged upstream needs no write credentials. With new commits the workflow creates or
updates one PR from `automation/sync-upstream`. Review its commits, migrations, dependency
changes and list of upstream workflow edits. Fork workflow files stay under local control.
Port any relevant workflow changes in a separate reviewed PR.

Install the dedicated private GitHub App only on this repository. Grant read/write access to
contents, pull requests and issues. Configure the main-only `upstream-sync` environment with
variable `SYNC_APP_CLIENT_ID` and secret `SYNC_APP_PRIVATE_KEY`. Rotate the key there and
revoke the old one after verifying a sync. The installation token lets PR checks run automatically.
Never give this App deployment credentials.

If sync opens a conflict issue, merge the indicated upstream commit on the sync branch,
resolve conflicts, keep the fork workflows, and run all checks. Push without forcing. Review
the resulting PR and close the issue once resolved. Merge using a merge commit to retain
upstream history and avoid repeated imports.

## Publish a release

Protected main requires a PR and a passing **CI Gate**, including workflow lint, release and
sync tests and the nine application checks. PR jobs use hosted runners and read-only access.
Pull requests and pushes to main run CI only. To publish a signed image, wait for the
main push CI to pass, then open [Actions → Release](https://github.com/botlearn-ai/open-paseo-hub/actions/workflows/release.yml),
choose **Run workflow**, select **main** and leave **verify_only** unchecked. From the CLI:

```sh
gh workflow run release.yml --repo botlearn-ai/open-paseo-hub --ref main
```

The workflow pins the selected commit and verifies its successful main push CI and
**CI Gate** before requesting AWS credentials. Other refs cannot publish. To check
eligibility without publishing, select **verify_only** or add `-f verify_only=true` to
the command. Publishing uses a short-lived AWS role via OIDC, builds Linux amd64
and arm64 images, and verifies the multi-platform index and keyless Cosign signature.

The version is `vYYYY.M.<CI run number>` using the commit's UTC date and its main push
CI run number. Repeat dispatches for that commit reuse the same version. The commit tag is
`sha-<full commit>`. Both are immutable. Only the current main revision may move `latest`.
GitHub Releases record the digest, upstream baseline, commits and migration changes.
The package version tracks upstream independently and npm publication is disabled.

If publication fails, inspect the failed step and rerun failed jobs on the same Release run.
The workflow reuses an existing commit image and rejects a conflicting version tag.
Check both immutable tags and verify the digest as an authenticated registry reader:

```sh
cosign verify --certificate-oidc-issuer https://token.actions.githubusercontent.com \
  --certificate-identity https://github.com/botlearn-ai/open-paseo-hub/.github/workflows/release.yml@refs/heads/main \
  --certificate-github-workflow-sha "$COMMIT" "$IMAGE@$DIGEST"
```

Production promotion requires a separate reviewed DevOps PR pinned to that digest.
Review migration SQL and confirm a restorable backup before deployment. Reverting an
image does not reverse database changes. Keep deployment credentials and operational
details outside this repository.

## Update public documentation

Document fork-specific behavior in this repository. Upstream public Hub documentation lives in `getpaseo/paseo` under `public-docs/`. Open a companion PR
when an API, interface, or user-facing workflow change affects what users need to know or do.
Internal changes and fixes that restore expected behavior do not require new public docs.
If existing documentation becomes inaccurate, correct it with the smallest necessary edit.

Document the intended public experience, not internal architecture or maintainer process.
Keep each addition tied to a reader’s task; omit details that do not help them complete it.
