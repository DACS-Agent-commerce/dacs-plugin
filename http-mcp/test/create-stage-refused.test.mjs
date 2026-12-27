// A creation that the wallet refused before its key was used: the page tells the server so only while the wallet's own saved history of
// this purchase is empty, once, and the outcome shown stays the wallet's. First over scripted routes, then over the real wallet session.
import test from 'node:test';
import assert from 'node:assert/strict';
import { canonicalize, sha256Hex } from '@kynesyslabs/dacs';
import { createEffectLane, createStage5 } from '../public/portal-intent/create-stage.mjs';
import { buildIntent, IntentMismatch } from '../public/portal-intent/intent.mjs';
import { createDescriptorStore } from '../public/portal/agreement-create-descriptor.mjs';
import { BOUNDED_DEADLINE_MS } from '../public/portal/embedded-wallet/bounded-http.mjs';
import { sameWireProfile } from '../public/portal/seller-session-delegation.mjs';
import { PURPOSES, renderChallengeMessage } from '../src/wallet/challenges.mjs';
import { createFakeIndexedDb } from './helpers/indexeddb-double.mjs';
import { now as NOW, purchase } from './helpers/tp1-create-content.mjs';
import { transactionWallet } from './helpers/tp1-transaction-wallet.mjs';
import { createFakeClock, within } from './helpers/wallet-fence-doubles.mjs';

const ORIGIN = 'https://portal.example', AGREEMENT = 'cd'.repeat(32), JOURNAL = 'J'.repeat(43), NONCE = 1;
const input = purchase(sameWireProfile), intent = await buildIntent(input), PURCHASE = input.view.id, LANE = createEffectLane(PURCHASE);
const EMPTY = { lane: LANE, identity: null, hash: null, records: [] };
const STARTED = { lane: LANE, identity: { operationId: PURCHASE, pinVersion: 'TEST', approvalRevision: 'TEST' }, hash: null, records: [{ seq: 1, kind: 'signing-started', passId: 'TEST' }] };
const CODES = ['upstream_unavailable', 'stale_plan', 'payload_mismatch', 'network_binding_required', 'network_binding_unavailable'];

/** One claimed purchase. `history` is the wallet's saved history, or a function that answers for it; `w.steps` lists what happened in order. */
function world({ code = 'stale_plan', answer = { success: false, data: { state: 'held' }, error: { code, message: 'TEST' } }, history = EMPTY, retire, clock, gate: gateWith } = {}) {
  const w = { steps: [], retired: [], results: [] };
  const requestText = canonicalize({ kind: 'devnet-agreement-storage-create', transaction: { content: { nonce: NONCE } } }), requestHash = sha256Hex(requestText);
  const delivery = { id: 'd'.repeat(22), state: 'issued', requestHash, feeCeilingOs: intent.fees.perWriteOs, retirement: null }, expiresAt = new Date(NOW + 60_000).toISOString();
  const answers = {
    challenge: () => ({ challengeId: `chl_${'c'.repeat(16)}`, expiresAt, delivery, message: renderChallengeMessage({
      origin: ORIGIN, purpose: PURPOSES.AGREEMENT_CREATE_CLAIM, address: intent.wallet, nonce: 'n'.repeat(22), issuedAt: new Date(NOW).toISOString(), expiresAt,
      binding: { operation: intent.purchase, 'terms-hash': intent.termsHash, 'agreement-hash': AGREEMENT, start: intent.record, delivery: delivery.id, 'request-hash': requestHash, 'delivery-expires': String(intent.expiresAt), account: intent.account } }) }),
    claim: () => ({ delivery: { id: delivery.id, state: 'claimed', requestHash, kind: 'agreement-create', feeCeilingOs: delivery.feeCeilingOs }, request: Buffer.from(requestText).toString('base64'),
      journalCapability: JOURNAL, relayAccess: { capability: 'R'.repeat(43), expiresAt: '2026-10-27T12:00:00.000Z' } }),
    result: body => { w.results.push(body); return { recorded: true, count: 1 }; },
    retire: (body, headers) => { w.retired.push({ body, headers }); return retire ? retire() : { retirement: { state: 'pending-retirement' } }; },
  };
  const boundedJson = async (url, { body, headers, accept }) => {
    const action = url.split('/').at(-1);
    w.steps.push(action);
    const json = await answers[action](JSON.parse(body), headers);
    assert.equal(accept(json, { status: 200 }), true, action);
    return { status: 200, json };
  };
  const session = { bindCreateJournal: () => ({ lane: 'lane', unbind() { w.steps.push('unbind'); } }), setRelayAccess() {},
    request: async () => { w.steps.push('wallet'); return typeof answer === 'function' ? answer() : answer; },
    readCreateHistory: async id => { w.steps.push('history'); assert.equal(id, PURCHASE); return typeof history === 'function' ? history() : structuredClone(history); } };
  const gate = { checkedClaimContext: () => Object.freeze({ intent, agreementHash: AGREEMENT }), signCreateClaim: async (_given, { submit }) => ({ submitted: await submit('signature') }),
    expectAgreementCreate() {}, coverCreate: s => ({ request: (args, options) => s.request(args, options) }), openReadbackOnly() { throw new Error('no dialog on the forward path'); }, ...gateWith };
  w.run = () => createStage5({ descriptors: createDescriptorStore({ indexedDB: createFakeIndexedDb() }), makeJournal: () => ({}), boundedJson, session, now: () => NOW, ...(clock && { clock }) })({
    id: PURCHASE, token: 'token', address: intent.wallet, gate, api: async () => { w.steps.push('view'); return null; }, origin: ORIGIN, start: { intent: { id: intent.record, expiresAt: input.start.intent.expiresAt } } });
  return w;
}

test('a refusal with an empty saved history is told to the server once, after the wallet answered', async () => {
  for (const code of CODES) {
    const w = world({ code }), result = await w.run();
    assert.deepEqual([result.outcome, result.code], ['refused', code]);
    assert.deepEqual(w.retired, [{ body: { token: 'token', hash: null, history: [] }, headers: { 'content-type': 'application/json', 'x-dacs-create-journal': JOURNAL } }], code);
    assert.deepEqual([w.steps, w.results], [['challenge', 'claim', 'wallet', 'unbind', 'history', 'retire', 'view'], []], code);
  }
  // The gate refuses before the wallet is asked.
  const w = world({ gate: { coverCreate() { throw new IntentMismatch('expiry', 'TEST'); } } }), result = await w.run();
  assert.deepEqual([result.outcome, w.retired.length, w.steps.includes('wallet')], ['refused', 1, false]);
});

test('a refusal is not told to the server unless the saved history was read as empty', async t => {
  const histories = {
    'signing started': STARTED, 'signing started, seen without a name': { ...STARTED, identity: null },
    'a saved identity without records': { ...EMPTY, identity: STARTED.identity },
    'another lane': { ...EMPTY, lane: createEffectLane('pur_other') }, 'a hash without records': { ...EMPTY, hash: 'ab'.repeat(32) },
    'records that are no list': { ...EMPTY, records: { length: 0 } }, 'an extra member': { ...EMPTY, more: 1 }, 'nothing': null,
    'a read that fails': () => { throw Object.assign(new Error('TEST'), { code: 'eb_persist_failed' }); },
  };
  for (const [name, history] of Object.entries(histories)) await t.test(name, async () => {
    for (const code of CODES) {
      const w = world({ code, history }), result = await w.run();
      assert.deepEqual([result.outcome, result.code, w.retired, w.results], ['refused', code, [], []], code);
    }
  });
});

test('a history read that stays pending returns the refusal at the deadline', async () => {
  const clock = createFakeClock();
  const w = world({ clock, history: () => { clock.advance(BOUNDED_DEADLINE_MS); return new Promise(() => {}); } });
  const result = await within(w.run(), 'the refusal is still pending after the history deadline');
  assert.deepEqual([result.outcome, result.code, w.retired, w.results, clock.pendingTimers()], ['refused', 'stale_plan', [], [], 0]);
  assert.deepEqual(w.steps, ['challenge', 'claim', 'wallet', 'unbind', 'history', 'view']);
});

test('an outcome that is unknown or names a signature is never told as an unused key', async () => {
  const pair = { hash: 'ab'.repeat(32), nonce: NONCE }, failed = (code, data) => ({ success: false, data, error: { code, message: 'TEST' } });
  for (const [answer, outcome, reported] of [
    [failed('outcome_unknown', { state: 'unknown' }), 'unknown', null], [failed('stale_plan', { state: 'unknown' }), 'unknown', null], [failed('internal_error', null), 'unknown', null],
    [failed('payload_mismatch', { ...pair, state: 'withheld' }), 'rejected', 'rejected'], [failed('payload_mismatch', { ...pair, state: 'held' }), 'rejected', 'rejected'],
    [() => { throw new Error('TEST'); }, 'unknown', null], [{ success: true, data: pair, error: null }, 'submitted', 'submitted'],
  ]) {
    const w = world({ answer }), result = await w.run();
    assert.deepEqual([result.outcome, w.retired, w.results.map(({ state }) => state), w.steps.includes('history')], [outcome, [], reported ? [reported] : [], false]);
  }
});

test('a lost report changes nothing that the page shows', async () => {
  const w = world({ code: 'upstream_unavailable', retire: () => { throw new Error('TEST the server is away'); } }), result = await w.run();
  assert.deepEqual([result.outcome, result.code, w.retired.length, w.steps.at(-1)], ['refused', 'upstream_unavailable', 1, 'view']);
});

// What the real wallet has saved at each refusal between the request and its key.
async function refusedWallet(t, change) {
  const w = await transactionWallet(t, 'create');
  w.session.setRelayAccess('a'.repeat(43));
  await change(w);
  const answer = await w.send();
  const { data: history } = await w.session.request({ method: 'readEffectHistory', params: [{ lane: w.lane }] });
  w.restore();
  assert.equal(answer.success, false);
  assert.deepEqual([w.inputs, w.posts], [[], []], 'the key was not used and nothing was sent');
  return { w, code: answer.error.code, state: answer.data.state, kinds: history.records.map(({ kind }) => kind) };
}
const refuseBinding = (at, body, status) => w => { w.phase = phase => (phase === at ? Response.json(body, { status }) : { binding: w.observe(), leaseId: 'c0ffee00'.repeat(4) }); };
const failRead = (name, after = 1) => w => {
  const read = w.demos.nodeCall.bind(w.demos);
  let count = 0;
  w.demos.nodeCall = async (message, ...rest) => { if (message === name && ++count >= after) throw new Error('TEST the node is away'); return read(message, ...rest); };
};

test('the wallet has saved nothing for the purchase when it refuses before it asks for the permission', async t => {
  const cases = {
    'the node is away at the first read': [failRead('getNetworkInfo'), 'upstream_unavailable'],
    'the node goes away during the approval': [failRead('getAddressNonce', 2), 'upstream_unavailable'],
    'the account number is another one': [w => { w.nonce = 4; }, 'stale_plan'],
    'the account number changes during the approval': [w => { w.onConsent = () => { w.nonce = 4; }; }, 'stale_plan'],
    'the fees change during the approval': [w => { w.onConsent = () => { w.fee = { networkFee: 4, rpcFee: 3 }; }; }, 'payload_mismatch'],
    'the relay refuses the binding': [refuseBinding('bind', { error: 'network_binding_unavailable' }, 409), 'network_binding_unavailable'],
    'the relay names no reason for the binding': [refuseBinding('bind', {}, 503), 'network_binding_required'],
  };
  for (const [name, [change, code]] of Object.entries(cases)) await t.test(name, async t2 => {
    const refused = await refusedWallet(t2, change);
    assert.deepEqual([refused.code, refused.state, refused.kinds], [code, 'held', []]);
  });
});

test('the wallet has saved that signing started when it refuses at the permission or after it', async t => {
  const cases = {
    'the relay refuses the permission': refuseBinding('signature', { error: 'network_binding_unavailable' }, 409),
    'the answer of the permission is lost': w => { w.phase = phase => { if (phase === 'signature') throw new Error('TEST the answer is lost'); return { binding: w.observe() }; }; },
    'the permission names another binding': w => { w.phase = phase => ({ binding: { ...w.observe(), ...(phase === 'signature' && { connectionId: 'TEST-changed' }) }, leaseId: 'c0ffee00'.repeat(4) }); },
  };
  for (const [name, change] of Object.entries(cases)) await t.test(name, async t2 => {
    const { kinds } = await refusedWallet(t2, change);
    assert.deepEqual(kinds, ['signing-started']);
  });
});

test('the last order check reports a refusal only before the session request and reads saved history before retirement', async () => {
  const fail = () => { throw Object.assign(new Error('TEST'), { code: 'writes_suspended', notAsked: true }); };
  for (const history of [EMPTY, null, { ...EMPTY, records: [{ kind: 'signed' }] }]) {
    const w = world({ history, gate: { coverCreate: () => ({ request: fail }) } });
    const result = await w.run();
    assert.deepEqual([result.outcome, result.code, w.steps.includes('wallet'), w.retired.length],
      ['refused', 'writes_suspended', false, Number(history === EMPTY)]);
    assert.ok(w.steps.includes('history'));
  }
  const asked = world({ answer: fail });
  assert.equal((await asked.run()).outcome, 'unknown');
  assert.deepEqual([asked.steps.includes('wallet'), asked.retired, asked.results], [true, [], []]);
});
