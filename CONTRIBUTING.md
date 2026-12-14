# Contributing to Open Paseo Hub

Start with the [local setup](README.md#quick-start). Create a focused branch from
`botlearn-ai/open-paseo-hub:main` and target that same repository when opening the PR.
For upstream comparison, add `git remote add upstream https://github.com/getpaseo/hub.git`
and fetch with `git fetch upstream main`.

- Include a regression test for fixes. Describe user-visible changes and document new settings.
- Keep credentials, local data, production configuration and sensitive logs out of the repository.
  Follow [the security policy](SECURITY.md) for private reports.
- Generate schema changes with `npm run db:generate`. Include SQL and snapshots together,
  and explain the impact on existing data and how operators can recover.
- Run `npm ci`, `npm run release:check`, `npm run db:check` and the relevant tests.
  See [all CI checks](MAINTAINERS.md#verify-a-change) for database and browser coverage.
- Open a PR with verification results. Resolve review comments and wait for **CI Gate**.
  Maintainers merge with a merge commit to preserve upstream history.

Contributions are licensed under the repository's [Apache-2.0 license](LICENSE).
