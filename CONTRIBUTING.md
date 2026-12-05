# Contributing to this fork

This repository is [amkh3780's fork](https://github.com/amkh3780/Ticketing-Microservices)
of [SRayen/Ticketing-Microservices](https://github.com/SRayen/Ticketing-Microservices).
The original ticketing application and course acknowledgements remain attributed to
their authors. Infrastructure, reliability, and delivery changes in this fork are
tracked through issues, commits, and pull requests.

## Issue → branch → checks → pull request

1. Open a feature or bug issue in **this fork**, with a reproducible problem,
   acceptance criteria, and a validation plan. Search existing issues first.
2. Start from the latest default branch and use the issue number in the branch:

   ```sh
   git fetch origin
   git switch -c feat/123-short-description origin/master
   # Use fix/123-... or docs/123-... for other change types.
   ```

   Replace `123` with the actual issue number. Keep one coherent feature per PR;
   use separate branches for independent work instead of a long-lived `develop`
   branch. Do not mix unrelated fixes or generated build output into the feature.
3. Implement and verify one logical step at a time. Review `git diff` and
   `git diff --check`, then stage the intended files by name. Use descriptive
   messages such as `fix(payments): close the test database after suites`.
   Push each verified step to the same feature branch:

   ```sh
   git push -u origin HEAD
   ```

   Later pushes use `git push`. Keep actual author and committer dates; record
   measured results and their environment without inventing a development history.
   Do not commit credentials, dependency directories, or benchmark results presented
   as production measurements.
4. Open a PR explicitly targeting **amkh3780/Ticketing-Microservices:master**,
   not the upstream repository. Include `Closes #123`, a description of the
   behavior, test results, and operational/rollback notes when applicable. Open
   a draft if checks are still failing or validation remains incomplete.
5. Address review feedback in additional commits. Re-run checks affected by the
   change. Merge only after required checks and review pass; delete the feature
   branch after merge. Do not bypass failing checks or force-push shared branches.

## Local verification

The services have separate `package.json` and lockfiles. Use the same Node major
version as `.github/workflows/ci.yml`, and install with `npm ci` in each affected
service. Run its build and tests before pushing. For example:

```sh
cd auth
npm ci
npm run build
npm test -- --runInBand
```

Database tests use mongodb-memory-server and may download a MongoDB binary on the
first run. Report installation/network failures separately from application test
failures. Never substitute a live database or production credentials for tests.
The workflow is the authoritative list of CI commands; deployment-specific checks
and limitations belong in the relevant runbook.

## Recommended protection for `master`

After the updated CI has successfully run, the maintainer can configure a GitHub
ruleset requiring pull requests, resolved review conversations, and the stable
CI check names shown on a successful run. Disable force pushes and branch deletion.
For a team, require an approving reviewer; a sole maintainer cannot approve their
own PR, so choose a review policy that fits the actual collaborators. GitHub plan
and repository visibility can affect which protections are available.

This guide does not enable a ruleset or merge pull requests automatically. Change
the required-check list whenever CI job names change so it cannot leave PRs waiting
for a check that no longer exists.
