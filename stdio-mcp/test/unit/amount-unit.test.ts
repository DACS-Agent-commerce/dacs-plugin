/**
 * Only a boolean answer tells the network's amount unit. After any other answer no balance is shown, no amount is quoted
 * or put before a person, and no wallet is opened to sign. The next call asks the node again.
 */
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
import { Demos } from '@kynesyslabs/demosdk/websdk';
import { DemosChain } from '../../src/chain.js';
import { SecretGuard } from '../../src/secrets.js';
import { harness, ADDR_B, MNEMONIC } from '../helpers.js';

const UNKNOWN = /the network did not state its amount unit; nothing was signed or sent/;
const PAY = { to: ADDR_B, amount_dem: '1' };
const unit = (activated: unknown) => ({ forks: { osDenomination: { activated } } });

/**
 * The server on the real chain class and the SDK's own reads, with replaced answers of the node. The server's own wallet is
 * a double that always opens, so that only the fee quote can stop a prepared amount. `openWallet` is the real one.
 */
async function setup(t: TestContext) {
  const node = { info: (): unknown => unit(true), account: { balance: '5000000000', nonce: 3 } as unknown, asked: 0 };
  const reads: Record<string, () => unknown> = {
    getLastBlockNumber: () => 1000,
    getNetworkParameters: () => ({ networkFee: 1, rpcFee: 1, additionalFee: 0 }),
    getAddressInfo: () => node.account,
    getNetworkInfo: () => (node.asked++, node.info()),
  };
  t.mock.method(console, 'warn', () => {});
  t.mock.method(Demos.prototype, 'connect', async () => true);
  t.mock.method(Demos.prototype, 'nodeCall', async (name: string) => reads[name]!());
  t.mock.method(Demos.prototype, 'connectWallet', async function (this: any) {
    this.crypto = { getIdentity: async () => ({ privateKey: new Uint8Array(32).fill(5) }) };
    return true;
  });
  t.mock.method(Demos.prototype, 'getAddress', () => '0x' + '11'.repeat(32));
  const chain = new DemosChain('http://127.0.0.1:1', new SecretGuard());
  const h = await harness();
  t.after(() => rmSync(h.config.stateDir, { recursive: true, force: true }));
  h.chain.networkInfo = () => chain.networkInfo();
  h.chain.addressInfo = (address) => chain.addressInfo(address);
  return { ...h, node, openWallet: () => chain.openWallet(MNEMONIC) };
}
type Setup = Awaited<ReturnType<typeof setup>>;

/** The rest of the network is still shown, the unit is called unknown, and nothing with an amount goes on. */
async function assertRefused(h: Setup, what: string) {
  const info = await h.call('demos_network_info');
  assert.equal(info.isError, false, `${what}: ${info.text}`);
  assert.equal(info.json.last_block, 1000);
  assert.match(String(info.json.os_denomination_active), /^unknown: the network did not state its amount unit/, what);
  for (const [tool, args] of [
    ['demos_balance', { address: ADDR_B }],
    ['demos_tx_prepare', PAY],
    ['demos_identity_attest_prepare', { kind: 'domain', proof: 'example.com' }],
  ] as const) {
    const r = await h.call(tool, args);
    assert.equal(r.isError, true, `${tool}, ${what}: ${r.text}`);
    assert.match(r.text, UNKNOWN, `${tool}, ${what}`);
  }
  await assert.rejects(h.openWallet(), UNKNOWN, `openWallet, ${what}`);
  assert.equal(h.channel.messages.length, 0, `${what}: no person was asked to approve`);
}

test('an answer without the amount unit shows no balance and prepares and signs nothing', async (t) => {
  const h = await setup(t);
  for (const [what, info] of [
    ['a failed read', () => { throw new Error('connection lost'); }],
    ['no answer', () => null],
    ['no forks', () => ({})],
    ['no such fork', () => ({ forks: {} })],
    ['a fork without its state', () => ({ forks: { osDenomination: {} } })],
  ] as const) {
    h.node.info = info;
    await assertRefused(h, what);
  }
  h.node.account = null;
  assert.match((await h.call('demos_balance', { address: ADDR_B })).text, UNKNOWN, 'an address without an account');
});

test('an amount unit that is not a boolean counts as not stated', async (t) => {
  const h = await setup(t);
  // The SDK drops such an answer today. This server must not depend on that.
  let activated: unknown;
  t.mock.method(Demos.prototype, 'getNetworkInfo', async () => unit(activated));
  for (activated of ['true', 'false', 1, 0, null, {}]) await assertRefused(h, `activated: ${JSON.stringify(activated)}`);
});

test('a failed answer is not kept: the next call asks the node again, and a stated unit is kept', async (t) => {
  for (const [tool, args] of [['demos_balance', { address: ADDR_B }], ['demos_tx_prepare', PAY]] as const) {
    const h = await setup(t);
    h.node.info = () => null;
    assert.match((await h.call(tool, args)).text, UNKNOWN);
    assert.equal(h.node.asked, 1);
    h.node.info = () => unit(true);
    const second = await h.call(tool, args);
    assert.equal(second.isError, false, `${tool} right after the failed answer: ${second.text}`);
    assert.equal(h.node.asked, 2, 'the node was asked again');
    assert.equal((await h.call('demos_network_info')).json.os_denomination_active, true);
    h.node.info = () => null;
    assert.equal((await h.call('demos_balance', { address: ADDR_B })).json?.balance_dem, '5');
    assert.equal((await h.openWallet()).address, '0x' + '11'.repeat(32));
    assert.equal(h.node.asked, 2, 'a stated unit is kept');
  }
});
