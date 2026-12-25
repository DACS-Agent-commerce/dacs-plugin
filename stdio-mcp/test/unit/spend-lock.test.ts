import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs, { existsSync, lstatSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SpendCapError, SpendLedger } from '../../src/spend.js';

const CAP = 10_000_000_000n;
const ONE = { priceOs: 1_000_000_000n, networkFeeOs: 0n, storageFeeOs: 0n };
const NOW = () => new Date('2026-10-05T12:00:00.000Z');

const ERRNO_CASES: Array<[string, RegExp]> = [
  ['EACCES', /no permission.*EACCES/],
  ['EPERM', /no permission.*EPERM/],
  ['EROFS', /read-only file system.*EROFS/],
  ['ENOSPC', /disk full.*ENOSPC/],
  ['EDQUOT', /disk full.*EDQUOT/],
  ['EMFILE', /failed to open.*EMFILE/],
];

for (const [errno, pattern] of ERRNO_CASES) {
  test(`withLock fails immediately on ${errno} without debiting`, (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'spend-lock-err-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const lockPath = join(dir, 'spend-ledger.json.lock');
    const injected = Object.assign(new Error(`${errno}: injected lock open failure`), { code: errno });
    const realOpenSync = fs.openSync;
    let calls = 0;
    t.mock.method(fs, 'openSync', (...args: Parameters<typeof fs.openSync>) => {
      if (args[0] === lockPath && args[1] === 'wx') {
        calls++;
        throw injected;
      }
      return realOpenSync(...args);
    });
    syncBuiltinESMExports();
    t.after(() => {
      t.mock.restoreAll();
      syncBuiltinESMExports();
    });

    const ledger = new SpendLedger(dir, CAP, NOW);
    const start = Date.now();
    assert.throws(
      () => ledger.reserve(ONE, 'pay'),
      (error: unknown) => {
        assert.ok(error instanceof SpendCapError);
        assert.equal(error.code, 'purchase_budget_locked_reconcile_before_retry');
        assert.equal(error.step, undefined);
        assert.match(error.message, pattern);
        assert.equal(error.cause, injected);
        return true;
      },
    );
    const elapsed = Date.now() - start;
    assert.equal(calls, 1, 'non-EEXIST lock error must not be retried');
    assert.ok(elapsed < 2_000, `expected immediate failure, took ${elapsed}ms`);
    assert.equal(existsSync(join(dir, 'spend-ledger.json')), false);
  });
}

test('withLock keeps retrying EEXIST and reports the held lock without removing it', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'spend-lock-eexist-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const lockPath = join(dir, 'spend-ledger.json.lock');
  writeFileSync(lockPath, 'held-by-other', { mode: 0o600 });

  const ledger = new SpendLedger(dir, CAP, NOW);
  const start = Date.now();
  assert.throws(
    () => (ledger as unknown as { withLock<T>(fn: () => T, until: number): T }).withLock(() => 'never', start + 60),
    (error: unknown) => {
      assert.ok(error instanceof SpendCapError);
      assert.equal(error.code, 'purchase_budget_locked_reconcile_before_retry');
      assert.match(error.message, /locked by another process/);
      return true;
    },
  );
  assert.equal(readFileSync(lockPath, 'utf8'), 'held-by-other');
  assert.equal(existsSync(join(dir, 'spend-ledger.json')), false);
});

test('withLock removes the lock file only when ino and dev still match', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'spend-lock-ino-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const lockPath = join(dir, 'spend-ledger.json.lock');
  const otherPath = join(dir, 'other-lock');
  const ledger = new SpendLedger(dir, CAP, NOW);
  const runLocked = <T>(fn: () => T): T =>
    (ledger as unknown as { withLock<U>(work: () => U): U }).withLock(fn);

  // Matching file is removed on normal exit.
  const ok = runLocked(() => 'done');
  assert.equal(ok, 'done');
  assert.equal(existsSync(lockPath), false);

  // Replaced regular file is preserved.
  runLocked(() => {
    writeFileSync(otherPath, 'replacement', { mode: 0o600 });
    renameSync(otherPath, lockPath);
  });
  assert.equal(existsSync(lockPath), true);
  assert.equal(readFileSync(lockPath, 'utf8'), 'replacement');
  unlinkSync(lockPath);

  // Replaced symlink is preserved.
  const target = join(dir, 'sym-target');
  writeFileSync(target, 'target-content', { mode: 0o600 });
  runLocked(() => {
    unlinkSync(lockPath);
    symlinkSync(target, lockPath);
  });
  assert.equal(lstatSync(lockPath).isSymbolicLink(), true);
  unlinkSync(lockPath);

  // Already-deleted lock file exits cleanly.
  assert.equal(
    runLocked(() => {
      unlinkSync(lockPath);
      return 'removed-inside';
    }),
    'removed-inside',
  );
  assert.equal(existsSync(lockPath), false);

  // Callback error propagates and still preserves a replacement file.
  const boom = new Error('callback failure');
  assert.throws(
    () =>
      runLocked(() => {
        writeFileSync(otherPath, 'keep-me', { mode: 0o600 });
        renameSync(otherPath, lockPath);
        throw boom;
      }),
    (error: unknown) => error === boom,
  );
  assert.equal(readFileSync(lockPath, 'utf8'), 'keep-me');
});

test('withLock preserves the lock file when ino matches but dev differs', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'spend-lock-dev-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const lockPath = join(dir, 'spend-ledger.json.lock');
  const realLstatSync = fs.lstatSync;
  let lstatCalls = 0;
  let fakedDev: number | bigint | undefined;
  t.mock.method(fs, 'lstatSync', (...args: Parameters<typeof fs.lstatSync>) => {
    const st = realLstatSync(...args);
    if (args[0] === lockPath) {
      lstatCalls += 1;
      fakedDev = typeof st.dev === 'bigint' ? st.dev + 1n : st.dev + 1;
      return Object.assign(Object.create(Object.getPrototypeOf(st)), st, { dev: fakedDev });
    }
    return st;
  });
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });

  const ledger = new SpendLedger(dir, CAP, NOW);
  const result = (ledger as unknown as { withLock<T>(fn: () => T): T }).withLock(() => 'done');
  assert.equal(result, 'done');
  assert.equal(lstatCalls, 1);
  assert.notEqual(fakedDev, undefined);
  assert.equal(existsSync(lockPath), true);
  unlinkSync(lockPath);
});
