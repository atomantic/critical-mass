# Release Notes

This directory holds one file, `RELEASE.md`: the notes for the release currently
described by `package.json`. Each release overwrites it.

**The archive is GitHub Releases plus the version tags.** Older notes are not kept
in the tree; read them on the [Releases page](https://github.com/atomantic/critical-mass/releases)
or with `gh release view vX.Y.Z`. The file as it stood at a tag is still available
with `git show vX.Y.Z:.changelog/RELEASE.md` (`.changelogs/vX.Y.Z.md` for v3.9.0
and earlier).

## Source and workflow

Commit messages are the source. Nothing is written here while you work: no
per-PR fragment and no hand-edited file for unreleased work. The release
preparation reads `git log` from the previous published tag through the release
PR base and writes `RELEASE.md` for the version bump; see
[the release procedure](../docs/RELEASING.md#prepare-and-publish). **Write commit
subjects and bodies for an operator deciding whether to upgrade.**

`.github/workflows/release.yml` uses the first heading as the GitHub release title
and publishes the notes without repeating that heading in the body. The heading
stays in the source file at the tag. The workflow fails before creating a tag when
the file is missing, when the heading's version differs from `package.json`, or
when the notes exceed 100 KB (they are never truncated).

## Format

The releaser chooses `{Fun Name}` after reviewing the complete release range and
identifying its one or two biggest user-visible wins: short, memorable, playful
and accurate. The first heading is the source for the GitHub release title, so
keep the exact ` - ` separator.

```markdown
# Release v{version} - {Fun Name}

Released: YYYY-MM-DD

## Upgrade requirements

What an operator must do before or after upgrading (Node version, data
migrations, retired processes), linking the matching `UPGRADE.md` section at
the tag. Say "None beyond the routine upgrade" when nothing is required.

## Highlights

A few plain-language bullets for someone deciding whether to upgrade.

## Added / Changed / Fixed / Removed

- One sentence per change

## Full Changelog

[Compare v{prev} and v{current}](https://github.com/atomantic/critical-mass/compare/v{prev}...v{current})
```

## Style

Readers are operators of the app, not the developer who made the change.

- One sentence per change; lead with the user-visible effect.
- Plain product language: page names, feature names, button labels.
- Group related entries under a short intro paragraph with terse bullets.
- No file paths, module, function, route or CSS names, and no internal data
  shapes or deep technical rationale.
- No vague entries such as "various improvements".
- Do not edit the file outside a release. To correct a published release, prepare
  the corrected notes from its tag and run
  `gh release edit vX.Y.Z --notes-file <corrected-notes>` with the matching title
  and without repeating the title in the body.
