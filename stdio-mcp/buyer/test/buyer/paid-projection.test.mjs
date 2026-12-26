import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

test('paid status, signed records and delivery agree across projection, a size refusal and restart', t => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'paid-projection-')));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  chmodSync(home, 0o700);
  const entry = fileURLToPath(new URL('../helpers/paid-projection.mjs', import.meta.url));
  const read = (...args) => {
    const run = spawnSync(process.execPath, [entry, home, ...args], { encoding: 'utf8', timeout: 240_000, killSignal: 'SIGKILL' });
    assert.ifError(run.error);
    assert.equal(run.status, 0, run.stderr);
    return JSON.parse(run.stdout);
  };
  const paid = read();
  assert.deepEqual(read(paid.purchaseId), paid);
});
