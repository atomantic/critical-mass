#!/usr/bin/env node
// @ts-check
/**
 * Turn `.changelog/RELEASE.md` into a GitHub release title and body.
 *
 *   node scripts/release-title.js <version> <notes-path> [body-output-path]
 *
 * Prints the title (`Release vX.Y.Z - <Name>` from the first heading, or
 * `Release vX.Y.Z` when the heading has no name) and writes the body without
 * that heading, since GitHub shows the title above it. Fails when the heading
 * names another version (the file is overwritten each release, so a stale
 * heading means preparation skipped it) or the notes exceed 100 KB (GitHub
 * Releases is the archive, so the body is never truncated).
 */
const fs = require('node:fs');

/** GitHub caps a release body at 125,000 chars; larger notes are refused, never truncated. */
const RELEASE_NOTES_MAX_BYTES = 100 * 1024;

/** @param {string} text */
const firstHeading = (text) => /^#[^\S\r\n][^\r\n]*/m.exec(text);

/**
 * Why the notes must not be published for `version`, or null when they can be.
 * @param {string} notes
 * @param {string} version
 */
function releaseNotesProblem(notes, version) {
  const heading = firstHeading(notes)?.[0];
  const match = heading?.match(/^# Release v(\S+?)(?: - .+)?$/);
  if (!match || match[1] !== version) {
    return `release notes heading ${JSON.stringify(heading ?? null)} does not name v${version}`;
  }
  const bytes = Buffer.byteLength(notes);
  if (bytes > RELEASE_NOTES_MAX_BYTES) {
    return `release notes are ${bytes} bytes, over the ${RELEASE_NOTES_MAX_BYTES}-byte limit; shorten them`;
  }
  return null;
}

/**
 * @param {string} notes
 * @param {string} version
 * @returns {{ title: string, body: string }}
 */
function prepareReleaseNotes(notes, version) {
  const problem = releaseNotesProblem(notes, version);
  if (problem) throw new Error(problem);
  const match = /** @type {RegExpExecArray} */ (firstHeading(notes));
  const heading = match[0].trim();
  const name = heading.slice(`# Release v${version}`.length).replace(/^ - /, '').trim();
  const after = notes.slice(match.index + match[0].length).replace(/^\r?\n(?:[ \t]*\r?\n)*/, '');
  return {
    title: name ? `Release v${version} - ${name}` : `Release v${version}`,
    body: notes.slice(0, match.index) + after,
  };
}

if (require.main === module) {
  const [version, notesPath, bodyPath] = process.argv.slice(2);
  if (!version || !notesPath) {
    console.error('Usage: node scripts/release-title.js <version> <notes-path> [body-output-path]');
    process.exit(2);
  }
  try {
    if (!fs.existsSync(notesPath)) {
      throw new Error(`${notesPath} is missing; write the v${version} release notes there (see docs/RELEASING.md)`);
    }
    const { title, body } = prepareReleaseNotes(fs.readFileSync(notesPath, 'utf8'), version);
    if (bodyPath) fs.writeFileSync(bodyPath, body, 'utf8');
    console.log(title);
  } catch (error) {
    console.error(`::error::${/** @type {Error} */ (error).message}`);
    process.exit(1);
  }
}

module.exports = { prepareReleaseNotes, RELEASE_NOTES_MAX_BYTES };
