import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, readFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { boundedSignal, withTimeout } from '../../scripts/check-embedded-wallet-package.mjs';

export async function withServedBin({ root, work, signal, env }, check) {
  const socket = createServer().listen(0, '127.0.0.1');
  await once(socket, 'listening');
  const { port } = socket.address();
  await new Promise(resolve => socket.close(resolve));
  const origin = 'http://127.0.0.1:' + port;
  const { bin } = JSON.parse(readFileSync(join(root, 'package.json')));
  const path = join(root, typeof bin === 'string' ? bin : Object.values(bin)[0]);
  const child = spawn(process.execPath, [path], {
    cwd: work, stdio: ['ignore', 'ignore', 'pipe'],
    env: {
      PATH: process.env.PATH, NODE_ENV: 'production', HOST: '127.0.0.1', PORT: String(port),
      DACS_PUBLIC_ORIGIN: origin, DACS_ALLOW_INSECURE_LOCALHOST: '1', DACS_LOG_LEVEL: 'warn',
      DACS_DATA_DIR: mkdtempSync(join(work, 'data-')), DACS_OAUTH_COOKIE_KEYS: randomBytes(32).toString('base64url'),
      DACS_PORTAL_AUTO_ADVANCE: 'off', DACS_SHOWCASE_REPORT_VIEW: '0', ...env,
    },
  });
  let output = '';
  child.stderr.on('data', chunk => { output += chunk; });
  const stopped = new AbortController();
  const exit = once(child, 'exit').then(([code]) => {
    stopped.abort(new Error('bin exit ' + code + ' ' + output));
    return code;
  }, error => { stopped.abort(error); return null; });
  const active = AbortSignal.any([signal, stopped.signal]);
  const startup = boundedSignal(30_000, active);
  try {
    for (;;) {
      startup.throwIfAborted();
      const status = await fetch(origin + '/health', { signal: startup }).then(r => r.status, () => null);
      if (status === 200) break;
      await delay(100, undefined, { signal: startup }).catch(() => {});
    }
    await check(origin, active);
    active.throwIfAborted();
    child.kill('SIGTERM');
    assert.equal(await withTimeout(exit, 15_000, 'shutdown'), 0);
  } finally {
    if (!stopped.signal.aborted) {
      child.kill('SIGKILL');
      await withTimeout(exit, 5000, 'stop').catch(() => {});
    }
  }
}
