import test from 'node:test';
import assert from 'node:assert/strict';
import { scanLogCalls } from './helpers/log-call-scan.mjs';

test('the inventory accounts for log methods on independently supplied objects', () => {
  const file = 'src/app.mjs', find = "import { createLogger } from './util/log.mjs';";
  const replace = [
    find,
    "function write(audit) { audit.warn('audit_note', { detail: 'text' }); }",
    "function record(context) { context.logger?.['info']('http', { status: 200 }); }",
  ].join('\n');
  const { problems } = scanLogCalls({ edits: [{ file, find, replace }] });
  assert.equal(problems.filter(id => id.startsWith('log-call:' + file + ':') && id.endsWith('#unresolved-logger')).length, 2);
});

test('the inventory identifies logger factory aliases in binding defaults', () => {
  const file = 'src/app.mjs', find = "import { createLogger } from './util/log.mjs';";
  const replace = find + '\nconst { makeLog = createLogger } = options;';
  const { problems } = scanLogCalls({ edits: [{ file, find, replace }] });
  assert.equal(problems.length, 1);
  assert.match(problems[0], /^log-call:src\/app\.mjs:\d+#unresolved-binding$/);
});

test('the inventory follows logger imports in operator scripts and browser source', () => {
  const edits = [
    ['scripts/purchase-timeline.mjs', "import { pathToFileURL } from 'node:url';", '../src/util/log.mjs', 'script_note'],
    ['public/portal/portal.js', "import { sellerNamePanel } from './seller-name.mjs';", '../../src/util/log.mjs', 'page_note'],
  ].map(([file, find, path, event]) => ({
    file, find, replace: find + "\nimport { createLogger as makeLog } from '" + path + "';\nmakeLog().info('" + event + "', { detail: 'text' });",
  }));
  assert.deepEqual(scanLogCalls({ edits }).problems, ['log:page_note', 'log:page_note#detail', 'log:script_note', 'log:script_note#detail']);
});
