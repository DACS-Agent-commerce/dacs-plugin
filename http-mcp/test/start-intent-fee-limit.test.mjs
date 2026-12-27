// The gate of one approved testnet Start (DACS_INTENT_APPROVAL=on) and the fee limit of its Agreement CREATE: the wallet is
// called only with a limit that the Start allows, and gets exactly the limit that was checked.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createIntentGate } from '../public/portal-intent/gate.mjs';
import { TP1_KIND, readFeeLimit } from '../public/portal-intent/intent.mjs';
import { READABLE_FEE_LIMITS, UNREADABLE_FEE_LIMITS } from './helpers/fee-limits.mjs';

const WALLET = '0x' + '1'.repeat(64), HASH = 'c'.repeat(64), APPROVED_OS = '18000000000';

// A Start that covers only the Agreement CREATE, as wallet-start-claim.browser.test.mjs opens it.
const startOf = (profile) => ({ purchase: 'purchase', wallet: WALLET, account: 'account', job: 'job', termsHash: HASH, steps: ['agreementCreate'], writes: [{ step: 'agreementCreate', nonce: 1 }],
  profile, fees: { perWriteOs: APPROVED_OS, totalOs: APPROVED_OS }, listing: { listingId: 'listing', version: 1, contentHash: HASH }, anchor: { locator: 'dacs1:listing' },
  seller: { address: WALLET, did: 'did:demos:agent:seller' }, price: { amount: '2.5', asset: 'DEM', amountOs: '2500000000' }, identity: { bundleHash: HASH, presentedAt: 0 },
  agreement: { deliverable: { deliverableType: 'text', hash: HASH }, deadlineAfterMs: 60_000, generatedAt: 0, deadline: 60_000, sellerBundleHash: HASH },
  network: { name: 'TEST', rail: 'demos-native:DEM' }, expiresAt: 600_000 });

async function openGate(profile) {
  const gate = createIntentGate({ approve: async () => true, checkSignature: async step => step === 'agreementCreate', now: () => 0 });
  gate.attach({ isLocked: () => false, getPublicAccount: () => ({ address: WALLET }) });
  await gate.open(startOf(profile));
  const calls = [];
  return { calls, covered: gate.coverCreate({ request: async (...args) => { calls.push(args); return 'answered'; } }) };
}

test('the gate passes the limit to the wallet and refuses a limit that is missing, unreadable or above the approved Start without calling the wallet', async () => {
  const { calls, covered } = await openGate(TP1_KIND), request = { method: 'sendTransaction' };
  const aboveOs = String(BigInt(APPROVED_OS) + 1n);
  for (const options of [undefined, null, {}, ...[...UNREADABLE_FEE_LIMITS, aboveOs].map((feeCeilingOs) => ({ feeCeilingOs }))]) {
    await assert.rejects(covered.request(request, options), (e) => e.code === 'intent_mismatch' && e.field === 'fee', JSON.stringify(options));
  }
  assert.deepEqual(calls, [], 'the wallet was not called');
  // Nothing was used up: the same covered provider still takes the Start's own limit, once.
  const options = { feeCeilingOs: APPROVED_OS };
  assert.equal(await covered.request(request, options), 'answered');
  assert.equal(calls.length, 1);
  const { effect, ...forwarded } = calls[0][0];
  assert.deepEqual(forwarded, request);
  assert.deepEqual(effect, { operationId: 'purchase', purpose: 'agreementCreate', approvalRefresh: effect.approvalRefresh });
  assert.equal(await effect.approvalRefresh(), true);
  assert.deepEqual(calls[0][1], { feeCeilingOs: APPROVED_OS });
  await assert.rejects(covered.request(request, options), (e) => e.field === 'step');
  assert.deepEqual(READABLE_FEE_LIMITS.map(readFeeLimit), READABLE_FEE_LIMITS.map(BigInt));
  // A Start for another profile has no limit to keep.
  const older = await openGate('devnet');
  assert.equal(await older.covered.request(request), 'answered');
});

test('the wallet gets the limit that was checked, also when the caller\'s object answers or holds another one later', async () => {
  const savedOs = '4000000000', request = { method: 'sendTransaction' };
  let reads = 0;
  const answersOnce = { get feeCeilingOs() { reads += 1; return reads === 1 ? savedOs : APPROVED_OS; } };
  const first = await openGate(TP1_KIND);
  await first.covered.request(request, answersOnce);
  assert.deepEqual([first.calls[0][1].feeCeilingOs, reads], [savedOs, 1]);
  // The wallet reads its options late, when its own lock is free.
  const second = await openGate(TP1_KIND), changed = { feeCeilingOs: savedOs };
  await second.covered.request(request, changed);
  changed.feeCeilingOs = APPROVED_OS;
  assert.equal(second.calls[0][1].feeCeilingOs, savedOs);
  assert.throws(() => { second.calls[0][1].feeCeilingOs = APPROVED_OS; }, TypeError);
});
