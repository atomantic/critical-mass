// @ts-check
/**
 * Bounded ZIP extraction worker
 *
 * Restore remains synchronous to its callers, so it invokes this helper in a
 * short-lived Node process. Each member is streamed from unzip into one staged
 * file while declared, per-member and aggregate byte counts are enforced.
 */

const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const { inspectArchivePaths } = require('./backup-archive');
const {
  ARCHIVE_MAX_DIAGNOSTIC_BYTES,
  ARCHIVE_MAX_MEMBER_BYTES,
  ARCHIVE_MAX_UNCOMPRESSED_BYTES,
  SPAWN_TIMEOUT_MS,
  unzipMember,
} = require('./backup-common');

/** @type {import('child_process').ChildProcessWithoutNullStreams|null} */
let activeChild = null;

/** Write a complete chunk even if the underlying write is short. */
const writeChunk = (fd, chunk) => {
  let offset = 0;
  while (offset < chunk.length) offset += fs.writeSync(fd, chunk, offset, chunk.length - offset);
};

/**
 * @param {string} zipPath
 * @param {string} stageDir
 * @param {string} entry
 * @param {string} member
 * @param {{uncompressedBytes: number, mode: number}} size
 * @param {{bytes: number}} aggregate
 * @returns {Promise<{ok: true} | {ok: false, error: string}>}
 */
const extractMember = (zipPath, stageDir, entry, member, size, aggregate) => new Promise((resolve) => {
  const target = path.join(stageDir, entry);
  fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
  const fd = fs.openSync(target, 'wx', size.mode || 0o600);
  const child = spawn('unzip', ['-p', zipPath, unzipMember(member)]);
  activeChild = child;
  let memberBytes = 0;
  let diagnosticBytes = 0;
  const diagnostics = [];
  let failure = null;
  const refuse = (error) => {
    if (failure) return;
    failure = error;
    child.kill('SIGKILL');
  };
  const timer = setTimeout(() => refuse(`unzip timed out after ${SPAWN_TIMEOUT_MS}ms`), SPAWN_TIMEOUT_MS);

  child.stdout.on('data', (chunk) => {
    if (failure) return;
    const nextMember = memberBytes + chunk.length;
    const nextAggregate = aggregate.bytes + chunk.length;
    if (nextMember > size.uncompressedBytes || nextMember > ARCHIVE_MAX_MEMBER_BYTES
      || nextAggregate > ARCHIVE_MAX_UNCOMPRESSED_BYTES) {
      refuse(`Archive member ${entry} exceeded its extraction byte budget`);
      return;
    }
    try {
      writeChunk(fd, chunk);
      memberBytes = nextMember;
      aggregate.bytes = nextAggregate;
    } catch (error) {
      refuse(`Could not write archive member ${entry}: ${error.message}`);
    }
  });
  child.stderr.on('data', (chunk) => {
    if (failure) return;
    diagnosticBytes += chunk.length;
    if (diagnosticBytes > ARCHIVE_MAX_DIAGNOSTIC_BYTES) {
      refuse(`unzip exceeded its diagnostic output limit while extracting ${entry}`);
      return;
    }
    diagnostics.push(chunk);
  });
  child.on('error', (error) => refuse(`Could not extract archive member ${entry}: ${error.message}`));
  child.on('close', (status) => {
    clearTimeout(timer);
    activeChild = null;
    try { fs.closeSync(fd); } catch { /* the extraction error below remains primary */ }
    if (!failure && status !== 0) {
      const detail = Buffer.concat(diagnostics).toString().trim();
      failure = `Unable to extract archive member ${entry}${detail ? `: ${detail}` : ''}`;
    }
    if (!failure && memberBytes !== size.uncompressedBytes) {
      failure = `Archive member ${entry} did not match its declared size`;
    }
    if (failure) {
      try { fs.rmSync(target, { force: true }); } catch { /* parent removes the whole staging tree */ }
      resolve({ ok: false, error: failure });
      return;
    }
    resolve({ ok: true });
  });
});

/**
 * @param {string} zipPath
 * @param {string} stageDir
 * @returns {Promise<{ok: true} | {ok: false, error: string}>}
 */
const extractArchive = async (zipPath, stageDir) => {
  const archive = inspectArchivePaths(zipPath);
  if (archive.ok === false) return { ok: false, error: archive.error };
  const aggregate = { bytes: 0 };
  for (const entry of archive.entries) {
    const target = path.join(stageDir, entry);
    if (entry.endsWith('/')) {
      fs.mkdirSync(target, { recursive: true, mode: 0o700 });
      continue;
    }
    const member = archive.members.get(entry);
    const size = archive.memberSizes.get(entry);
    if (!member || !size) return { ok: false, error: `Archive metadata for ${entry} is incomplete` };
    const extracted = await extractMember(zipPath, stageDir, entry, member, size, aggregate);
    if (!extracted.ok) return extracted;
  }
  if (aggregate.bytes !== archive.uncompressedBytes) {
    return { ok: false, error: 'Archive output did not match its declared aggregate size' };
  }
  return { ok: true };
};

if (require.main === module) {
  const [zipPath, stageDir] = process.argv.slice(2);
  const stop = () => {
    if (activeChild) activeChild.kill('SIGKILL');
    process.exit(1);
  };
  process.once('SIGTERM', stop);
  process.once('SIGINT', stop);
  extractArchive(zipPath, stageDir)
    .then((result) => {
      process.stdout.write(JSON.stringify(result));
      process.exitCode = result.ok ? 0 : 1;
    })
    .catch((error) => {
      process.stdout.write(JSON.stringify({ ok: false, error: error.message }));
      process.exitCode = 1;
    });
}

module.exports = { extractArchive };
