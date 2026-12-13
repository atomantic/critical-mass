const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

test('every direct workflow runner job has a positive job-level timeout', () => {
  const workflowDir = path.join(__dirname, '..', '.github/workflows');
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
