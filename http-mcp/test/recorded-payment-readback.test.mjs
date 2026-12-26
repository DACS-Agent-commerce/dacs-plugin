// An included payment as a node answered for it, recorded: its status, its transaction, its block and the network's info. The node
// returns the signed reference block in `attrs`, beside the content. The purchase has the recorded payer, payee, amount and nonce,
// and the wallet journal holds the payment as its sender signed it.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import './helpers/lift-purchase-hold.mjs';

const { sha256Hex } = await import('../src/util/ids.mjs');
const { createEphemeralWallet } = await import('./fixtures/wallet.mjs');
const { paidPurchase } = await import('./helpers/paid-readback-world.mjs');

const recorded = JSON.parse(readFileSync(new URL('./fixtures/recorded-native-payment.json', import.meta.url), 'utf8'));
const OTHER = createEphemeralWallet().address;

/** The recorded payment as its sender signed it: the listed content without the hash the node put into each edit. */
function signedCopy() {
  const { hash, signature } = recorded.reads.getTxByHash, content = JSON.parse(recorded.listRowContent);
  for (const edit of content.gcr_edits) edit.txhash = '';
  assert.equal(sha256Hex(JSON.stringify(content)), hash, 'the signed content hashes to the payment hash');
  return { hash, content, signature: { ...signature } };
}
function recordedAnswers() {
  const { getTransactionStatus: status, getTxByHash: tx, getBlockByNumber: block, getNetworkInfo: networkInfo } = structuredClone(recorded.reads);
  return { status, tx, block, networkInfo };
}
async function recordedPurchase(t) {
  const signed = signedCopy(), { to, amount } = signed.content;
  const p = await paidPurchase(t, { signed, terms: (terms) => ({ ...terms, seller: { ...terms.seller, payee: to }, price: { ...terms.price, amount: '1', amountOs: amount } }) });
  const { from, target, amountOs, expectedNonce } = p.services().coordinates.get(p.operationId);
  assert.deepEqual([from, target, amountOs, expectedNonce], [signed.content.from, to, amount, signed.content.nonce]);
  Object.assign(p.node, recordedAnswers());
  return p;
}
const settled = (p) => ({ status: 'settled_verified', hash: p.signed.hash, verified: true, blocked: false });
const kept = async (p) => { const { status, hash, verified, blocked } = await p.state(); return { status, hash, verified, blocked }; };

// Each row changes one value of the recorded answer.
const CHANGED = [
  ['payer', ({ tx }) => { tx.content.from = tx.content.from_ed25519_address = OTHER; }],
  ['payee', ({ tx }) => { tx.content.to = tx.content.data[1].args[0] = OTHER; }],
  ['amount', ({ tx }) => { tx.content.amount += 1; tx.content.data[1].args[1] = String(tx.content.amount); }],
  ['hash', ({ tx }) => { tx.hash = 'e'.repeat(64); }],
  ['block', ({ tx }) => { tx.blockNumber += 1; }],
  ['reference block', ({ tx }) => { tx.attrs.reference_block += 1; }],
];
test('the recorded payment settles through the session reader, once, and stays unverified while one value of the answer differs', async (t) => {
  const p = await recordedPurchase(t);
  for (const [name, change] of CHANGED) {
    await t.test(`another ${name}`, async () => {
      Object.assign(p.node, recordedAnswers());
      change(p.node);
      assert.notEqual((await p.verify()).verification.outcome, 'verified');
      assert.deepEqual(await kept(p), { ...settled(p), status: 'broadcast_reported', verified: false, blocked: true });
    });
  }
  Object.assign(p.node, recordedAnswers());
  for (let again = 0; again < 2; again += 1) {
    assert.equal((await p.verify()).verification.outcome, 'verified');
    assert.deepEqual(await kept(p), settled(p));
  }
  assert.deepEqual(p.node.sent, [], 'no confirm and no broadcast');
});

test('the recorded payment settles after a restart, and stays held while its reference block differs', async (t) => {
  const p = await recordedPurchase(t);
  p.node.tx.attrs.reference_block += 1;
  assert.notEqual(await p.restart(), 'verified');
  assert.deepEqual(await kept(p), { ...settled(p), status: 'broadcast_reported', verified: false, blocked: true });
  Object.assign(p.node, recordedAnswers());
  assert.equal(await p.restart(), 'verified');
  assert.deepEqual(await kept(p), settled(p));
  assert.deepEqual(p.node.sent, []);
});
