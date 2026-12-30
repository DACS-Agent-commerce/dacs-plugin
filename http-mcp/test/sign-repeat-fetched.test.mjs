// A purchase whose Agreement CREATE a wallet has fetched is only read back until the CREATE's outcome is known, whichever way the
// server is asked about it again. The purchase client is the installed one behind the mounted routes.
import './helpers/lift-purchase-hold.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { canonicalize } from '@kynesyslabs/dacs';
import { recordCreateSigning } from './fixtures/purchase-record.mjs';

const { readsClaimedCreate } = await import('./helpers/switch-on-world.mjs');
const { installedStart } = await import('./helpers/installed-start-world.mjs');
const { ACTIONS, STATES, challenged, facts, fetched, nextPurchase, runCell, stored, undecided } = await import('./helpers/sign-repeat-matrix.mjs');
const { BARE_HASH_FORM, signingNode } = await import('./helpers/create-evidence-world.mjs');
const { spentProof } = await import('./helpers/spent-proof.mjs');
const { createAgreementCreateDelivery } = await import('../src/portal/agreement-create-delivery.mjs');
const { walletLane } = await import('../src/portal/agreement-create-lane.mjs');
const { START_INTENT_TTL_MS } = await import('../src/portal/start-intent.mjs');
const { createSignedLaneReader } = await import('../src/wallet/signed-relay-admission.mjs');

const UNKNOWN = 'agreement-anchor: outcome_unknown', UNSEEN = 'agreement-anchor: indeterminate';
const oneAgreement = w => assert.deepEqual([w.agreementPrompts, w.agreements.length], [1, 1]);
const asked = w => w.submits.length + w.rechecks.length, turn = () => new Promise(resolve => setImmediate(resolve));
const requestOf = claim => JSON.parse(Buffer.from(claim.request, 'base64'));
const laneOf = (w, { network, transaction }) => walletLane({ network, chainIdentity: transaction.content.chainIdentity, address: w.buyer.address });
const laneKey = (w, claim) => `sr2/wallet/${laneOf(w, requestOf(claim))}`;
/** Asserts that the purchase still waits for the outcome of its one fetched request, with everything as in `before`. */
async function assertReadOnly(w, before, view, what) {
  assert.deepEqual([view.http, view.status, view.delivery?.state], [200, 'agreement_pending', 'claimed'], what);
  assert.deepEqual(await facts(w), { ...before, attempt: UNKNOWN }, what);
}

for (const action of Object.keys(ACTIONS).filter(name => name !== 'resuming re-check')) test(`a request that no wallet fetched, held by an older Start: ${action}`, async t => {
  const { w, before, answer, after, calls } = await runCell(t, 'a challenge of an older Start', action);
  assert.deepEqual([answer.http, after, calls.client, calls.node, calls.seller], [200, before, 0, [], 0], 'only the saved purchase was read');
  const claim = await w.fetchRequest();
  assert.deepEqual([claim.http, claim.delivery.state, w.purchase.status()], [200, 'claimed', 'agreement_pending'], 'the newer Start goes on to the claim');
  oneAgreement(w);
});

test('a request whose Start ran out before any wallet fetched it waits for the next Start', async t => {
  const w = await installedStart(t), calls = asked(w) + 1;
  await w.clickStart();
  assert.equal((await w.post('agreement-create/challenge', { start: w.record().id })).http, 200);
  w.clock.at += START_INTENT_TTL_MS;
  const before = await facts(w);
  assert.deepEqual([(await w.recheck()).status, await facts(w)], ['agreement_pending', before]);
  assert.equal((await w.fetchRequest()).delivery?.state ?? 'refused', 'refused', 'the older Start gives the request to no wallet');
  await w.clickStart();
  assert.deepEqual([asked(w), await facts(w), (await w.fetchRequest()).delivery.state], [calls, before, 'claimed']);
  oneAgreement(w);
});

test('a request that no wallet fetched, of a purchase with a saved suspension, is the client\'s to answer', async t => {
  const action = 'resuming re-check', { w, before, answer, after, calls } = await runCell(t, 'a challenge of an older Start', action);
  const pending = readsClaimedCreate(w.opened.protocol), status = pending ? 'agreement_pending' : 'agreement_rejected';
  assert.deepEqual([after, w.saved()[0].state], [{ ...before, status, attempt: 'agreement-anchor: authorization-required' }, 'issued'], 'nothing was signed, sent or paid');
  assert.deepEqual([calls.client, calls.node], [1, []]);
  const next = pending
    ? "The one request for this Agreement CREATE was made and is never made again: the CREATE is only read back, from your wallet's record and the source-pinned chain. If the seller refuses the Agreement, cancel this purchase and then re-check it: that frees your wallet once the CREATE is found on the chain and verified or its failure is proven. A CREATE that failed in a block counts as proven only while the node reports the rule that it never applies a hash of a confirmed block again; until then the wallet stays held. A later account number alone proves nothing. If your wallet never signed the CREATE, call retireUnsentAgreementPlan after the purchase ends. Nothing is paid at this step."
    : 'The DACS Agreement was refused or could not be bound to these terms. Nothing was paid.';
  if (action.endsWith('re-check')) assert.deepEqual([answer.http, answer.status, answer.evidence.protocol.next], [200, status, next]);
  else assert.deepEqual([answer.error, answer.message], ['intent_refused', 'This purchase has ended. Open the saved purchase to see where it stands.']);
  const fetch = await w.fetchRequest();
  assert.equal(fetch.delivery?.state ?? 'refused', 'refused', 'no wallet gets the request');
  if (pending) {
    assert.equal(fetch.error, 'claim_conflict');
    assert.equal(await nextPurchase(w), 'create');
    const ended = await w.post('decline', { page: 'agreement' });
    assert.deepEqual([ended.status, ended.walletRelease, w.sent()], ['cancelled', { state: 'free', purchaseId: w.purchase.id }, [0, 0]]);
    assert.equal(w.purchase.history('cancelled').length, 1);
  }
  oneAgreement(w);
});

for (const state of ['fetched, nothing reported', 'the signed record is stored', 'broadcast, not visible', 'broadcast and visible']) {
  for (const action of Object.keys(ACTIONS)) test(`${state}: ${action}`, async t => {
    const { w, before, answer, after, calls, suspension, suspensionAfter } = await runCell(t, state, action);
    const recheck = action.endsWith('re-check'), asks = recheck && state !== 'fetched, nothing reported', settled = recheck && state === 'broadcast and visible';
    assert.deepEqual([answer.http, answer.error ?? answer.status], action === 'sign step' ? [409, 'intent_refused'] : [200, settled ? 'awaiting_approval' : 'agreement_pending']);
    if (!suspension) assert.equal(before.attempt, UNKNOWN);
    assert.deepEqual(after, { ...before, ...(settled ? { status: 'awaiting_approval', plan: 'verified', attempt: null } : asks ? { plan: 'authorization-issued', attempt: UNSEEN } : {}) });
    assert.equal(calls.client, asks ? 1 : 0);
    if (!asks) assert.deepEqual([calls.node, calls.seller, suspensionAfter], [[], 0, suspension], 'only the saved purchase was read');
    assert.equal(await nextPurchase(w), settled ? 'nothing' : STATES[state].next);
    oneAgreement(w);
  });
}

for (const [name, prepare] of [
  ['two claims', undecided],
  ['a browser stage without a signature lease', async w => {
    const claim = await fetched(w), record = await w.signRequest(claim.request);
    assert.equal((await w.storeRecord(claim.journalCapability, record)).stored, true);
  }],
]) test(`${name} holds Start and both sign routes before the queue`, async t => {
  const w = await installedStart(t);
  await prepare(w);
  const before = await facts(w), calls = asked(w);
  let queued = 0;
  const { askClient } = w.delivery;
  w.delivery.askClient = args => { queued++; return askClient(args); };
  for (const [route, body, code] of [
    ['intent/sign', { intent: w.record().id }, 'intent_refused'],
    ['agreement/sign', {}, 'invalid_state'],
    ['intent/start', { address: w.buyer.address, buyerClick: true }, 'intent_refused'],
  ]) {
    const answer = await w.post(route, body);
    assert.deepEqual([answer.http, answer.error], [409, code], route);
    assert.match(answer.message, route === 'intent/sign' && before.saved[0].state === 'claimed'
      ? /the purchase ended or moved on/ : /Check the saved purchase\. Do not sign again/);
  }
  assert.deepEqual([queued, asked(w), await facts(w)], [0, calls, before]);
  oneAgreement(w);
});

test('no wallet gets the request while a re-check is with the purchase client', async t => {
  const w = await installedStart(t);
  let fetch;
  await undecided(w);
  w.beforeSellerAnswer = async () => { fetch = await w.fetchRequest(); };
  await w.recheck();
  assert.deepEqual([fetch?.http, fetch?.error], [409, 'claim_conflict']);
  const pending = readsClaimedCreate(w.opened.protocol);
  assert.deepEqual([w.purchase.status(), w.saved()[0].state], [pending ? 'agreement_pending' : 'agreement_rejected', 'issued']);
  if (pending) {
    assert.equal((await w.fetchRequest()).error, 'claim_conflict');
    assert.deepEqual([w.requests, w.sent()], [1, [0, 0]]);
  }
  oneAgreement(w);
});

for (const [name, ask] of [['sign step', ACTIONS['sign step']], ['step-by-step sign', w => w.post('agreement/sign')]]) {
  test(`no wallet gets the request during the queued read of a ${name}`, async t => {
    const w = await installedStart(t), { askClient } = w.delivery;
    await challenged(w);
    const before = await facts(w), calls = asked(w);
    let fetch;
    w.delivery.askClient = args => askClient({ ...args, async readBack() {
      fetch = await w.fetchRequest();
      return args.readBack();
    } });
    const answer = await ask(w);
    assert.deepEqual([fetch?.http, fetch?.error], [409, 'claim_conflict']);
    assert.deepEqual([answer.http, answer.status, w.saved()[0].state], [200, 'agreement_pending', 'issued']);
    assert.deepEqual([await facts(w), asked(w)], [before, calls]);
    const claim = await w.fetchRequest(), repeat = await w.fetchRequest();
    assert.deepEqual([claim.http, claim.delivery.state, Boolean(claim.request)], [200, 'claimed', true]);
    assert.deepEqual([repeat.delivery.state, repeat.request, repeat.journalCapability], ['claimed', undefined, undefined]);
    assert.deepEqual([w.requests, w.sent()], [1, [0, 0]]);
    oneAgreement(w);
  });
}

// The queue uses a duplicate event to give each call to the client. A fetch needs the original single claim.
async function fetchAfterCalls(w) {
  assert.equal((await w.fetchRequest()).error, 'delivery_unbound');
  assert.equal(w.db.prepare("DELETE FROM operation_events WHERE operation_id=? AND seq=9999 AND type='protocol_wallet_anchor_claimed'")
    .run(w.purchase.id).changes, 1);
  assert.equal((await w.fetchRequest()).delivery.state, 'claimed');
  oneAgreement(w);
}

test('the wallet gets the request once the last call to the purchase client is over', async t => {
  const w = await installedStart(t), calls = [Promise.withResolvers(), Promise.withResolvers()], { id: operationId } = w.purchase;
  await undecided(w);
  const running = calls.map(({ promise }) => w.delivery.askClient({ operationId, journal: w.opened.journal, ask: () => promise, readBack: () => assert.fail('the client is asked') }));
  assert.equal((await w.fetchRequest()).error, 'claim_conflict', 'both run');
  calls[0].resolve('first');
  assert.equal(await running[0], 'first');
  assert.equal((await w.fetchRequest()).error, 'claim_conflict', 'the second still runs');
  calls[1].reject(new Error('TEST the second failed'));
  await assert.rejects(running[1], { message: 'TEST the second failed' });
  await fetchAfterCalls(w);
});

test('calls for one purchase reach the purchase client one after the other, also after a failed one', async t => {
  const w = await installedStart(t), { id: operationId } = w.purchase, calls = [1, 2, 3].map(() => Promise.withResolvers()), order = [];
  await undecided(w);
  const ask = (index, id = operationId) => w.delivery.askClient({ operationId: id, journal: w.opened.journal, ask: () => { order.push(index); return calls[index]?.promise ?? 'asked'; }, readBack: () => 'read' });
  const running = [0, 1, 2].map(index => ask(index));
  await turn();
  assert.deepEqual(order, [0]);
  const other = ask('other', w.second.id);
  await turn();
  assert.deepEqual(order, [0, 'other'], 'a call for another purchase does not wait');
  assert.equal(await other, 'asked');
  calls[0].reject(new Error('TEST the first failed'));
  await assert.rejects(running[0], { message: 'TEST the first failed' });
  await turn();
  assert.deepEqual(order, [0, 'other', 1], 'the third waits for the second');
  assert.equal((await w.fetchRequest()).error, 'claim_conflict', 'no fetch between two calls');
  calls[1].resolve('second');
  assert.equal(await running[1], 'second');
  assert.equal((await w.fetchRequest()).error, 'claim_conflict', 'the third still runs');
  calls[2].resolve('third');
  assert.equal(await running[2], 'third');
  await fetchAfterCalls(w);
});

for (const [name, during, refusal, prepare = challenged] of [
  ['a pause', async w => { w.stopFile.create(); assert.equal((await w.post('protocol/recheck')).error, 'writes_stopped'); w.stopFile.remove(); }, ['writes_suspended', null]],
  ['the end of its Start', async w => { w.clock.at += START_INTENT_TTL_MS; }, ['intent_refused', 'this purchase start expired. Start again to go on from the saved steps.']],
  // The newer Start is refused and replaces nothing, so the sign step answers the saved purchase.
  ['a newer Start', async w => {
    const record = w.record(), { http, error, message } = await w.post('intent/start', { address: w.buyer.address, buyerClick: true });
    assert.deepEqual([http, error, message], [409, 'intent_refused', 'An earlier step of this purchase is still being finished. This request signed and sent nothing. Try again shortly.']);
    assert.equal(w.record(), record);
  }, [undefined, null], w => w.clickStart()],
]) test(`a sign step meets ${name} that came while it waited for another call`, async t => {
  const w = await installedStart(t), { id: operationId } = w.purchase, held = Promise.withResolvers(), arrived = Promise.withResolvers(), { askClient } = w.delivery;
  await prepare(w);
  const before = await facts(w), calls = asked(w), running = askClient({ operationId, journal: w.opened.journal, ask: () => held.promise, readBack: () => held.promise });
  let answer;
  try {
    w.delivery.askClient = args => { arrived.resolve(); return askClient(args); };
    answer = w.post('intent/sign', { intent: w.record().id });
    assert.equal(await Promise.race([arrived.promise, answer]), undefined, 'the sign step reached the delivery queue');
    await during(w);
    held.resolve('first');
    const { error, message } = await answer;
    assert.deepEqual([await running, error, refusal[1] && message], ['first', ...refusal]);
    assert.deepEqual([asked(w), await facts(w)], [calls, before], 'the client was not asked');
    oneAgreement(w);
  } finally {
    // Both requests are over before the world closes, also after a failed assertion.
    held.resolve();
    await Promise.allSettled([running, answer]);
  }
});

test('a waiting call reads what the call before it left', async t => {
  const w = await installedStart(t), { id: operationId } = w.purchase, first = Promise.withResolvers(), ask = (ask, readBack) => w.delivery.askClient({ operationId, journal: w.opened.journal, ask, readBack });
  await w.clickStart();
  const { protocol } = w.purchase.read().state, save = members => w.db.prepare('UPDATE operations SET state = ? WHERE id = ?').run(JSON.stringify({ protocol: { ...protocol, ...members } }), operationId);
  save({ walletAnchorClaimed: false });
  const running = ask(() => first.promise, () => 'read'), waiting = ask(() => 'asked', () => 'read');
  await turn();
  save({});
  first.resolve('first');
  assert.deepEqual([await running, await waiting], ['first', 'read']);
  oneAgreement(w);
});

test('a step-by-step sign reads an issued or fetched request and respects a saved pause', async t => {
  const w = await installedStart(t), sign = () => w.post('agreement/sign', { resume: true });
  await w.clickStart();
  const waiting = await facts(w), calls = asked(w), first = await sign();
  assert.deepEqual([first.http, first.status, first.delivery.state], [200, 'agreement_pending', 'issued']);
  assert.deepEqual(await facts(w), waiting);
  assert.equal((await w.fetchRequest()).delivery.state, 'claimed');
  await assertReadOnly(w, await facts(w), await sign(), 'the fetched request');
  w.stopFile.create();
  await w.recheck();
  w.stopFile.remove();
  assert.equal(w.paused(), true);
  const before = await facts(w);
  assert.deepEqual(await sign(), {
    http: 409, error: 'writes_suspended', message: 'this purchase was paused while writes were stopped; open it and continue',
    details: { operationId: w.purchase.id, route: 'agreement/sign' },
  });
  await assertReadOnly(w, before, await w.post('view'), 'the paused purchase');
  assert.deepEqual([w.paused(), asked(w)], [true, calls]);
  oneAgreement(w);
});

test('a report that reached the purchase and not the wallet journal is not taken for a missing signature', async t => {
  const w = await installedStart(t), claim = await fetched(w), record = await w.signRequest(claim.request), { journal } = w.opened, { put } = journal;
  journal.put = async () => { throw new Error('TEST the journal write is lost'); };
  assert.equal((await w.storeRecord(claim.journalCapability, record)).http, 500);
  journal.put = put;
  assert.deepEqual([await journal.get(laneKey(w, claim)), w.delivery.events(claim.delivery.id).map(({ kind }) => kind)], [undefined, ['browser-stage']]);
  const before = await facts(w);
  await assertReadOnly(w, before, await w.recheck({ resume: true }), 'the re-check');
  oneAgreement(w);
});

/** The wallet's record in the key order in which it signed, which is not the sorted one. */
async function signedInOwnOrder(w, claim) {
  const { transaction, ...request } = requestOf(claim), { nonce } = transaction.content, node = new (signingNode(w.buyer, nonce, 7, undefined, '1000000000'))();
  const signedTransaction = await node.sign(structuredClone(transaction));
  return { lane: laneOf(w, { ...request, transaction }), stage: 'broadcast-started', hash: signedTransaction.hash, nonce, signatureDomain: BARE_HASH_FORM, signedTransaction, approved: { ...request, transaction, nonce } };
}

test('a signed record is taken in the key order that was signed, and only read back in any other', async t => {
  const w = await installedStart(t), claim = await fetched(w), record = await signedInOwnOrder(w, claim), { journal } = w.opened, { put } = journal, key = laneKey(w, claim);
  journal.put = async () => { throw new Error('TEST the journal write is lost'); };
  assert.equal((await w.storeRecord(claim.journalCapability, record)).http, 500);
  journal.put = put;
  // The next read of the wallet journal writes the record again from the purchase's own events, which keep the signed key order.
  const { record: rebuilt } = await w.post('agreement-create/journal', { op: 'get', lane: record.lane }, { headers: { 'x-dacs-create-journal': claim.journalCapability } });
  const inOrder = ({ signedTransaction }) => JSON.stringify(signedTransaction.content), sorted = JSON.parse(canonicalize(record));
  assert.deepEqual([rebuilt, inOrder(rebuilt) === inOrder(record)], [record, true]);
  assert.deepEqual([sorted, inOrder(sorted) === inOrder(record)], [record, false]);
  await journal.withWalletLock(key, () => journal.put(key, sorted));
  const before = await facts(w);
  await assertReadOnly(w, before, await w.recheck({ resume: true }), 'the sorted record');
  await journal.withWalletLock(key, () => journal.put(key, rebuilt));
  const view = await w.recheck({ resume: true });
  assert.deepEqual([view.status, w.purchase.status(), await w.planStage(), w.attempt()], ['agreement_pending', 'agreement_pending', 'authorization-issued', UNSEEN]);
  oneAgreement(w);
});

test('a record that the purchase client would not take for this request is only read back', async t => {
  const w = await installedStart(t), claim = await fetched(w), record = await w.signRequest(claim.request), { journal } = w.opened, key = laneKey(w, claim), { get } = journal;
  const { approved, signedTransaction: signed } = record, without = name => ({ ...approved, [name]: undefined }), other = name => ({ ...approved, [name]: 'TEST-other' });
  const records = {
    ...Object.fromEntries(['owner', 'logicalAddress', 'contentHash', 'envelopeHash', 'artifactKind'].flatMap(name => [[`no approved ${name}`, { approved: without(name) }], [`another approved ${name}`, { approved: other(name) }]])),
    'no approved transaction': { approved: without('transaction') },
    'another approved transaction': { approved: { ...approved, transaction: { content: { ...approved.transaction.content, timestamp: 1 } } } },
    'nothing approved': { approved: undefined },
    'no stage': { stage: undefined },
    'another stage': { stage: 'signed' },
    'no transaction': { signedTransaction: undefined },
    'another hash': { signedTransaction: { ...signed, hash: '0'.repeat(64) } },
    'another content': { signedTransaction: { ...signed, content: { ...signed.content, timestamp: 1 } } },
    'another kind of signature': { signedTransaction: { ...signed, signature: { ...signed.signature, type: 'falcon' } } },
    'the signature of another wallet': { signedTransaction: { ...signed, signature: { type: 'ed25519', data: w.seller.wallet.signHex(signed.hash) } } },
    'the settled CREATE of an earlier purchase': { nonce: record.nonce - 1, stage: 'broadcast-accepted', hash: '0'.repeat(64), approved: other('envelopeHash') },
  };
  const before = await facts(w), calls = asked(w);
  for (const [name, changed] of Object.entries(records)) {
    await journal.put(key, JSON.parse(JSON.stringify({ ...record, ...changed })));
    await assertReadOnly(w, before, await w.recheck({ resume: true }), name);
  }
  await journal.put(key, record);
  journal.get = async name => { if (name === key) throw new Error('TEST the journal cannot be read'); return get(name); };
  await assertReadOnly(w, before, await w.recheck({ resume: true }), 'the journal cannot be read');
  journal.get = get;
  assert.equal(asked(w), calls, 'the client was never asked');
  await w.recheck({ resume: true });
  assert.deepEqual([asked(w), w.purchase.status(), w.attempt()], [calls + 1, 'agreement_pending', UNSEEN], 'the record itself is taken');
  oneAgreement(w);
});

test('a record is taken in each of the three stages that the purchase client reads back', async t => {
  const w = await installedStart(t), claim = await fetched(w), record = await w.signRequest(claim.request), { journal } = w.opened, key = laneKey(w, claim);
  const answer = async stage => {
    await journal.put(key, { ...record, stage });
    return w.delivery.askClient({ operationId: w.purchase.id, journal, ask: () => 'asked', readBack: () => 'read' });
  };
  const answers = [];
  for (const stage of ['broadcast-started', 'sr2-readback-pending', 'broadcast-accepted', 'signed']) answers.push(await answer(stage));
  assert.deepEqual(answers, ['asked', 'asked', 'asked', 'read']);
  oneAgreement(w);
});

test('the running call of one purchase does not hold up the fetch of another', async t => {
  const w = await installedStart(t), held = Promise.withResolvers();
  await w.clickStart();
  const running = w.delivery.askClient({ operationId: w.second.id, journal: w.opened.journal, ask: () => held.promise, readBack: () => 'read' });
  try { assert.deepEqual((await w.fetchRequest()).delivery?.state, 'claimed'); } finally { held.resolve('asked'); }
  assert.equal(await running, 'asked');
  oneAgreement(w);
});

test('a purchase whose CREATE is settled goes on after a later CREATE of the wallet', async t => {
  const w = await installedStart(t), claim = await stored(w, await fetched(w)), { journal } = w.opened, key = laneKey(w, claim);
  await w.broadcast(claim.record, claim.leaseId);
  // The seller answers the two requests before the CREATE's readback, and not the commitment after it.
  w.beforeSellerAnswer = () => { w.beforeSellerAnswer = () => { w.beforeSellerAnswer = () => { throw new Error('TEST the seller is away'); }; }; };
  await w.recheck({ resume: true });
  assert.deepEqual([w.purchase.status(), await w.planStage()], ['agreement_pending', 'verified'], w.attempt());
  await journal.withWalletLock(key, async () => journal.put(key, { ...await journal.get(key), nonce: claim.record.nonce + 1, hash: '0'.repeat(64), approved: { envelopeHash: 'TEST-later' } }));
  assert.equal((await w.recheck({ resume: true })).status, 'awaiting_approval', w.attempt());
  oneAgreement(w);
});

test('a request that is proven spent ends its purchase', async t => {
  const w = await installedStart(t), claim = await fetched(w), request = requestOf(claim);
  const { capabilityHash } = w.opened.world.relayAccess.admit({ presented: claim.relayAccess.capability, wallet: w.buyer.address, phase: 'bind' });
  assert.equal(w.db.prepare("SELECT capability_hash FROM signed_relay_grants WHERE operation_id = ? AND kind = 'create'").get(w.purchase.id)?.capability_hash, capabilityHash);
  assert.deepEqual(w.delivery.retire({ operationId: w.purchase.id, hash: null, history: [], lane: laneOf(w, request), proof: null }), { state: 'pending-retirement' });
  const before = await facts(w);
  await assertReadOnly(w, before, await w.recheck({ resume: true }), 'without the proof');
  assert.deepEqual(w.delivery.retire({ operationId: w.purchase.id, hash: null, history: [], lane: laneOf(w, request), proof: spentProof(w.db, w.purchase.id) }), { state: 'retired' });
  assert.equal((await w.recheck({ resume: true })).status, 'cancelled');
  assert.deepEqual([w.saved()[0].state, w.sent()], ['claimed', [0, 0]]);
  oneAgreement(w);
});

test('a held purchase whose request was fetched gets the refusal of its hold', async t => {
  const w = await installedStart(t), operationId = w.purchase.id;
  await fetched(w);
  const answer = gates => createAgreementCreateDelivery({ db: w.db, starts: w.starts, signedLane: createSignedLaneReader({ db: w.db }), now: w.clock.now, gates: { purchasesOn: () => true, bindingCause: () => null, stopped: () => false, pathHeld: () => false, ...gates } })
    .askClient({ operationId, journal: w.opened.journal, ask: () => 'the hold answers', readBack: () => 'read' });
  assert.equal(await answer({}), 'read');
  assert.equal(await answer({ pathHeld: () => true }), 'the hold answers', 'the purchase path is held');
  assert.equal(await answer({ recoveryHeld: id => id === operationId }), 'the hold answers', 'the purchase is held after a restart');
  oneAgreement(w);
});

test('an ended purchase whose request was fetched is left to the purchase client, and is not called ended', async t => {
  const w = await installedStart(t);
  await fetched(w);
  w.ops.transition(w.purchase.id, 'agreement_pending', 'expired');
  const calls = asked(w), { message } = await w.post('intent/sign', { intent: w.record().id });
  assert.equal(message, 'the purchase ended or moved on. Start again to go on from the saved steps.');
  await w.recheck({ resume: true });
  assert.deepEqual([asked(w), w.purchase.status(), await w.planStage()], [calls + 1, 'expired', 'handoff-issued']);
  oneAgreement(w);
});

test('a fetched request whose time is over is shown as unknown, and the wallet stays held', async t => {
  const w = await installedStart(t);
  await fetched(w);
  const over = Date.parse(w.purchase.read().expiresAt);
  // The purchase link stays open longer than the time to approve.
  w.db.prepare('UPDATE operations SET handoff_expires_at = ? WHERE id = ?').run(new Date(over + 3600_000).toISOString(), w.purchase.id);
  const answer = () => w.delivery.askClient({ operationId: w.purchase.id, journal: w.opened.journal, ask: () => 'asked', readBack: () => 'read' });
  w.clock.at = over - 1;
  assert.equal(await answer(), 'read');
  w.clock.at = over;
  assert.equal(await answer(), 'asked', 'the purchase client saves that the time is over');
  const view = await w.recheck({ resume: true });
  assert.deepEqual([view.status, view.evidence.outcomeUnknown, view.evidence.next], ['agreement_pending', true,
    `The time to approve this purchase is over. It is not known whether your wallet signed or sent something for it. Do not start or pay it a second time. Keep your order number: ${w.purchase.id}. A wallet fetched this order request. The wallet stays reserved for this purchase at least until the order is found on the network. A check can also confirm that another transaction from this wallet used the same account number, but this version cannot free the wallet from that yet. Check again later.`]);
  assert.deepEqual([w.purchase.status(), await w.planStage(), w.saved()[0].state], ['expired', 'handoff-issued', 'claimed']);
  // With a saved signature lease no check tries to prove the request spent, so the text names only the order itself.
  recordCreateSigning(w.db, w.purchase.id);
  const leased = await w.recheck({ resume: true });
  assert.deepEqual([leased.status, leased.evidence.outcomeUnknown], ['agreement_pending', true]);
  assert.ok(leased.evidence.next.endsWith('A wallet fetched this order request. The wallet stays reserved for this purchase at least until the order is found on the network. Check again later.'), leased.evidence.next);
  oneAgreement(w);
});
