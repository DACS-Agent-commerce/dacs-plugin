import assert from 'node:assert/strict';
import { ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { copyFileSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { runInstalledBoot } from '../scripts/check-embedded-wallet-package.mjs';

function fixture(t) {
  const work = mkdtempSync(join(tmpdir(), 'boot-'));
  t.after(() => rmSync(work, { recursive: true, force: true }));
  writeFileSync(join(work, 'package.json'), JSON.stringify({ bin: 'boot.mjs' }));
  copyFileSync(new URL('./fixtures/installed-boot.mjs', import.meta.url), join(work, 'boot.mjs'));
  const ready = new Error('health received');
  const boot = (options) => runInstalledBoot({
    installedRoot: work, project: work, work, configuration: 'disabled', signal: t.signal,
    add(name, ok) {
      assert.equal(name, 'installed bin boots on 127.0.0.1 within 30s');
      assert.equal(ok, true);
      throw ready;
    },
    ...options,
  });
  return { boot, work, ready };
}

test('each start uses a separate private data directory', async t => {
  const { boot, work, ready } = fixture(t);
  for (let i = 0; i < 2; i++) await assert.rejects(boot(), ready);
  const dirs = readFileSync(join(work, 'starts'), 'utf8').trim().split('\n');
  assert.equal(new Set(dirs).size, 2);
  for (const dir of dirs) assert.equal(statSync(dir).mode & 0o777, 0o700);
});

test('the start result reports the spawn code before the polling deadline', async t => {
  const { boot, work } = fixture(t);
  const results = [];
  const signal = AbortSignal.timeout(3000);
  await boot({ project: join(work, 'absent'), signal, add: (...args) => results.push(args) });
  assert.equal(signal.aborted, false);
  assert.deepEqual(results, [['installed bin boots on 127.0.0.1 within 30s', false, 'spawn ENOENT']]);
});

test('a standalone start accepts an omitted deadline signal', async t => {
  const { boot, ready } = fixture(t);
  await assert.rejects(boot({ signal: undefined }), ready);
});

test('a health response followed by exit has separate lifetime and output results', async t => {
  const { boot } = fixture(t);
  const request = globalThis.fetch;
  for (const mode of ['quiet', 'cookie']) {
    const fetch = t.mock.method(globalThis, 'fetch', async (url, { signal }) => {
      const response = await request(url, { signal, headers: { 'x-stop-after-health': mode, connection: 'close' } });
      // Deliver the first successful response once the child exit has stopped polling.
      if (!signal.aborted) await once(signal, 'abort', { signal: t.signal });
      return response;
    });
    const results = [];
    await boot({ add: (name, ok) => results.push([name, ok]) });
    fetch.mock.restore();
    assert.deepEqual(results, [
      ['installed bin boots on 127.0.0.1 within 30s', true],
      ['installed bin stays up for checks', false],
      ['server output contains no cookie key', mode === 'quiet'],
    ]);
  }
});

test('a bounded shutdown preserves the original check error', async t => {
  const { boot, ready } = fixture(t);
  const kill = ChildProcess.prototype.kill;
  let child;
  t.mock.method(ChildProcess.prototype, 'kill', function (signal) {
    assert.equal(signal, 'SIGKILL');
    child = this;
    return true;
  });
  try {
    await assert.rejects(boot(), ready);
    assert.ok(child);
  } finally {
    if (child && child.exitCode === null && child.signalCode === null) {
      const exited = new Promise(resolve => child.once('exit', resolve));
      kill.call(child, 'SIGKILL');
      await exited;
    }
  }
});
