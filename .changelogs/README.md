# Release Changelogs

This directory contains release notes starting with v2.19.4 and a selection of earlier notes. The [v2.23.1 notes](https://github.com/atomantic/critical-mass/releases/tag/v2.23.1) are available on GitHub.

## Structure

Release notes are stored in versioned Markdown files. Earlier notes include `v2.1.0.md` and `v2.5.x.md`. Additional history is in Git.

```
v{major}.{minor}.{patch}.md
```

## Per-PR fragments

Every PR adds exactly one fragment, `.changelogs/next-<slug>.md` (`next-issue-<N>.md` for issue work), holding its user-facing bullet(s) written for a user of the app. Nothing else in a PR touches a shared changelog file (`CHANGELOG.md` carries no entries), so PRs never conflict on it. At release time `node scripts/fold-changelog.js X.Y.Z` folds all fragments into a draft `v{version}.md` and deletes them; the releaser then groups and edits it.

To cut a release, follow [docs/RELEASING.md](../docs/RELEASING.md).
