const assert = require('node:assert/strict');
const test = require('node:test');
const { prepareReleaseNotes, RELEASE_NOTES_MAX_BYTES } = require('../scripts/release-title');

test('a named heading becomes the title and leaves the body', () => {
  const { title, body } = prepareReleaseNotes('# Release v1.2.3 - Quiet Comet\n\nReleased: 2026-12-13\n\n## Fixed\n\n- A fix\n', '1.2.3');
  assert.equal(title, 'Release v1.2.3 - Quiet Comet');
  assert.equal(body, 'Released: 2026-12-13\n\n## Fixed\n\n- A fix\n');
});

test('an unnamed heading falls back to the bare version title', () => {
  assert.equal(prepareReleaseNotes('# Release v1.2.3\n\n- A fix\n', '1.2.3').title, 'Release v1.2.3');
});

test('notes for another version, or with no heading, are refused', () => {
  assert.throws(() => prepareReleaseNotes('# Release v1.2.2 - Old\n\n- A fix\n', '1.2.3'), /does not name v1\.2\.3/);
  assert.throws(() => prepareReleaseNotes('- A fix\n', '1.2.3'), /does not name v1\.2\.3/);
});

test('oversized notes are refused rather than truncated', () => {
  const notes = `# Release v1.2.3 - Big\n\n${'x'.repeat(RELEASE_NOTES_MAX_BYTES)}\n`;
  assert.throws(() => prepareReleaseNotes(notes, '1.2.3'), /over the \d+-byte limit/);
});
