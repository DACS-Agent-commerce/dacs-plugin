import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadConfig } from '../../src/config.js';
import { ConfirmationGate } from '../../src/confirm.js';
import { SecretGuard } from '../../src/secrets.js';
import { createServer, type Deps } from '../../src/server.js';
import { SpendLedger } from '../../src/spend.js';
import { MockChain } from '../helpers.js';

test('overlapping keyless servers leave the shared interactive handler intact', async (t) => {
  const stateDir = mkdtempSync(join(tmpdir(), 'server-lifecycle-'));
  t.after(() => rmdirSync(stateDir));
  const config = loadConfig({ DEMOS_STATE_DIR: stateDir });
  const now = () => 0;
  const guard = new SecretGuard();
  const gate = new ConfirmationGate([], config.confirmTtlMs, guard, now);
  const calls: string[] = [];
  const existing: ConfirmationGate['issueInteractive'] = async (id) => {
    calls.push(id);
    return { deliveredVia: [], expiresAt: 0 };
  };
  gate.issueInteractive = existing;
  const deps: Deps = {
    surface: 'keyless',
    config,
    guard,
    gate,
    chain: new MockChain(),
    ledger: new SpendLedger(stateDir, config.dailyCapOs),
    openWallet: async () => assert.fail('unexpected wallet access'),
    now,
  };

  const first = createServer(deps);
  const second = createServer(deps);
  try {
    assert.notEqual(first, second);
    await first.close();
    assert.equal(gate.issueInteractive, existing);
    await gate.issueInteractive('other', 'title', [], { headline: 'title', rows: [], digest: '' }, {
      onApprove: async () => assert.fail('unexpected approval'),
    });
    assert.deepEqual(calls, ['other']);
  } finally {
    await second.close();
  }
  assert.equal(gate.issueInteractive, existing);
});
