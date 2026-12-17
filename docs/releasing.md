---
title: Releasing — npm Trusted Publishing
owner: TBD
sources:
  - package.json
  - .github/workflows/**
  - scripts/**
verified: f060f31
status: current
---

# Releasing

Releases are tag-driven and published to npm through
[Trusted Publishing (OIDC)](https://docs.npmjs.com/trusted-publishers). No npm token is stored in the repository
or in GitHub.

- Package: `@jonasotoaguilar/pi-workspaces` (public, scoped)
- Workflow: `.github/workflows/release.yml` (triggers on `vX.Y.Z` tags only)
- Scripts: `scripts/release-preflight`, `scripts/release-npm`, `scripts/release-publish`, `scripts/release-verify`
- Release notes live on the GitHub Release, never in a repository file.

> The workflow never runs on pushes to `main` or pull requests. It runs only when a `vMAJOR.MINOR.PATCH` tag is pushed,
> so who can push such tags decides who can publish (see the tag ruleset below). The first npm version is published by hand.

## One-time setup

1. **GitHub environment.** Create a protected environment named `release` (Settings → Environments) and add
   required reviewers.
2. **Branch protection.** Require the `ci` status check on `main`.
3. **Tag ruleset.** Add a ruleset for tags matching `v*` that restricts creation, update and deletion to maintainers.
   Pushing a release tag is the publish trigger, and the `release` environment reviewers are the second gate.
4. **npm scope.** The `@jonasotoaguilar` scope must exist on npm and belong to the publishing account.
5. **First version (bootstrap).** npm cannot publish a package's first version through OIDC. Publish it once by
   hand with 2FA (`npm login`, then `npm publish --access public`). Do not create or store a token. The tag
   workflow detects the version already on the registry, skips the publish and still creates the GitHub Release.
6. **Trusted publisher.** Right after the first publish, on npmjs.com → package → Settings → Trusted Publisher:
   repository `jonasotoaguilar/pi-workspaces`, workflow filename `release.yml`, environment `release`.
7. **Second version.** Cut the next version within 2 days: npm expires a trusted-publisher configuration that has
   not completed a first successful publish in that window. That first OIDC publish also validates the setup.

## Cutting a release

1. Land the work on `main` with `ci` green.
2. Set `version` in `package.json` (SemVer; compatibility decides the bump) and update docs the release makes stale.
3. Merge, then tag the merged commit and push the tag:

   ```bash
   git tag -a vX.Y.Z -m "vX.Y.Z"
   git push origin vX.Y.Z
   ```

4. The workflow runs preflight → publish (npm with provenance, then the GitHub Release) → verify. The `release`
   environment may require a reviewer approval.
5. Curate the release title and notes in place: `gh release edit vX.Y.Z --title … --notes-file …`.

Preflight fails if the tag is not an annotated `vMAJOR.MINOR.PATCH` tag that points at the event commit and matches
`package.json`, the commit is not on `main`, the newest `ci` run from GitHub Actions is not a success on that commit, or
`repository.url` does not match the repository. The npm and GitHub Release steps proceed only on a definite "not found"
from their lookups; any other lookup failure aborts.

## Failure handling

A published version is immutable. Before publication, fix the cause and re-run. After publication, fix forward with the
next patch version; re-running a tag is safe because the npm and GitHub Release steps are idempotent. Deleting or moving a
tag requires an explicit maintainer decision.
