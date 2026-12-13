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
  assert.match(releaseWorkflow, /--notes-file "\.changelogs\/v\$\{VERSION\}\.md"/);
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
  assert.match(publish, /^      publish_latest: true$/m);
  const manifest = jobBlock(dockerWorkflow, 'publish-manifest');
  assert.match(manifest, /- name: Decide whether to promote latest\n        if: inputs\.publish_latest\n        id: latest-check/);
  assert.match(manifest, /scripts\/should-promote-latest\.sh "\$RELEASE_TAG"/);
  assert.match(manifest, /^          PUBLISH_LATEST: \$\{\{ steps\.latest-check\.outputs\.promote \}\}$/m);
  // Manual recovery runs must not be able to move latest.
  const dispatch = dockerWorkflow.slice(dockerWorkflow.indexOf('  workflow_dispatch:'), dockerWorkflow.indexOf('\npermissions:'));
  assert.doesNotMatch(dispatch, /publish_latest/);
});

test('the required CI jobs keep their check names and run on every PR to main', () => {
  assert.match(ciWorkflow, /^name: CI$/m);
  assert.match(ciWorkflow, /^  pull_request:\n    branches: \[main\]\n  push:\n    branches: \[main\]$/m);
  for (const check of ['backend-tests', 'admin']) {
    const job = jobBlock(ciWorkflow, check);
    assert.doesNotMatch(job, /^    (?:name|if):/m);
    assert.match(job, /^    runs-on:/m);
    assert.match(job, /^          node-version-file: \.nvmrc$/m);
  }
  assert.doesNotMatch(ciWorkflow, /^  build:/m);
});

test('Docker checks run for packaging changes without duplicating application tests or image scans', () => {
  const paths = dockerCheckWorkflow.slice(dockerCheckWorkflow.indexOf('  pull_request:'), dockerCheckWorkflow.indexOf('\nconcurrency:'));
  assert.match(paths, /^      - Dockerfile$/m);
  assert.match(paths, /^      - engines\/\*\*$/m);
  assert.doesNotMatch(paths, /^      - (?:src|shared)\/\*\*$/m);
  assert.doesNotMatch(dockerCheckWorkflow, /aquasecurity\/trivy-action|TRIVY_/);
  assert.match(dockerCheckWorkflow, /- name: Build amd64 image \(not pushed\)/);
});

test('release tags depend on amd64 smoke tests and both candidate scans', () => {
  const build = jobBlock(dockerWorkflow, 'build');
  const record = build.indexOf('- name: Record image digest and revision');
  const smoke = build.indexOf('- name: Run Docker smoke tests in parallel');
  assert.ok(smoke >= 0 && smoke < record, 'Smoke tests run before the digest is recorded');
  const step = build.slice(smoke, record);
  assert.match(step, /if: matrix\.arch == 'amd64'/);
  for (const name of ['IMAGE', 'ALPINE_IMAGE', 'NODE_IMAGE']) {
    assert.match(step, new RegExp(`^          ${name}: ghcr\\.io/\\$\\{\\{ github\\.repository \\}\\}@\\$\\{\\{ steps\\.image\\.outputs\\.digest \\}\\}$`, 'm'));
  }
  // The launcher's behaviour is covered against the Docker check copy below.
  assert.equal(
    workflowScript(dockerWorkflow, 'Run Docker smoke tests in parallel').trim(),
    workflowScript(dockerCheckWorkflow, 'Run Docker smoke tests in parallel').trim(),
  );
  assert.doesNotMatch(jobBlock(dockerWorkflow, 'publish-manifest'), /setup-buildx-action/);
  const scan = jobBlock(dockerWorkflow, 'scan-candidates');
  assert.match(scan, /^    needs: build$/m);
  assert.match(scan, /^    uses: \.\/\.github\/workflows\/image-security\.yml$/m);
  assert.match(scan, /^      candidate_artifacts: true$/m);
  assert.match(jobBlock(dockerWorkflow, 'publish-manifest'), /^    needs: scan-candidates$/m);
  assert.doesNotMatch(releaseWorkflow, /^  scan-image:/m);
});

test('image security scans both platforms with a failing vulnerability gate', () => {
  assert.match(imageSecurityWorkflow, /^  workflow_dispatch:$/m);
  assert.match(imageSecurityWorkflow, /^  workflow_call:$/m);
  assert.doesNotMatch(imageSecurityWorkflow, /^  schedule:$/m);
  const scan = jobBlock(imageSecurityWorkflow, 'scan');
  assert.match(scan, /^        arch: \[amd64, arm64\]$/m);
  assert.match(scan, /name: image-digest-\$\{\{ matrix\.arch \}\}/);
  assert.match(scan, /IMAGE: ghcr\.io\/\$\{\{ github\.repository \}\}/);
  assert.match(scan, /aquasecurity\/trivy-action/);
  assert.match(scan, /scan-ref: \$\{\{ steps\.image\.outputs\.ref \}\}/);
  assert.match(scan, /TRIVY_PLATFORM: linux\/\$\{\{ matrix\.arch \}\}/);
  assert.match(scan, /severity: HIGH,CRITICAL/);
  assert.match(scan, /ignore-unfixed: true/);
  assert.match(scan, /exit-code: '1'/);
});

function workflowScript(workflow, step) {
  const start = workflow.indexOf(`- name: ${step}\n`);
  assert.ok(start >= 0, `Found step ${step}`);
  const script = workflow.slice(start).match(/run: \|\n((?: {10}[^\n]*\n|\n)+)/);
  assert.ok(script, `Found shell script for ${step}`);
  return script[1].replace(/^ {10}/gm, '');
}

const amd64Digest = 'sha256:' + 'a'.repeat(64);
const arm64Digest = 'sha256:' + 'b'.repeat(64);

test('candidate scans require a digest, while standalone scans use latest', () => {
  const script = workflowScript(imageSecurityWorkflow, 'Select image reference');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'scan-ref-'));
  try {
    const out = path.join(dir, 'out');
    const run = (candidate) => {
      fs.writeFileSync(out, '');
      execFileSync('bash', ['-c', script], {
        cwd: dir,
        env: { IMAGE: 'ghcr.io/o/r', CANDIDATE_ARTIFACTS: candidate, GITHUB_OUTPUT: out },
        stdio: 'pipe',
      });
      return fs.readFileSync(out, 'utf8').trim();
    };
    assert.equal(run(''), 'ref=ghcr.io/o/r:latest');
    assert.throws(() => run('true'));
    fs.writeFileSync(path.join(dir, 'image.txt'), 'latest release-sha\n');
    assert.throws(() => run('true'), /invalid candidate digest/);
    for (const digest of [amd64Digest, arm64Digest]) {
      fs.writeFileSync(path.join(dir, 'image.txt'), `${digest} release-sha\n`);
      assert.equal(run('true'), `ref=ghcr.io/o/r@${digest}`);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Docker check launches all four smoke tests and reports each result on failure', () => {
  const script = workflowScript(dockerCheckWorkflow, 'Run Docker smoke tests in parallel');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'docker-smoke-'));
  try {
    const stub = `
      npm() {
        touch "\${2#test:docker-}"
        for ((attempt = 0; attempt < 100; attempt++)); do
          if [[ -f seed && -f boot && -f storage && -f stop-order ]]; then
            echo "ran $2"
            [[ "$2" != "\${FAIL_TEST:-}" ]] || return 23
            return 0
          fi
          sleep 0.02
        done
        return 1
      }
    `;
    const run = (failure = '') => execFileSync('bash', ['-c', stub + script], {
      cwd: dir,
      env: { PATH: process.env.PATH, FAIL_TEST: failure },
      stdio: 'pipe',
    }).toString();
    assert.match(run(), /Docker stop-order smoke test \(exit 0\)/);
    assert.throws(() => run('test:docker-boot'), (error) => {
      assert.equal(error.status, 1);
      const logs = error.stdout.toString();
      for (const smoke of ['seed', 'boot', 'storage', 'stop-order']) {
        assert.match(logs, new RegExp(`ran test:docker-${smoke}\\n`));
      }
      assert.match(logs, /Docker boot smoke test failed \(exit 23\)/);
      return true;
    });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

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
