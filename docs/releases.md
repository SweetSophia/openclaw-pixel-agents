# Publish an npm release

The package name is `openclaw-pixel-agents`. Merging a pull request or pushing a tag alone does not publish it. The workflow runs only when a **stable GitHub Release is published**.

## Set up npm Trusted Publishing

This repository first published through npm Trusted Publishing in the
[successful 1.9.1 run](https://github.com/SweetSophia/openclaw-pixel-agents/actions/runs/49027202899).
For routine releases, keep the existing publisher if its settings match the
table below. GitHub Actions authenticates with a short-lived identity token.
The workflow needs no `NPM_TOKEN` secret.

If a new connection is needed, use a maintainer account with
[two-factor authentication](https://docs.npmjs.com/configuring-two-factor-authentication/)
on [npmjs.com](https://www.npmjs.com/package/openclaw-pixel-agents). Wait until
the reviewed release is ready. The [two-day validation period](https://docs.npmjs.com/trusted-publishers/#trusted-publisher-configuration-expiry)
starts when you create the connection. The first publish must succeed within
those two days. If the connection expires, delete the expired connection and
create a new one when you are ready to publish.

On the npm package page, open **Settings → Trusted publishing** and check
the **GitHub Actions** connection against these values.

| Field | Value |
| --- | --- |
| Organization or user | `SweetSophia` |
| Repository | `openclaw-pixel-agents` |
| Workflow filename | `publish.yml` |
| Environment name | Leave blank |
| Allowed actions | Enable direct `npm publish`; stage-only is not enough for this workflow |

Save any new publisher before publishing the GitHub Release. Check the saved
fields carefully because [npm does not verify them at save time](https://docs.npmjs.com/trusted-publishers/#troubleshooting).
When retiring a publishing token, check for other consumers first. Removing
the GitHub secret leaves the npm credential intact. [Revoke the obsolete token
on npm](https://docs.npmjs.com/trusted-publishers/#migration-tip) separately.

## Prepare a version

1. Update `package.json` and the root entry in `package-lock.json` together in a pull request. `npm version <version> --no-git-tag-version` can do this. Add `docs/releases/<version>.md` to the same pull request with that version's release notes. Update README installation examples and version-specific availability notices for the version being published. Examples: [1.8.0](https://github.com/SweetSophia/openclaw-pixel-agents/blob/main/docs/releases/1.8.0.md) covers live controls, guided configuration, rosters and scheduling; [1.9.1](https://github.com/SweetSophia/openclaw-pixel-agents/blob/main/docs/releases/1.9.1.md) covers the npm upgrade from 1.8.0 and explains why 1.9.0 was GitHub-only. Preparation is not publication.
2. Run the checks:

   ```sh
   npm ci
   npm run typecheck
   npm run test:coverage
   npm run build
   npm run test:package
   npm audit --omit=dev --audit-level=high
   npm audit --audit-level=moderate
   ```

3. Merge after required checks and reviews pass.
4. With explicit release-publishing approval and the npm publisher configured, create a **draft** GitHub Release targeting the merged `main` commit, with a new tag matching `v` plus the package version. Copy the matching `docs/releases/<version>.md` into the release body, then review the notes before publishing the stable release, which triggers npm publication. Drafts and prereleases do not publish to npm. Creating the preparation PR does not authorize creating a tag, publishing a release or moving npm's `latest` tag.

Publishing the release authorizes npm publication. Protect release tags and restrict release publishing according to the repository's maintainer policy.

## What gets published

Version-specific notes live in `docs/releases/` on GitHub. Their installation examples pin that exact release; general README examples use the registry's `latest` dist-tag so they remain installable before a prepared version is published. A source merge does not move that tag. Copy the notes into the GitHub Release body as described above; the publish workflow does not do this automatically. They are not included in the npm package; the README links to them on GitHub. The package includes the installation, configuration, editor, task-access and publishing guides.

[The workflow](https://github.com/SweetSophia/openclaw-pixel-agents/blob/main/.github/workflows/publish.yml) verifies tag/version equality and `main` ancestry, then installs, type-checks, tests coverage, builds and audits.

It packs the built app using a file allowlist, installs that actual tarball with production dependencies in an empty directory, and checks the launcher, key generation, HTML, sprites, ingest and appearance persistence after a process restart. All smoke data and credentials are synthetic; no real OpenClaw task is sent.

The verification job uploads **the same tested tarball** and records its SHA-256 checksum. A separate job downloads that exact workflow artifact, checks the checksum, and publishes to the public npm registry with provenance and the `latest` dist-tag. Only the publish job can request the short-lived publishing identity; it does not check out repository code, install project dependencies, or run lifecycle scripts. Normal local `npm pack` builds through `prepack`; installation does not build or start the office.

## Confirm publication

Pull request checks and the package smoke test do not verify npm's publisher binding. After publishing an approved GitHub Release, check that the publish job succeeded for the intended tag. Open the [npm provenance details](https://docs.npmjs.com/viewing-package-provenance/) for that exact version and confirm that **Build Summary** links to the expected Actions run and **Source Commit** matches the tagged commit.

Verify the registry and a public install separately. Replace the example version with the one just published:

```sh
npm view openclaw-pixel-agents@1.9.1 version dist.integrity dist.tarball
npm exec --yes --package=openclaw-pixel-agents@1.9.1 -- openclaw-pixel-agents --version
```

Metadata and tarball availability can propagate separately. Allow a short bounded retry after an accepted upload; never republish an accepted immutable version. A successful upload alone does not prove that the public package installs. If a run fails during publication, check whether npm accepted the version before retrying. Corrected artifacts need a new version.

GitHub [reruns use the original release commit](https://docs.github.com/en/actions/how-tos/manage-workflow-runs/re-run-workflows-and-jobs). A release tagged before this migration still runs the old token-based workflow. Leave that tag in place and prepare a new approved release from `main` to use Trusted Publishing.
