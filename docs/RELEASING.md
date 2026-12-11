# Releasing Critical Mass

Critical Mass uses a single release branch: `main`. The Release workflow runs through `workflow_run` after the CI workflow succeeds on a push to `main`, reads the root `package.json` version, and publishes a matching `vX.Y.Z` tag and GitHub Release only when that tag does not already exist. After a new release is created, it invokes the reusable Docker workflow with that exact tag. Ordinary merges with an unchanged version intentionally do not publish another release or republish its image.

Pull requests that touch Docker packaging or entrypoint/launcher files run the path-filtered **Docker check** workflow. It builds the linux/amd64 image without pushing and runs the seed-config, boot, storage, and stop-order smoke tests in parallel. The job groups each test's logs and fails if any test fails. The boot test starts the production entrypoint offline with fresh storage and checks the dashboard, gateway authentication, PM2 process stability, and clean shutdown. Docker check stays optional because a path-filtered required check would leave unrelated PRs pending.

The `main` branch ruleset requires the `backend-tests` (typecheck followed by tests) and `admin` (render tests, lint, and build) checks from `.github/workflows/ci.yml`. The Docker PR check uses the default branch's amd64 release build cache in read-only mode. Trigger paths include `Dockerfile`, `.dockerignore`, `docker/**`, `docker-entrypoint.sh`, `docker-compose.yml`, `ecosystem.config.cjs`, `server.js`, `config.example.json`, `engines/**`, `scripts/pm2-stack.js`, the Docker smoke and storage scripts, the Docker workflows, and `package*.json`. The admin paths are `admin/package*.json`, `admin/vite.config.js`, `admin/postcss.config.js`, and `admin/index.html`.
The storage smoke test uses the candidate image for both its shell fixtures and
entrypoint checks.
Release images are built on native amd64 and arm64 runners and published as a
single multi-platform manifest assembled from the two image digests.

## Prepare and publish

1. Fetch `origin/main` and tags. Check published GitHub Releases and any open release PR before preparing another version; resume an existing preparation where possible.
2. Create an isolated worktree with a temporary `release/vX.Y.Z` branch based on `origin/main`. Keep the running application's checkout and data untouched.
3. Review commits since the latest published version, including commit bodies. Choose the semantic version from those changes. Set it with `npm version X.Y.Z --no-git-tag-version`, which updates `package.json` and `package-lock.json` together and creates no tag or commit. The private admin package and Umbrel packaging have separate version histories.
4. Run `node scripts/fold-changelog.js X.Y.Z`. It concatenates every `.changelogs/next-*.md` fragment into a draft `.changelogs/vX.Y.Z.md` and deletes the fragments. The Release workflow passes the file directly to `gh release create --notes-file` and fails before creating a tag if the file is missing for a new version. Edit the draft into grouped, user-facing notes and fill in the "Upgrade requirements" section. Use the tag comparison to confirm scope. `CHANGELOG.md` carries no entries.
5. Run `npm run check` (`test:all`, `lint:admin`, `typecheck`, `build`). In a worktree, dependencies may be linked from the primary checkout; never run an installer through those links. Resolve failures before proceeding.
6. Commit the preparation, run the configured optional code review with enforced read-only permissions, and open a PR from `release/vX.Y.Z` into `main`. Include the previous-tag comparison so reviewers can inspect the full release scope beyond the version-bump diff.
7. Wait for the PR's CI build to succeed, then merge. Do not merge on an empty checks response while expected checks are still attaching.
8. The Release workflow starts only after the CI workflow succeeds on the merge commit (it is triggered by `workflow_run`, and a failed CI run on `main` produces no release). Watch CI first (`gh run list --workflow ci.yml --commit <merge-sha>`), then the Release run for the same commit (`gh run list --workflow release.yml --commit <merge-sha>`; the run is attributed to the tip of `main`, so list recent runs if the merge was not the tip when CI finished). It must succeed with its **Publish release image** job run, not skipped: a skipped publication means the tag already existed and nothing new was released. `gh release view vX.Y.Z` then confirms the GitHub Release. A merged PR alone is not completion.
   CI, image builds, and scans for successive version bumps can finish out of order. Immediately before manifest publication, `scripts/should-promote-latest.sh` compares the new tag with the remote's `vX.Y.Z` tags. Only the highest stable tag observed at that point can promote `latest`. An older version can still publish its versioned image. The Docker Build job logs `Promote latest for vX.Y.Z: true|false`. Do not add a `concurrency` group to `release.yml`: GitHub keeps only one pending run per group and would silently drop a release.
9. The image check is automated: the Docker Build workflow fails unless the pushed `vX.Y.Z` manifest lists both `linux/amd64` and `linux/arm64` and its checkout is the tag's commit. A successful **Publish release image** job is the confirmation. To read the index digest for Umbrel, see below.
10. Umbrel: open a follow-up PR that bumps the Umbrel manifests for the new release (see [Umbrel packaging](#umbrel-packaging)), or state in the release PR why Umbrel is intentionally held back on the previous version.

### Container publication gates

Docker Build pushes each candidate by digest. It pulls the amd64 digest for the seed-config and boot smoke tests, then calls **Image Security** to scan the amd64 and arm64 digests with Trivy. Each scan reports fixable HIGH and CRITICAL findings in its job summary. The smoke tests and both scans must pass before Docker Build assigns the `vX.Y.Z` or `latest` image tags. A gate failure can leave the GitHub Release and digest-addressable candidates in place. Inspect the failed job and use the recovery procedure below when appropriate. Manual **Image Security** runs scan both platforms of `latest`.

## Automation compatibility

This is a version-bump PR workflow, not promotion from `main` into a second long-lived branch. A generic release helper that detects `main → main` and aborts does not support this repository's topology. Use the procedure above rather than creating a permanent release branch or redirecting the existing publication workflow. The release task owns pushing its temporary branch, opening and merging its PR, and verifying publication; a generic completion instruction that forbids pushing cannot complete this task.

If publication was interrupted, inspect the existing tag and release before retrying. Never overwrite a version tag. If a verified tag and GitHub Release exist but its image publication failed, run **Actions → Docker Build → Run workflow** with that existing `vX.Y.Z` tag. The recovery workflow checks out the immutable tag, validates the checked-out commit, and republishes only the versioned image and leaves `latest` unchanged (only a newly-created release that is the highest stable version promotes `latest`, via `publish_latest` in `release.yml`), without creating a new release or bumping the version. If a verified tag exists without its GitHub Release, publish that tag using its checked-in `.changelogs/vX.Y.Z.md` notes; do not bump the version again just to recover publication.

## Umbrel packaging

The Umbrel manifests (`umbrel/docker-compose.yml`, `umbrel/umbrel-app.yml`) have their own version history and are not bumped by the Release workflow. They must select a published, immutable release image, not `latest` or an unversioned build. Update them only after step 8 above has verified that release's image.

1. Resolve the multi-platform manifest digest for the verified tag and pin it: `docker buildx imagetools inspect ghcr.io/atomantic/critical-mass:vX.Y.Z` prints the index digest; set `image:` to `ghcr.io/atomantic/critical-mass:vX.Y.Z@sha256:<digest>`.
2. Set `version:` in `umbrel/umbrel-app.yml` to the same `X.Y.Z` and write user-facing `releaseNotes` for the Umbrel update.
3. Run `npm test`. `tests/umbrel-packaging-contract.test.js` checks, offline and without credentials, that the image is digest-pinned, that both manifests record the same version, that the selected release is not older than the gateway port migration, and that `APP_PORT`, `umbrel-app.yml` `port`, the Dockerfile `EXPOSE` and `ecosystem.config.cjs` `PORTS.API` all agree.
4. Start the pinned image with a fresh disposable data directory bound to `/app/data`. Read `data/operator-bootstrap-secret` from the mounted directory and complete operator enrollment. Restart the container against the same data directory and confirm the enrolled operator and configuration survive the upgrade path.

The Umbrel store copies these manifests verbatim, so a mismatch between the pinned version and the proxy port ships an installation that cannot reach its own dashboard.
