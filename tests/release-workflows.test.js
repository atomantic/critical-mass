const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const { execFileSync } = require('node:child_process');
const os = require('node:os');

const root = path.join(__dirname, '..');
const dockerWorkflow = fs.readFileSync(
  path.join(root, '.github/workflows/docker-build.yml'),
  'utf8',
);
const releaseWorkflow = fs.readFileSync(
  path.join(root, '.github/workflows/release.yml'),
  'utf8',
);
const ciWorkflow = fs.readFileSync(
  path.join(root, '.github/workflows/ci.yml'),
  'utf8',
);
const dockerCheckWorkflow = fs.readFileSync(
  path.join(root, '.github/workflows/docker-check.yml'),
  'utf8',
);
const imageSecurityWorkflow = fs.readFileSync(
  path.join(root, '.github/workflows/image-security.yml'),
  'utf8',
);

const count = (text, pattern) => (text.match(pattern) || []).length;

// Text of one job under `jobs:`, from its `  <id>:` header to the next job header.
function jobBlock(workflow, id) {
  const lines = workflow.split('\n');
  const start = lines.indexOf(`  ${id}:`);
  assert.notEqual(start, -1, `job ${id} must exist`);
  const next = lines.findIndex((line, index) => index > start && /^  \S/.test(line));
  return lines.slice(start, next === -1 ? lines.length : next).join('\n');
}

test('every direct workflow runner job has a positive job-level timeout', () => {
  const workflowDir = path.join(root, '.github/workflows');
  let runnerJobs = 0;
  for (const file of fs.readdirSync(workflowDir).filter((name) => /\.ya?ml$/.test(name))) {
    const workflow = fs.readFileSync(path.join(workflowDir, file), 'utf8');
    const jobs = workflow.split(/^jobs:\r?$/m)[1];
    assert.ok(jobs, `${file} must define jobs`);
    for (const [, jobId, properties] of jobs.matchAll(/^  ([\w-]+):\r?\n((?:^ {4,}.*\r?(?:\n|$)|^\r?\n)*)/gm)) {
      if (!/^    runs-on:/m.test(properties)) continue;
      runnerJobs++;
      assert.match(properties, /^    timeout-minutes: [1-9]\d*(?: +#.*)? *\r?$/m, `${file} job ${jobId} needs a timeout`);
    }
  }
  assert.ok(runnerJobs > 0, 'Expected to inspect direct runner jobs');
});

test('release runs only from a successful CI push-to-main run, never on push', () => {
  assert.match(releaseWorkflow, /^on:$/m);
  assert.match(releaseWorkflow, /^  workflow_run:$/m);
  assert.match(releaseWorkflow, /^    workflows: \[CI\]$/m);
  assert.match(releaseWorkflow, /^    types: \[completed\]$/m);
  assert.match(releaseWorkflow, /^    branches: \[main\]$/m);
  assert.doesNotMatch(releaseWorkflow, /^  push:$/m);
  const release = jobBlock(releaseWorkflow, 'release');
  assert.match(release, /github\.event\.workflow_run\.conclusion == 'success'/);
  assert.match(release, /github\.event\.workflow_run\.event == 'push'/);
  assert.match(release, /github\.event\.workflow_run\.head_branch == 'main'/);
});

test('release checks out and tags the CI run head_sha, never the workflow commit', () => {
  assert.match(releaseWorkflow, /^          ref: \$\{\{ github\.event\.workflow_run\.head_sha \}\}$/m);
  assert.match(releaseWorkflow, /^          RELEASE_SHA: \$\{\{ github\.event\.workflow_run\.head_sha \}\}$/m);
  assert.match(releaseWorkflow, /--target "\$RELEASE_SHA"/);
  assert.doesNotMatch(releaseWorkflow, /GITHUB_SHA|github\.sha/);
});

test('workflow token permissions stay minimal and write scopes stay on publication jobs', () => {
  assert.match(releaseWorkflow, /^permissions:$/m);
  assert.match(releaseWorkflow, /^  contents: read$/m);
  assert.equal(count(releaseWorkflow, /contents: write/g), 1);
  assert.match(jobBlock(releaseWorkflow, 'release'), /^      contents: write$/m);
  assert.equal(count(releaseWorkflow, /packages: write/g), 1);
  assert.match(jobBlock(releaseWorkflow, 'publish-image'), /^      packages: write$/m);

  assert.match(dockerWorkflow, /^permissions: \{\}$/m);
  assert.equal(count(dockerWorkflow, /packages: write/g), 2);
  assert.match(jobBlock(dockerWorkflow, 'build'), /^      packages: write$/m);
  assert.match(jobBlock(dockerWorkflow, 'publish-manifest'), /^      packages: write$/m);
});

test('image publication runs only for a newly created tag, and latest only through the promotion guard', () => {
  assert.match(releaseWorkflow, /^      release_created: \$\{\{ steps\.tag-check\.outputs\.exists == 'false' \}\}$/m);
  const publish = jobBlock(releaseWorkflow, 'publish-image');
  assert.match(publish, /^    if: \$\{\{ needs\.release\.result == 'success' && needs\.release\.outputs\.release_created == 'true' \}\}$/m);
  assert.match(publish, /^      publish_latest: \$\{\{ needs\.release\.outputs\.promote_latest == 'true' \}\}$/m);
  assert.match(releaseWorkflow, /^      promote_latest: \$\{\{ steps\.latest-check\.outputs\.promote \}\}$/m);
  assert.match(releaseWorkflow, /scripts\/should-promote-latest\.sh "\$TAG"/);
  // Manual recovery runs must not be able to move latest.
  const dispatch = dockerWorkflow.slice(dockerWorkflow.indexOf('  workflow_dispatch:'), dockerWorkflow.indexOf('\npermissions:'));
  assert.doesNotMatch(dispatch, /publish_latest/);
});

test('the required CI check keeps its name, needs both test jobs and runs after failures', () => {
  assert.match(ciWorkflow, /^name: CI$/m);
  const build = jobBlock(ciWorkflow, 'build');
  assert.match(build, /^    name: build \(26\.x\)$/m);
  assert.match(build, /^    needs: \[backend-tests, admin\]$/m);
  assert.match(build, /^    if: \$\{\{ always\(\) \}\}$/m);
});

test('Docker checks run for packaging changes without duplicating application tests or image scans', () => {
  const paths = dockerCheckWorkflow.slice(dockerCheckWorkflow.indexOf('  pull_request:'), dockerCheckWorkflow.indexOf('\nconcurrency:'));
  assert.match(paths, /^      - Dockerfile$/m);
  assert.match(paths, /^      - engines\/\*\*$/m);
  assert.doesNotMatch(paths, /^      - (?:src|shared)\/\*\*$/m);
  assert.doesNotMatch(dockerCheckWorkflow, /aquasecurity\/trivy-action|TRIVY_/);
  for (const step of ['Build amd64 image (not pushed)', 'Seed config smoke test', 'Boot smoke test', 'Storage smoke test', 'Stop order smoke test']) {
    assert.ok(dockerCheckWorkflow.includes(`- name: ${step}`), `Found step ${step}`);
  }
});

test('image security remains callable for releases without a weekly schedule', () => {
  assert.match(imageSecurityWorkflow, /^  workflow_dispatch:$/m);
  assert.match(imageSecurityWorkflow, /^  workflow_call:$/m);
  assert.doesNotMatch(imageSecurityWorkflow, /^  schedule:$/m);
  assert.match(imageSecurityWorkflow, /ghcr\.io\/atomantic\/critical-mass:\$\{\{ inputs\.release_tag \|\| 'latest' \}\}/);
  assert.match(jobBlock(imageSecurityWorkflow, 'scan'), /aquasecurity\/trivy-action/);
});

function workflowScript(workflow, step) {
  const start = workflow.indexOf(`- name: ${step}\n`);
  assert.ok(start >= 0, `Found step ${step}`);
  const script = workflow.slice(start).match(/run: \|\n((?: {10}[^\n]*\n|\n)+)/);
  assert.ok(script, `Found shell script for ${step}`);
  return script[1].replace(/^ {10}/gm, '');
}

test('the required CI check fails for a non-success result in any dependency', () => {
  const script = workflowScript(ciWorkflow, 'Require all CI jobs to succeed');
  assert.match(ciWorkflow, /BACKEND: \$\{\{ needs\.backend-tests\.result \}\}/);
  assert.match(ciWorkflow, /ADMIN: \$\{\{ needs\.admin\.result \}\}/);
  const success = { BACKEND: 'success', ADMIN: 'success' };
  const run = (env) => execFileSync('bash', ['-c', script], { env, stdio: 'pipe' });
  assert.doesNotThrow(() => run(success));
  for (const job of Object.keys(success)) {
    for (const result of ['failure', 'cancelled', 'skipped']) {
      assert.throws(() => run({ ...success, [job]: result }), { status: 1 });
    }
  }
});

const amd64Digest = 'sha256:' + 'a'.repeat(64);
const arm64Digest = 'sha256:' + 'b'.repeat(64);

function publishManifest(publishLatest, arm64Revision = 'release-sha') {
  const script = workflowScript(dockerWorkflow, 'Publish multi-arch manifest');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'manifest-'));
  try {
    for (const [arch, digest, revision] of [
      ['amd64', amd64Digest, 'release-sha'],
      ['arm64', arm64Digest, arm64Revision],
    ]) {
      const artifact = path.join(dir, `image-digest-${arch}`);
      fs.mkdirSync(artifact);
      fs.writeFileSync(path.join(artifact, 'image.txt'), `${digest} ${revision}\n`);
    }
    return execFileSync('bash', ['-c', 'docker() { printf "%s\\n" "$@"; }\n' + script], {
      cwd: dir,
      env: {
        PATH: process.env.PATH,
        IMAGE: 'ghcr.io/o/r',
        RELEASE_TAG: 'v1.2.3',
        PUBLISH_LATEST: publishLatest,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    }).toString().trim().split('\n');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test('historical recovery publishes only the versioned tag; normal release also publishes latest', () => {
  for (const publishLatest of ['', 'false', 'true']) {
    assert.deepEqual(publishManifest(publishLatest), [
      'buildx', 'imagetools', 'create', '--tag', 'ghcr.io/o/r:v1.2.3',
      ...(publishLatest === 'true' ? ['--tag', 'ghcr.io/o/r:latest'] : []),
      `ghcr.io/o/r@${amd64Digest}`, `ghcr.io/o/r@${arm64Digest}`,
    ]);
  }
  assert.throws(() => publishManifest('true', 'different-sha'), /Release build revisions differ/);
});

test('release tag lookup treats only a missing tag as permission to create one', () => {
  const script = workflowScript(releaseWorkflow, 'Check if tag exists');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'release-tag-'));
  try {
    const out = path.join(dir, 'out');
    for (const [status, expected] of [[0, 'exists=true'], [2, 'exists=false'], [128, '']]) {
      fs.writeFileSync(out, '');
      const run = () => execFileSync('bash', ['-c', `git() { return ${status}; }\n${script}`], {
        env: { TAG: 'v1.2.3', GITHUB_OUTPUT: out },
        stdio: 'pipe',
      });
      if (status === 128) assert.throws(run, { status });
      else run();
      assert.equal(fs.readFileSync(out, 'utf8').trim(), expected);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('missing-notes step exits non-zero only for a new version without its notes file', () => {
  const m = releaseWorkflow.match(/- name: Require release notes for new version[\s\S]*?run: \|\n([\s\S]*?)\n\n      - name:/);
  assert.ok(m);
  const script = m[1].replace(/^ {10}/gm, '');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'notes-'));
  try {
    const run = () => execFileSync('bash', ['-c', script], { cwd: dir, env: { PATH: process.env.PATH, VERSION: '9.9.9' }, stdio: 'pipe' });
    assert.throws(run);
    fs.mkdirSync(path.join(dir, '.changelogs'));
    fs.writeFileSync(path.join(dir, '.changelogs/v9.9.9.md'), '# notes\n');
    assert.doesNotThrow(run);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

const promoteScript = path.join(root, 'scripts/should-promote-latest.sh');
function promote(tag, existing) {
  return execFileSync('bash', [promoteScript, tag], {
    input: existing.join('\n') + '\n',
    env: { PATH: process.env.PATH },
  }).toString().trim();
}

test('latest is promoted only when the released version is the highest stable tag', () => {
  assert.equal(promote('v2.20.0', ['v2.19.2', 'v2.9.0', 'v1.0.0']), 'true');
  assert.equal(promote('v2.19.2', ['v2.20.0', 'v2.19.1']), 'false');
  assert.equal(promote('v2.9.0', ['v2.10.0']), 'false');
  assert.equal(promote('v2.10.0', ['v2.9.0']), 'true');
  assert.equal(promote('v1.0.0', []), 'true');
  assert.equal(promote('v1.0.0', ['v1.0.0']), 'true');
  assert.equal(promote('v2.20.0', ['v2.20.0', 'v2.19.2', 'v2.21.0-rc.1', 'nightly']), 'true');
  assert.equal(promote('v2.20.0-rc.1', ['v2.19.2']), 'false');
});

test('latest promotion consumes the full tag listing even for prereleases', () => {
  // Exceed the stdin pipe buffer so an early exit cannot appear to succeed.
  assert.equal(promote('v2.20.0-rc.1', Array(250_000).fill('v2.19.2')), 'false');
});
