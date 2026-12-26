import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadConfig } from '../../src/config.js';
import { ConfirmationGate } from '../../src/confirm.js';
import { AUTH_FILE_NAME, listenKeyless } from '../../src/http_transport.js';
import { SecretGuard } from '../../src/secrets.js';
import type { Deps } from '../../src/server.js';
import { SpendLedger } from '../../src/spend.js';
import { MockChain } from '../helpers.js';

function keyless(t: TestContext): Deps {
  const stateDir = mkdtempSync(join(tmpdir(), 'keyless-http-'));
  t.after(() => rmSync(stateDir, { recursive: true, force: true }));
  const config = loadConfig({ DEMOS_STATE_DIR: stateDir, DEMOS_NETWORK: 'testnet' });
  config.writesEnabled = false;
  const guard = new SecretGuard();
  return {
    config,
    guard,
    chain: new MockChain(),
    gate: new ConfirmationGate([], config.confirmTtlMs, guard),
    ledger: new SpendLedger(stateDir, config.dailyCapOs),
    surface: 'keyless',
    openWallet: async () => { throw new Error('unexpected wallet access'); },
  };
}

test('a busy port keeps the listening server’s authentication file and bearer valid', async (t) => {
  const deps = keyless(t);
  const first = await listenKeyless(deps);
  t.after(first.close);
  const original = readFileSync(first.authPath);
  const { bearer } = JSON.parse(original.toString('utf8'));
  await assert.rejects(listenKeyless(deps, first.port), { code: 'EADDRINUSE' });
  assert.ok(original.equals(readFileSync(first.authPath)));
  const response = await fetch(new URL('/health', first.url), {
    headers: { Authorization: `Bearer ${bearer}` },
    signal: AbortSignal.timeout(5000),
  });
  assert.equal(response.status, 200);
  assert.equal((await response.json()).ok, true);
});

test('the listener closes when saving the authentication file fails', async (t) => {
  const deps = keyless(t);
  mkdirSync(join(deps.config.stateDir, AUTH_FILE_NAME), { mode: 0o700 });
  const listen = Server.prototype.listen;
  let bound: Server | undefined;
  t.mock.method(Server.prototype, 'listen', function (this: Server, ...args: unknown[]) {
    this.once('listening', () => { bound = this; });
    t.after(() => { if (this.listening) this.close(); });
    return Reflect.apply(listen, this, args);
  });
  await assert.rejects(listenKeyless(deps), { code: 'EISDIR' });
  assert.ok(bound);
  assert.equal(bound.listening, false);
});
