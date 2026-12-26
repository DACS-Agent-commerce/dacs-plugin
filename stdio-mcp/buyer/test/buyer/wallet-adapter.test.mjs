// Regression coverage: the wallet actions write no approval and know no approval guard.
import {test} from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import * as facade from '../../src/wallet.mjs';
import * as seam from '../../src/wallet-seam.mjs';

const WRITERS = ['recordApproval1', 'recordApproval2', 'recordReapproval', 'closeBinding'];

test('the wallet has one factory, and it neither imports a guard nor writes an approval', () => {
  assert.equal(facade.createKeystoreWalletActions, seam.createKeystoreWalletActions);
  for (const name of ['wallet.mjs', 'wallet-seam.mjs']) {
    const text = fs.readFileSync(new URL('../../src/' + name, import.meta.url), 'utf8');
    assert.doesNotMatch(text, /approval-guard|approval-paid-writes/, name);
    for (const writer of WRITERS) assert.ok(!text.includes(writer), `${name} names ${writer}`);
  }
});

test('the held wallet refuses all three actions and never reads a guard it is given', async t => {
  const stateDir = fs.mkdtempSync(join(tmpdir(), 'wallet-adapter-'));
  t.after(() => fs.rmSync(stateDir, {recursive: true, force: true}));
  const keystorePath = join(stateDir, 'wallet.json'), calls = [];
  fs.writeFileSync(keystorePath, JSON.stringify({version: 1, address: '0x' + 'b'.repeat(64)}), {mode: 0o600});
  const counted = name => async () => { calls.push(name); };
  const guard = new Proxy(Object.fromEntries(WRITERS.map(name => [name, counted(name)])), {get(target, name) { calls.push(name); return target[name]; }});
  const config = {network: 'testnet', writesEnabled: true, keystorePath, stateDir, dailyCapOs: 40_000_000_000n, rpcIsKnownTestnet: true, confirmChannels: ['tty']};
  const wallet = await seam.createKeystoreWalletActions({config, stateDir, guard, admitTestnet: counted('admit'), bindTestnet: counted('bind'),
    loadKeystore: counted('load'), openWallet: counted('open')});
  await assert.rejects(wallet.start(), {message: 'funded_purchase_unavailable'});
  await assert.rejects(wallet.purchase(), {message: 'funded_purchase_unavailable'});
  await assert.rejects(wallet.execute(), {message: 'purchase_only_operation_refused'});
  assert.deepEqual(calls, []);
});
