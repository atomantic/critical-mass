# Release Changelogs

This directory contains detailed release notes for each version of Critical Mass.

## Structure

Each release since v2.19.4 has its own markdown file (earlier history is partial: `v2.1.0.md`, `v2.5.x.md`; the rest is in git):

```
v{major}.{minor}.{patch}.md
```

## Per-PR fragments

Every PR adds exactly one fragment, `.changelogs/next-<slug>.md` (`next-issue-<N>.md` for issue work), holding its user-facing bullet(s) written for a user of the app. Nothing else in a PR touches a shared changelog file (`CHANGELOG.md` carries no entries), so PRs never conflict on it. At release time `node scripts/fold-changelog.js X.Y.Z` folds all fragments into a draft `v{version}.md` and deletes them; the releaser then groups and edits it.

To cut a release, follow [docs/RELEASING.md](../docs/RELEASING.md).
