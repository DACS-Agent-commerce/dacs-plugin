import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs, { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { withKeystoreLock } from '../../src/keystore-lock.js';

for (const replace of [false, true]) {
  const outcome = replace ? 'preserves a replacement lock' : 'allows the next call to take the lock';
  test(`a failed lock check closes the descriptor and ${outcome}`, async (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'lock-check-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const key = join(dir, 'placeholder');
    writeFileSync(key, '', { mode: 0o600 });
    const lock = `${realpathSync(key)}.purchase-lock`;
    const work = t.mock.fn(async () => ({}));
    const stat = fs.fstatSync;
    let checked: number | undefined;
    const fault = t.mock.method(fs, 'fstatSync', (fd: number, ...args: unknown[]) => {
      if (checked === undefined && existsSync(lock) && stat(fd).ino === statSync(lock).ino) {
        checked = fd;
        if (replace) {
          unlinkSync(lock);
          writeFileSync(lock, '', { flag: 'wx', mode: 0o600 });
        }
      }
      if (fd === checked) throw new Error('injected descriptor check failure');
      return Reflect.apply(stat, fs, [fd, ...args]);
    });
    syncBuiltinESMExports();
    try {
      await assert.rejects(withKeystoreLock(key, work), /injected descriptor check failure/);
    } finally {
      fault.mock.restore();
      syncBuiltinESMExports();
    }
    assert.equal(work.mock.callCount(), 0);
    assert.ok(checked !== undefined);
    assert.throws(() => stat(checked!), { code: 'EBADF' });
    if (replace) {
      assert.equal(readFileSync(lock, 'utf8'), '');
      return;
    }
    assert.equal(existsSync(lock), false);
    await withKeystoreLock(key, work);
    assert.equal(work.mock.callCount(), 1);
    assert.equal(existsSync(lock), false);
  });
}
