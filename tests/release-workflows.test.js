// Release safety invariants only: what may publish, from which commit, with which
// permissions, and behind which gates. Not a transcript of the workflow YAML.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { execFileSync } = require('node:child_process');

const root = path.join(__dirname, '..');
const read = (name) => fs.readFileSync(path.join(root, '.github/workflows', name), 'utf8');
const [release, docker, dockerCheck, ci, security] = ['release', 'docker-build', 'docker-check', 'ci', 'image-security'].map((name) => read(`${name}.yml`));

// Text of one job under `jobs:`, from its `  <id>:` header to the next job header.
function job(workflow, id) {
  const lines = workflow.split('\n');
  const start = lines.indexOf(`  ${id}:`);
  assert.notEqual(start, -1, `job ${id} must exist`);
  const next = lines.findIndex((line, index) => index > start && /^  \S/.test(line));
  return lines.slice(start, next === -1 ? lines.length : next).join('\n');
}

// Run a step's shell script in a scratch directory.
function runStep(workflow, step, { prelude = '', env = {}, files = {} }) {
  const from = workflow.indexOf(`- name: ${step}\n`);
  assert.ok(from >= 0, `Found step ${step}`);
  const [body] = workflow.slice(from).split(/\n      - /);
  const script = body.match(/run: \|\n((?: {10}[^\n]*\n|\n)+)/)[1].replace(/^ {10}/gm, '');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'release-step-'));
  const out = path.join(dir, 'out');
  try {
    for (const [name, text] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
      fs.writeFileSync(path.join(dir, name), text);
    }
    const stdout = execFileSync('bash', ['-c', prelude + script], {
      cwd: dir,
      env: { PATH: process.env.PATH, GITHUB_OUTPUT: out, ...env },
      stdio: 'pipe',
    }).toString().trim();
    return { stdout, output: fs.existsSync(out) ? fs.readFileSync(out, 'utf8').trim() : '' };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test('release runs only from a successful CI push to main, and tags that run head_sha', () => {
  assert.match(release, /^  workflow_run:\n    workflows: \[CI\]\n    types: \[completed\]\n    branches: \[main\]$/m);
  assert.doesNotMatch(release, /^  push:$/m);
  for (const [field, value] of [['conclusion', 'success'], ['event', 'push'], ['head_branch', 'main']]) {
    assert.ok(job(release, 'release').includes(`github.event.workflow_run.${field} == '${value}'`), field);
  }
  assert.match(release, /^          ref: \$\{\{ github\.event\.workflow_run\.head_sha \}\}$/m);
  assert.match(release, /^          RELEASE_SHA: \$\{\{ github\.event\.workflow_run\.head_sha \}\}$/m);
  assert.match(release, /--target "\$RELEASE_SHA"/);
  assert.match(release, /--title "\$TITLE" --notes-file "\$BODY_FILE"/);
  assert.doesNotMatch(release, /GITHUB_SHA|github\.sha/);
});

test('release notes come from .changelog/RELEASE.md and must name the new version', () => {
  const script = fs.readFileSync(path.join(root, 'scripts/release-title.js'), 'utf8');
  const runnerTemp = fs.mkdtempSync(path.join(os.tmpdir(), 'release-runner-'));
  try {
    // GitHub runs run: blocks with bash -eo pipefail.
    const notes = (text) => runStep(release, 'Prepare release notes', {
      prelude: 'set -eo pipefail\n',
      env: { VERSION: '9.9.9', RUNNER_TEMP: runnerTemp },
      files: { 'scripts/release-title.js': script, ...(text === undefined ? {} : { '.changelog/RELEASE.md': text }) },
    }).output;
    assert.throws(() => notes(undefined), { status: 1 });
    assert.throws(() => notes('# Release v9.9.8 - Stale\n\n- old\n'), { status: 1 });
    assert.equal(notes('# Release v9.9.9 - Bright Nova\n\n- new\n'), `title=Release v9.9.9 - Bright Nova\nbody_file=${runnerTemp}/release-body.md`);
    assert.equal(fs.readFileSync(path.join(runnerTemp, 'release-body.md'), 'utf8'), '- new\n');
  } finally {
    fs.rmSync(runnerTemp, { recursive: true, force: true });
  }
});

test('images publish only for a newly created tag, and recovery cannot move latest', () => {
  assert.match(release, /^      release_created: \$\{\{ steps\.tag-check\.outputs\.exists == 'false' \}\}$/m);
  const publishImage = job(release, 'publish-image');
  assert.match(publishImage, /^    if: \$\{\{ needs\.release\.result == 'success' && needs\.release\.outputs\.release_created == 'true' \}\}$/m);
  assert.match(publishImage, /^      publish_latest: true$/m);
  const dispatch = docker.slice(docker.indexOf('  workflow_dispatch:'), docker.indexOf('\npermissions:'));
  assert.doesNotMatch(dispatch, /publish_latest/);
  const manifest = job(docker, 'publish-manifest');
  assert.match(manifest, /if: inputs\.publish_latest\n        id: latest-check\n(?:(?!      - ).*\n)*?.*scripts\/should-promote-latest\.sh "\$RELEASE_TAG"/);
  assert.match(manifest, /PUBLISH_LATEST: \$\{\{ steps\.latest-check\.outputs\.promote \}\}$/m);
  // Only a missing tag (git status 2) permits creating one; a failed lookup does not.
  const lookup = (status) => runStep(release, 'Check if tag exists', {
    prelude: `git() { return ${status}; }\n`, env: { TAG: 'v1.2.3' },
  }).output;
  assert.equal(lookup(0), 'exists=true');
  assert.equal(lookup(2), 'exists=false');
  assert.throws(() => lookup(128), { status: 128 });
});

test('the runtime image is rebuilt without cache under the stage name the Dockerfile declares', () => {
  const dockerfile = fs.readFileSync(path.join(root, 'Dockerfile'), 'utf8');
  const lastFrom = dockerfile.lastIndexOf('\nFROM ');
  const finalStage = dockerfile.slice(lastFrom + 1).split('\n')[0].match(/ AS (\S+)$/)?.[1];
  assert.equal(finalStage, 'runtime');
  // The upgrade must sit in the final stage, the one that is published.
  assert.match(dockerfile.slice(lastFrom), /^RUN apk upgrade --no-cache && apk add --no-cache tini zip unzip$/m);
  assert.match(job(docker, 'build'), new RegExp(`^          no-cache-filters: ${finalStage}$`, 'm'));
  // The PR check must rebuild the same stage fresh, or Trivy scans restored cache layers.
  assert.match(job(dockerCheck, 'docker-check'), new RegExp(`^          no-cache-filters: ${finalStage}$`, 'm'));
});

test('write permissions stay on the publication jobs', () => {
  assert.match(release, /^permissions:\n  contents: read$/m);
  assert.match(docker, /^permissions: \{\}$/m);
  assert.equal(release.match(/: write/g).length, 4);
  const releaseJob = job(release, 'release');
  const publishImage = job(release, 'publish-image');
  assert.match(releaseJob, /^      contents: write$/m);
  assert.doesNotMatch(releaseJob, /^      (?:id-token|attestations): write$/m);
  assert.match(publishImage, /^      packages: write$/m);
  assert.match(publishImage, /^      id-token: write$/m);
  assert.match(publishImage, /^      attestations: write$/m);
  assert.equal(docker.match(/: write/g).length, 4);
  const buildJob = job(docker, 'build');
  const scanJob = job(docker, 'scan-candidates');
  const manifestJob = job(docker, 'publish-manifest');
  assert.match(buildJob, /^      packages: write$/m);
  assert.doesNotMatch(buildJob, /^      (?:id-token|attestations): write$/m);
  assert.doesNotMatch(scanJob, /^      (?:id-token|attestations): write$/m);
  assert.match(manifestJob, /^      packages: write$/m);
  assert.match(manifestJob, /^      id-token: write$/m);
  assert.match(manifestJob, /^      attestations: write$/m);
});

test('the required CI jobs keep their check names and run on every PR to main', () => {
  assert.match(ci, /^name: CI$/m);
  assert.match(ci, /^  pull_request:\n    branches: \[main\]\n  push:\n    branches: \[main\]$/m);
  for (const check of ['backend-tests', 'admin']) {
    assert.doesNotMatch(job(ci, check), /^    (?:name|if|uses):/m);
  }
});

test('release tags need smoke tests, then both candidate scans, then the manifest', () => {
  const build = job(docker, 'build');
  assert.match(build, /^    strategy:\n      fail-fast: false$/m);
  const pull = build.indexOf('- name: Pull candidate for smoke tests');
  const smoke = build.indexOf('- name: Run Docker smoke tests in parallel');
  const record = build.indexOf('- name: Record image digest and revision');
  assert.ok(pull >= 0 && pull < smoke && smoke < record);
  const pullStep = build.slice(pull, smoke);
  assert.doesNotMatch(pullStep, /^\s+if:/m);
  assert.match(pullStep, /^          PLATFORM: linux\/\$\{\{ matrix\.arch \}\}$/m);
  assert.match(pullStep, /docker pull --platform "\$PLATFORM" "\$IMAGE"/);
  const smokeStep = build.slice(smoke, record);
  assert.doesNotMatch(smokeStep, /^\s+if:/m);
  assert.match(smokeStep, /bash scripts\/docker-smoke-all\.sh/);
  assert.equal(smokeStep.match(/IMAGE: ghcr\.io\/\$\{\{ github\.repository \}\}@\$\{\{ steps\.image\.outputs\.digest \}\}$/gm).length, 3);
  assert.match(job(docker, 'scan-candidates'), /^    needs: build$/m);
  assert.match(job(docker, 'scan-candidates'), /^    uses: \.\/\.github\/workflows\/image-security\.yml$/m);
  assert.match(job(docker, 'scan-candidates'), /^      candidate_artifacts: true$/m);
  assert.match(job(docker, 'publish-manifest'), /^    needs: scan-candidates$/m);
  assert.match(security, /^  schedule:\n    - cron: '17 6 \* \* 1'$/m);
  assert.match(security, /^  workflow_dispatch:$/m);
  assert.match(security, /^  workflow_call:$/m);
  const scan = job(security, 'scan');
  assert.match(scan, /arch: \[amd64, arm64\]/);
  assert.match(scan, /name: image-digest-\$\{\{ matrix\.arch \}\}/);
  assert.match(scan, /uses: aquasecurity\/trivy-action@/);
  assert.match(scan, /TRIVY_PLATFORM: linux\/\$\{\{ matrix\.arch \}\}/);
  assert.match(scan, /scan-ref: \$\{\{ steps\.image\.outputs\.ref \}\}/);
  assert.match(scan, /severity: HIGH,CRITICAL/);
  assert.match(scan, /exit-code: '1'/);
});

test('candidate scans and the manifest use exactly the built digests', () => {
  const [amd64, arm64] = ['a', 'b'].map((c) => `sha256:${c.repeat(64)}`);
  const select = (files, candidateArtifacts = 'true') => runStep(security, 'Select image reference', {
    env: { IMAGE: 'ghcr.io/o/r', CANDIDATE_ARTIFACTS: candidateArtifacts }, files,
  }).output;
  assert.equal(select({ 'image.txt': `${amd64} sha\n` }), `ref=ghcr.io/o/r@${amd64}`);
  assert.equal(select({}, ''), 'ref=ghcr.io/o/r:latest');
  assert.throws(() => select({}));
  assert.throws(() => select({ 'image.txt': 'latest sha\n' }));

  const publish = (latest, arm64Revision = 'sha') => runStep(docker, 'Publish multi-arch manifest', {
    prelude: 'docker() { printf "%s\\n" "$@"; }\n',
    env: { IMAGE: 'ghcr.io/o/r', RELEASE_TAG: 'v1.2.3', PUBLISH_LATEST: latest },
    files: {
      'image-digest-amd64/image.txt': `${amd64} sha\n`,
      'image-digest-arm64/image.txt': `${arm64} ${arm64Revision}\n`,
    },
  }).stdout.split('\n');
  for (const latest of ['', 'false', 'true']) {
    assert.deepEqual(publish(latest), [
      'buildx', 'imagetools', 'create', '--tag', 'ghcr.io/o/r:v1.2.3',
      ...(latest === 'true' ? ['--tag', 'ghcr.io/o/r:latest'] : []),
      `ghcr.io/o/r@${amd64}`, `ghcr.io/o/r@${arm64}`,
    ]);
  }
  assert.throws(() => publish('true', 'different-sha'));
});

test('publish-manifest exports the verified index digest and attests provenance with a SHA-pinned action', () => {
  const manifest = job(docker, 'publish-manifest');
  const verifyIdx = manifest.indexOf('- name: Verify multi-arch manifest');
  const attestIdx = manifest.indexOf('uses: actions/attest-build-provenance@');
  assert.ok(verifyIdx >= 0, 'Verify multi-arch manifest step must exist');
  assert.ok(attestIdx > verifyIdx, 'actions/attest-build-provenance must run after Verify multi-arch manifest');

  const attestStep = manifest.slice(manifest.lastIndexOf('- name:', attestIdx), manifest.indexOf('\n      - name:', attestIdx));
  assert.match(attestStep, /uses: actions\/attest-build-provenance@[0-9a-f]{40}\s+# v\d+/);
  assert.match(attestStep, /^          subject-name: ghcr\.io\/\$\{\{ github\.repository \}\}$/m);
  assert.match(attestStep, /^          subject-digest: \$\{\{ steps\.manifest\.outputs\.digest \}\}$/m);
  assert.match(attestStep, /^          push-to-registry: true$/m);

  const indexDigest = `sha256:${'c'.repeat(64)}`;
  const validManifest = JSON.stringify({
    manifests: [
      { platform: { os: 'linux', architecture: 'amd64' } },
      { platform: { os: 'linux', architecture: 'arm64' } },
    ],
  });
  const missingArm64 = JSON.stringify({
    manifests: [{ platform: { os: 'linux', architecture: 'amd64' } }],
  });
  const verify = (rawJson, digestOut) => runStep(docker, 'Verify multi-arch manifest', {
    prelude: [
      'docker() {',
      '  if [[ "$*" == *"--raw"* ]]; then',
      `    printf '%s\\n' '${rawJson}'`,
      '  else',
      `    printf '%s\\n' '${digestOut}'`,
      '  fi',
      '}',
      '',
    ].join('\n'),
    env: { IMAGE_REF: 'ghcr.io/o/r:v1.2.3' },
  }).output;

  assert.equal(verify(validManifest, indexDigest), `digest=${indexDigest}`);
  assert.throws(() => verify(missingArm64, indexDigest));
  assert.throws(() => verify(validManifest, 'not-a-digest'));
});

test('docker-check scans the local amd64 image with the same Trivy settings as image-security', () => {
  assert.match(dockerCheck, /^permissions:\n  contents: read$/m);
  assert.doesNotMatch(dockerCheck, /:\s*write\b|packages:/);
  assert.match(dockerCheck, /^      - \.github\/workflows\/image-security\.yml$/m);

  const checkJob = job(dockerCheck, 'docker-check');
  const smokeIdx = checkJob.indexOf('- name: Run Docker smoke tests in parallel');
  const scanIdx = checkJob.indexOf('- name: Scan image for fixable vulnerabilities');
  const reportIdx = checkJob.indexOf('- name: Report vulnerability scan results');
  assert.ok(smokeIdx >= 0 && smokeIdx < scanIdx && scanIdx < reportIdx, 'Trivy scan must run after smoke tests and before summary reporting');

  const extractStep = (workflowJob, name) => {
    const start = workflowJob.indexOf(`- name: ${name}\n`);
    assert.ok(start >= 0, `step ${name} must exist`);
    const next = workflowJob.indexOf('\n      - name:', start + 1);
    return workflowJob.slice(start, next === -1 ? workflowJob.length : next);
  };

  const checkScanStep = extractStep(checkJob, 'Scan image for fixable vulnerabilities');
  const securityScanStep = extractStep(job(security, 'scan'), 'Scan image for fixable vulnerabilities');

  const trivySha = (step) => {
    const match = step.match(/^\s+uses: aquasecurity\/trivy-action@([0-9a-f]{40})\b/m);
    assert.ok(match, 'Trivy action must be pinned to a full 40-char commit SHA');
    return match[1];
  };
  const stepInput = (step, key) => {
    const match = step.match(new RegExp(`^\\s+${key}:\\s*(.+)$`, 'm'));
    assert.ok(match, `step must define ${key}`);
    return match[1].trim();
  };

  assert.equal(trivySha(checkScanStep), trivySha(securityScanStep), 'Trivy action SHA must match image-security.yml');
  for (const key of ['scanners', 'severity', 'ignore-unfixed', 'exit-code', 'output']) {
    assert.equal(stepInput(checkScanStep, key), stepInput(securityScanStep, key), `Trivy ${key} must match image-security.yml`);
  }

  assert.equal(stepInput(checkScanStep, 'scan-ref'), '${{ env.IMAGE }}');
  assert.equal(stepInput(checkScanStep, 'scanners'), 'vuln');
  assert.equal(stepInput(checkScanStep, 'severity'), 'HIGH,CRITICAL');
  assert.equal(stepInput(checkScanStep, 'ignore-unfixed'), 'true');
  assert.equal(stepInput(checkScanStep, 'exit-code'), "'1'");
  assert.equal(stepInput(checkScanStep, 'output'), 'trivy-results.txt');
  assert.equal(stepInput(checkScanStep, 'TRIVY_IMAGE_SRC'), 'docker');
  assert.equal(stepInput(checkScanStep, 'TRIVY_PLATFORM'), 'linux/amd64');

  const reportStep = extractStep(checkJob, 'Report vulnerability scan results');
  assert.match(reportStep, /^\s+if: \$\{\{ !cancelled\(\) && hashFiles\('trivy-results\.txt'\) != '' \}\}$/m);

  const summaryDir = fs.mkdtempSync(path.join(os.tmpdir(), 'trivy-summary-'));
  const summaryFile = path.join(summaryDir, 'summary.md');
  try {
    const { stdout } = runStep(dockerCheck, 'Report vulnerability scan results', {
      env: { PLATFORM: 'linux/amd64', GITHUB_STEP_SUMMARY: summaryFile },
      files: { 'trivy-results.txt': 'busybox CVE-2026-124747 HIGH\n' },
    });
    assert.equal(stdout, 'busybox CVE-2026-124747 HIGH');
    const summary = fs.readFileSync(summaryFile, 'utf8');
    assert.match(summary, /### Fixable HIGH and CRITICAL vulnerabilities \(linux\/amd64\)/);
    assert.match(summary, /busybox CVE-2026-124747 HIGH/);
  } finally {
    fs.rmSync(summaryDir, { recursive: true, force: true });
  }
});
