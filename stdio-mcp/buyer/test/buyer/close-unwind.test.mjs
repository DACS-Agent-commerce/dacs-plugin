import assert from 'node:assert/strict';
import test from 'node:test';
import { createCloser } from '../../src/composition-close.mjs';

for (const initial of [0, 2]) {
  test(`unwind reports a completed close failure with an initial exit code of ${initial}`, async t => {
    const { exitCode } = process, lines = [], opening = new Error('opening');
    t.after(() => { process.exitCode = exitCode; });
    process.exitCode = initial;
    t.mock.method(process.stderr, 'write', line => { lines.push(String(line)); return true; });
    const closer = createCloser({ onStuck: assert.fail });
    closer.own('guard', () => { throw new Error('closing'); });
    await assert.rejects(closer.unwind(opening), error => error === opening);
    assert.deepEqual(lines, ['dacs-buyer close: purchase_close_incomplete\n']);
    assert.equal(process.exitCode, initial || 1);
  });
}

test('ordinary close leaves the report to the factory caller', async t => {
  const { exitCode } = process, lines = [];
  t.after(() => { process.exitCode = exitCode; });
  t.mock.method(process.stderr, 'write', line => { lines.push(String(line)); return true; });
  const closer = createCloser({ onStuck: assert.fail });
  closer.own('guard', () => { throw new Error('closing'); });
  await assert.rejects(closer.close(), { code: 'purchase_close_incomplete', details: { failed: ['guard'] } });
  assert.deepEqual(lines, []);
  assert.equal(process.exitCode, exitCode);
});
