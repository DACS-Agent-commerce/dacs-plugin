import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import * as fs from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createBuyer} from '../../src/engine.mjs';
import {captureIntent, createKeystoreWalletActions} from '../../src/wallet.mjs';
import {makeIntent} from './wallet-worker.mjs';
import {createFixtureSeller} from '../helpers/fixture-seller.mjs';
import {createOfflineWallet} from '../helpers/simulated-wallet.mjs';

const terms = {price: {kind: 'fixed', currency: 'DEM', amount: '1'}, listingId: 'listing', version: 1,
  payee: '0x' + 'a'.repeat(64), expiresAt: 123456};
const transport = {deployer: '0x' + 'b'.repeat(64), nonce: 4, networkBinding: {chainIdentity: 'c'.repeat(64)}};
const refusal = async (action, message) => {
  try { await action(); return false; } catch (error) { return error?.message === message; }
};

test('funded Start and Pay are shut and every purchase input check holds', async t => {
  const root = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), 'funded-hold-')));
  t.after(() => fs.rmSync(root, {recursive: true, force: true}));
  const keyDir = join(root, 'key'), stateDir = join(root, 'state');
  for (const dir of [keyDir, stateDir]) fs.mkdirSync(dir);
  const keystorePath = join(keyDir, 'ks');
  fs.writeFileSync(keystorePath, JSON.stringify({address: transport.deployer}), {mode: 0o600});
  // One unit below price plus fee, so a negative anchor cost would make the purchase fit.
  const wallet = await createKeystoreWalletActions({stateDir, config: {keystorePath, network: 'testnet',
    writesEnabled: true, dailyCapOs: 1_299_999_999n}, admitTestnet: async () => { throw Error('admission'); }});
  const funded = createBuyer({wallet}), simulated = createBuyer({stateDir, wallet: createOfflineWallet(), seller: createFixtureSeller()});
  const approve = async () => true;

  // Every way into a funded Start or Pay: the wallet's own two calls and the engine in keystore mode.
  const ways = {
    'wallet start': () => wallet.start(),
    'wallet purchase': () => wallet.purchase(),
    'engine buy': () => funded.buy({}, approve),
    'engine resume': () => funded.resume('missing', approve),
  };
  const open = [];
  for (const [name, action] of Object.entries(ways)) {
    if (!await refusal(action, 'funded_purchase_unavailable')) open.push(name);
  }

  const intent = makeIntent(terms, {data: {agreement: 'agreement', jobId: 'job', signature: 'first'}});
  captureIntent(intent, transport);
  const identity = Buffer.from(intent.writes[1].bytes, 'hex');
  identity[identity.length - 1] |= 0x80;
  const highBit = structuredClone(intent);
  Object.assign(highBit.writes[1], {bytes: identity.toString('hex'), messageHash: createHash('sha256').update(identity).digest('hex')});
  const stoppedBy = async (dir, action, code) => {
    const marker = join(dir, 'STOP');
    fs.writeFileSync(marker, '');
    try { return await refusal(action, code); } finally { fs.unlinkSync(marker); }
  };
  const budget = anchor => () => wallet.checkBudget(terms, '300000000', anchor);
  const checks = {
    'payee must be text': () => refusal(() => captureIntent({...intent, payee: [intent.payee]}, transport), 'purchase_authority_refused'),
    'presentation characters are plain hex': () => refusal(() => captureIntent(highBit, transport), 'purchase_authority_refused'),
    'the storage reserve is not negative': () => refusal(budget(-1n), 'purchase_storage_reserve_required'),
    'STOP beside the key stops the wallet': () => stoppedBy(keyDir, budget(1n), 'funded_purchase_unavailable'),
    'STOP in the state folder stops the wallet': () => stoppedBy(stateDir, budget(1n), 'funded_purchase_unavailable'),
    'STOP stops the engine': () => stoppedBy(stateDir, () => simulated.buy('fixture-report', approve), 'Writes are stopped'),
  };
  const loose = [];
  for (const [name, check] of Object.entries(checks)) if (!await check()) loose.push(name);

  // Each list on its own: while buying is shut, a loose check must not go unnoticed.
  assert.deepEqual(loose, [], 'every purchase input check holds');
  assert.deepEqual(open, [], 'every funded way is shut');
});
