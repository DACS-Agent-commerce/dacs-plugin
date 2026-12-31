// Runs only by its own path, after `import-check.mjs finalize`, on the reports of a real run. Its name keeps it out of `npm test`.
import assert from 'node:assert/strict';
import { readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { IMPORT_CHECK_LIMITS } from '../../scripts/public-gate/redact.mjs';
import { realGraphProblems, resultLabels } from '../lib/real-graph-acceptance.mjs';

function readReport(runRoot, plugin) {
  const file = path.join(runRoot, `import-check-${plugin}.json`);
  assert.ok(statSync(file).size <= IMPORT_CHECK_LIMITS.reportBytes, `the ${plugin} report is over its size limit`);
  const report = JSON.parse(readFileSync(file, 'utf8'));
  assert.deepEqual([report.schemaVersion, report.plugin], [1, plugin]);
  assert.match(report.runIdentity, /^[0-9a-f]{32}$/);
  return report;
}

/** The http-mcp report of the run, or null when there is no absolute run root or the report is missing or malformed. */
function httpReport(runRoot) {
  try {
    return path.isAbsolute(runRoot) ? readReport(runRoot, 'http-mcp') : null;
  } catch {
    return null;
  }
}

// Printed before the test, so that the lines are there whether it passes or fails.
console.log(resultLabels(httpReport(process.env.DACS_IMPORT_CHECK_RUN_ROOT)).join('\n'));

test('the final report of http-mcp shows a finished scan of all thirteen tools and of src/app.mjs, in the same run as the stdio report', () => {
  const runRoot = process.env.DACS_IMPORT_CHECK_RUN_ROOT;
  assert.ok(runRoot !== undefined && path.isAbsolute(runRoot), 'DACS_IMPORT_CHECK_RUN_ROOT must be an absolute path');
  const [http, stdio] = ['http-mcp', 'stdio-mcp'].map((plugin) => readReport(runRoot, plugin));
  assert.equal(http.runIdentity, stdio.runIdentity);
  assert.deepEqual(realGraphProblems(http), []);
});
