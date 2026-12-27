/**
 * The daily limits right before a transaction of this server leaves: the real wallet and the real submit handler over a
 * double of the SDK that counts what it is asked to confirm and to broadcast. No network and no key of a person.
 */
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, realpathSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { denomination } from '@kynesyslabs/demosdk';
import { Demos } from '@kynesyslabs/demosdk/websdk';
import { DemosChain } from '../../src/chain.js';
import { agreementSigningPayload, attachSignature, buildOffer } from '../../src/dacs/agreement.js';
import { SecretGuard } from '../../src/secrets.js';
import { SpendLedger, reservationKey } from '../../src/spend.js';
import { harness, keypair, readLedgerFile, ADDR_B, MNEMONIC, MockWallet, type Harness } from '../helpers.js';
import { httpReply, mockExecutionRpc, rpcBody, RPC_URL } from '../execution-rpc.js';

const DEM = 1_000_000_000n, NOW = '2026-10-05T12:00:00Z', DAY = '2026-10-05', FROM = '0x' + '11'.repeat(32);
const SELLER = new MockWallet(keypair(31));
const HASH = 'a'.repeat(64), VET = { anchor: { kind: 'storage-program', locator: 'stor-' + 'a'.repeat(40) }, contentHash: HASH };
async function offerFor(buyerAddress: string) {
  const doc = buildOffer({
    listingRef: { listingId: 'weather-api', version: 1, contentHash: HASH },
    self: { role: 'seller', bundleHash: HASH, vetRecordRef: VET },
    counterparty: { role: 'buyer', primaryClaim: `key:${buyerAddress.slice(2)}`, bundleHash: HASH, vetRecordRef: VET },
    price: { amount: '1', currency: 'DEM' },
    deliverable: { deliverableType: 'storage-program', hash: HASH },
    deadline: Date.parse('2027-01-01T00:00:00Z'),
  }, SELLER.address, Date.parse(NOW));
  return attachSignature(doc, `key:${SELLER.address.slice(2)}`, await SELLER.signUtf8(agreementSigningPayload(doc)));
}
/** The quoted fee is 2 DEM, so the payment and paid accept hold 3 DEM and the attestation 2 DEM. */
const WRITES = {
  payment: { tool: 'demos_tx_prepare', args: { to: ADDR_B, amount_dem: '1' }, spend: 3n * DEM },
  attestation: { tool: 'demos_identity_attest_prepare', args: { kind: 'domain', proof: 'example.org' }, spend: 2n * DEM },
  accept: { tool: 'demos_dacs_accept_prepare', args: { offer: await offerFor(FROM), pay: true }, spend: 3n * DEM },
};

/** What the SDK double was asked to do. `onSign` runs after signing and `onConfirm` after the node's answer. */
interface Sdk { confirm: number; broadcast: number; signMessage: number; onSign?: () => void; onConfirm?: () => void }

/** The real wallet over an SDK whose signing, confirm and broadcast calls are counted here. */
async function realWallet(t: TestContext) {
  const sdk: Sdk = { confirm: 0, broadcast: 0, signMessage: 0 };
  const signed = (type: 'native' | 'identity', to: string, amount: string) => {
    const content = { type, from: FROM, to, amount, nonce: '4', data: [type, {}], transaction_fee: { network_fee: '1000000000', rpc_fee: '1000000000', additional_fee: '0' }, gcr_edits: [] };
    const hash = createHash('sha256').update(denomination.serializeTransactionContent(content as any, true), 'utf8').digest('hex');
    sdk.onSign?.();
    return { hash, content, signature: { data: 'signed' } };
  };
  t.mock.method(Demos.prototype, 'connect', async () => true);
  t.mock.method(Demos.prototype, 'connectWallet', async function (this: any) {
    this.crypto = { getIdentity: async () => ({ privateKey: new Uint8Array(32).fill(5) }) };
    // The attestation call of this instance: it signs an identity transaction and sends it to confirm, as the SDK does.
    this.run.attest.domain = async () => {
      const tx = signed('identity', FROM, '0');
      return { hash: tx.hash, validityData: await this.confirm(tx) };
    };
    return true;
  });
  t.mock.method(Demos.prototype, 'getAddress', () => FROM);
  t.mock.method(Demos.prototype, 'getNetworkInfo', async () => ({ forks: { osDenomination: { activated: true } } }));
  t.mock.method(Demos.prototype, 'pay', async (to: string, amount: bigint) => signed('native', to, String(amount)));
  let stored: unknown = null;
  t.mock.method(Demos.prototype, 'confirm', async (tx: any) => {
    sdk.confirm++;
    stored = { hash: tx.hash, blockNumber: 7, status: 'failed', content: tx.content };
    sdk.onConfirm?.();
    return { result: 200, response: { data: { valid: true, transaction: tx } } };
  });
  t.mock.method(Demos.prototype, 'broadcast', async () => { sdk.broadcast++; return { result: 200 }; });
  t.mock.method(Demos.prototype, 'signMessage', async () => { sdk.signMessage++; return { data: 'ab'.repeat(64) }; });
  // A failed transaction ends the wait only with its block and its stored copy, so the node names both.
  t.mock.method(Demos.prototype, 'nodeCall', async () => ({ state: 'failed', blockNumber: 7 }));
  mockExecutionRpc(t, async () => httpReply(rpcBody(stored)));
  return { sdk, wallet: await new DemosChain(RPC_URL, new SecretGuard()).openWallet(MNEMONIC) };
}

const limitFile = (h: Harness) => join(h.config.stateDir, 'limits.json');
const limit = (dailyCapOs: bigint, fields = {}) => JSON.stringify({ version: 1, dailyCapOs: String(dailyCapOs), setAt: '2026-10-05T12:00:00.000Z', ...fields });
/** Books `amountOs` for one purchase in the ledger of a purchase wallet that shares this server's state folder. */
function registerBuyer(h: Harness, amountOs = DEM) {
  const stateDir = realpathSync(h.config.stateDir), budget = join(stateDir, 'keys', 'wallet.purchase-budget');
  mkdirSync(budget, { recursive: true });
  new SpendLedger(budget, 100n * DEM, () => new Date(NOW), stateDir).reserveKeyed(reservationKey('purchase', 'payment'), { priceOs: amountOs, networkFeeOs: 0n, storageFeeOs: 0n }, 'purchase');
}
/** A server on the real wallet with a purchase wallet beside it. Together they may spend 20 DEM and send 40 times today. */
async function server(t: TestContext, { buyer = true } = {}) {
  const { sdk, wallet } = await realWallet(t);
  const h = await harness({}, { openWallet: async () => wallet });
  h.ledger.setUserLimit(20n * DEM);
  if (buyer) registerBuyer(h);
  const prepare = async (write: keyof typeof WRITES) => {
    const prepared = await h.call(WRITES[write].tool, WRITES[write].args);
    assert.equal(prepared.isError, false, prepared.text);
    return { prepared_id: prepared.json.prepared_id, confirmation_code: h.channel.last().code };
  };
  return { h, sdk, prepare, submit: async (write: keyof typeof WRITES) => h.call('demos_tx_submit', await prepare(write)) };
}
/** Runs `change` once, right after the submit has reserved its amount. */
function afterReserve(h: Harness, change: () => void) {
  const reserve = h.ledger.reserve.bind(h.ledger);
  h.ledger.reserve = (...args) => { const id = reserve(...args); change(); return id; };
}
const held = (h: Harness) => { const { days, reservations = [] } = readLedgerFile(h.config.stateDir); return { total: BigInt(days[DAY] ?? '0'), open: reservations.length }; };

/** Each way a limit can stop covering the day once `spend` is reserved beside the purchase of 1 DEM. */
const LOWERED: Record<string, (h: Harness, spend: bigint) => void> = {
  'a lower amount': (h, spend) => writeFileSync(limitFile(h), limit(spend + DEM - 1n)),
  'a lower count': (h) => writeFileSync(limitFile(h), limit(20n * DEM, { dailyPurchases: 1 })),
  'no file': (h) => unlinkSync(limitFile(h)),
  'a damaged file': (h) => writeFileSync(limitFile(h), '{'),
};
const STOPPED = /nothing was sent; its reserved amount stays charged: the daily limit check before sending stopped this write/;

test("a limit lowered after the reservation stops the older wallet's send and keeps the reservation", async (t) => {
  for (const write of Object.keys(WRITES) as (keyof typeof WRITES)[]) for (const [name, lower] of Object.entries(LOWERED)) {
    const { spend } = WRITES[write];
    for (const moment of ['before the wallet is asked', 'after signing', 'after confirm'] as const) {
      await t.test(`${write}: ${name} ${moment}`, async (t) => {
        const { h, sdk, submit } = await server(t);
        const change = () => lower(h, spend);
        if (moment === 'before the wallet is asked') afterReserve(h, change);
        else if (moment === 'after signing') sdk.onSign = change;
        else sdk.onConfirm = change;
        const answer = await submit(write);
        if (moment === 'after confirm') {
          // The signed bytes have reached the node, so the outcome is unknown and is reported as that.
          assert.equal(answer.isError, false, answer.text);
          assert.equal(answer.json.status, 'unknown');
          assert.equal(answer.json.agreement, undefined);
          assert.equal(answer.json.receipt.dacs, undefined);
          assert.match(answer.json.receipt.chain.tx_hash, /^[0-9a-f]{64}$/);
          assert.deepEqual(sdk.confirm, 1);
        } else {
          assert.equal(answer.isError, true, answer.text);
          assert.match(answer.text, STOPPED);
          assert.equal(sdk.signMessage, 0);
          assert.equal(sdk.confirm, 0);
        }
        assert.equal(sdk.broadcast, 0);
        assert.deepEqual(held(h), { total: spend, open: 1 });
      });
    }
  }

  await t.test('a limit that covers the day again before the check sends once and settles', async (t) => {
    const { h, sdk, submit } = await server(t);
    afterReserve(h, () => writeFileSync(limitFile(h), '{'));
    sdk.onSign = () => writeFileSync(limitFile(h), limit(4n * DEM));
    const answer = await submit('payment');
    assert.equal(answer.isError, false, answer.text);
    assert.deepEqual([sdk.confirm, sdk.broadcast], [1, 1]);
    assert.deepEqual(held(h), { total: 3n * DEM, open: 0 });
  });

  await t.test('another failure before the send still frees the reservation', async (t) => {
    const { h, sdk, submit } = await server(t);
    sdk.onSign = () => { throw new Error('signing failed'); };
    const answer = await submit('payment');
    assert.equal(answer.isError, true);
    assert.doesNotMatch(answer.text, /stays charged/);
    assert.deepEqual([sdk.confirm, sdk.broadcast, held(h)], [0, 0, { total: 0n, open: 0 }]);
  });

  await t.test('a reservation that is no longer open sends nothing', async (t) => {
    const { h, sdk, submit } = await server(t);
    assert.throws(() => h.ledger.stillWithinLimits('unknown'), { code: 'purchase_reservation_missing' });
    const open = h.ledger.reserve({ priceOs: 1n, networkFeeOs: 0n, storageFeeOs: 0n }, 'transfer');
    h.ledger.stillWithinLimits(open);
    h.ledger.release(open);
    assert.throws(() => h.ledger.stillWithinLimits(open), { code: 'purchase_reservation_missing' });
    afterReserve(h, () => h.ledger.release(readLedgerFile(h.config.stateDir).reservations!.at(-1)!.id));
    const answer = await submit('payment');
    assert.equal(answer.isError, true, answer.text);
    assert.deepEqual([sdk.confirm, sdk.broadcast], [0, 0]);
  });

  await t.test('without a purchase wallet only the amount cap stops a send', async (t) => {
    const { h, sdk, submit } = await server(t, { buyer: false });
    for (let n = 0; n < 45; n++) h.ledger.release(h.ledger.reserve({ priceOs: 1n, networkFeeOs: 0n, storageFeeOs: 0n }, 'transfer'));
    unlinkSync(limitFile(h));
    assert.equal((await submit('payment')).isError, false);
    assert.deepEqual([sdk.confirm, sdk.broadcast], [1, 1]);
    afterReserve(h, () => h.ledger.setUserLimit(6n * DEM - 1n));
    const answer = await submit('payment');
    assert.match(answer.text, STOPPED);
    assert.deepEqual([sdk.confirm, sdk.broadcast], [1, 1]);
    assert.deepEqual(held(h), { total: 6n * DEM, open: 1 });
  });

  await t.test('a write that spends nothing holds no reservation and is not checked', async () => {
    const seller = await harness({}, { wallet: new MockWallet(keypair(31)) }), wallet = new MockWallet(keypair(32));
    const hash = 'a'.repeat(64), vet = { anchor: { kind: 'storage-program', locator: 'stor-' + 'a'.repeat(40) }, contentHash: hash };
    const offer = await seller.call('demos_dacs_create_offer_prepare', {
      role: 'seller', listing_ref: { listingId: 'weather-api', version: 1, contentHash: hash }, self_bundle_hash: hash, self_vet_record_ref: vet,
      counterparty: { primary_claim: 'key:' + wallet.address.slice(2), bundle_hash: hash, vet_record_ref: vet },
      price: { amount: '1.25', currency: 'DEM' }, deliverable: { deliverableType: 'storage-program', hash }, deadline_unix_ms: Date.parse('2027-01-01T00:00:00Z'),
    });
    const signed = await seller.call('demos_tx_submit', { prepared_id: offer.json.prepared_id, confirmation_code: seller.channel.last().code });
    const h = await harness({}, { wallet });
    h.ledger.setUserLimit(20n * DEM);
    registerBuyer(h);
    const accept = await h.call('demos_dacs_accept_prepare', { offer: signed.json.signed_offer, pay: false });
    writeFileSync(limitFile(h), '{');
    const answer = await h.call('demos_tx_submit', { prepared_id: accept.json.prepared_id, confirmation_code: h.channel.last().code });
    assert.equal(answer.isError, false, answer.text);
    assert.equal(answer.json.status, 'signed');
    assert.equal(answer.json.agreement.signatures.length, 2);
    assert.deepEqual([wallet.broadcasts.length, wallet.signs], [0, 1]);

    // On a node without fees an attestation is sent without a reservation too.
    h.chain.networkInfo = async () => ({ rpcUrl: h.chain.rpcUrl, lastBlock: 1000, nodeVersion: 'mock@0', osDenominationActive: true, params: { networkFee: 0 } });
    writeFileSync(limitFile(h), limit(20n * DEM));
    wallet.feeOs = 0n;
    const attest = await h.call(WRITES.attestation.tool, WRITES.attestation.args);
    writeFileSync(limitFile(h), '{');
    const sent = await h.call('demos_tx_submit', { prepared_id: attest.json.prepared_id, confirmation_code: h.channel.last().code });
    assert.equal(sent.json.status, 'included', sent.text);
    assert.equal(wallet.broadcasts.length, 1);
  });

  await t.test('the approval shows what is left of this wallet alone, and the day limits refuse before it is asked for', async (t) => {
    const { h, prepare } = await server(t);
    await prepare('payment');
    const rows = h.channel.last().lines.filter((line: string) => line.includes('daily cap'));
    assert.deepEqual(rows, ["left of this wallet's own daily cap: 7 DEM"]);
    writeFileSync(limitFile(h), limit(3n * DEM));
    const refused = await h.call(WRITES.payment.tool, WRITES.payment.args);
    assert.equal(refused.isError, true);
    assert.match(refused.text, /only 2 DEM of today's 3 DEM cap remains/);
    assert.equal(h.channel.messages.length, 1);
  });
});
