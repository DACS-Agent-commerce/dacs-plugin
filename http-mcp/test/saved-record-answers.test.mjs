// What a purchase answers from its saved record: which refusal a CREATE grant outside its claim gives, when a request whose lane
// admitted only the bind is retired, and how a purchase with the client's claim and no saved request is shown.
import './helpers/lift-purchase-hold.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';

const { createApprovalWithdrawal } = await import('../src/sdk/approval-withdrawal.mjs');
const { RelayAccessError, RELAY_PHASES } = await import('../src/wallet/relay-access.mjs');
const { createFlow, issuedCreate, signedWorld } = await import('./helpers/signed-relay-world.mjs');
const { spentProof } = await import('./helpers/spent-proof.mjs');
const { releaseWorld, strandedAgreement } = await import('./helpers/stranded-agreement.mjs');
const { toolRaw } = await import('./helpers/flows.mjs');

const UNAVAILABLE = 'signed_relay_recovery_unavailable', WITHDRAWN = 'approval_withdrawn', args = { operationId: 'purchase' };
const withdraw = s => assert.equal(createApprovalWithdrawal({ db: s.w.db, now: s.clock.now })('purchase', s.w.load().accountId), true);
const rows = (db, table) => db.prepare(`SELECT * FROM ${table}`).all().map(row => ({ ...row }));

test('a CREATE grant outside its claim is refused as withdrawn while the record says unsigned, else as unavailable, and saves nothing', async t => {
  const leased = async s => { const f = await createFlow(s); await f.steps.lease(); };
  const bound = async s => { const f = await createFlow(s); assert.equal((await f.steps.bind()).status, 200); };
  const broken = async s => { await createFlow(s); s.w.db.prepare("UPDATE signed_relay_grants SET approved_hash = ? WHERE kind = 'create'").run('e'.repeat(64)); };
  for (const [name, prepare, withdrawn, lane, code] of [
    ['issued', issuedCreate, true, 'unsigned', WITHDRAWN],
    ['issued', issuedCreate, false, 'unsigned', UNAVAILABLE],
    ['fetched', createFlow, true, 'unsigned', WITHDRAWN],
    ['fetched', createFlow, false, 'unsigned', UNAVAILABLE],
    ['bound', bound, true, 'signed', UNAVAILABLE],
    ['leased', leased, true, 'signed', UNAVAILABLE],
    ['unreadable', broken, true, 'unknown', UNAVAILABLE],
  ]) await t.test(`${name}, ${withdrawn ? 'withdrawn' : 'not withdrawn'}`, async t => {
    const s = await signedWorld(t);
    await prepare(s);
    if (withdrawn) withdraw(s);
    const { delivery, admission, relayAccess, db } = s.w;
    assert.equal(delivery.signedCreate('purchase').mayBeSigned, lane !== 'unsigned');
    assert.equal(delivery.releaseRecord({ ...args, accountId: s.w.load().accountId }).complete, lane !== 'unknown');
    const relay = relayAccess.mint({ ...args, phases: RELAY_PHASES }), saved = () => ['signed_relay_grants', 'signed_relay_auth', 'agreement_create_deliveries', 'agreement_create_events'].map(table => rows(db, table));
    const before = saved();
    assert.throws(() => admission.grantCreate({ ...args, relay, issuer: 'claim' }), error => error instanceof RelayAccessError && error.causeCode === code);
    assert.deepEqual(saved(), before);
  });
});

test('a bound lane stays while its purchase is open and is retired once its time is over and its request is proven spent', async t => {
  const s = await signedWorld(t), f = await createFlow(s), { delivery, db } = s.w;
  assert.equal((await f.steps.bind()).status, 200);
  const retire = proof => delivery.retire({ ...args, hash: null, history: [], lane: 'lane', proof });
  assert.throws(() => retire(spentProof(db)), { code: UNAVAILABLE });
  s.clock.at = Date.parse(s.w.load().expiresAt) + 1;
  assert.throws(() => retire(null), { code: UNAVAILABLE });
  assert.deepEqual(rows(db, 'agreement_create_events'), []);
  assert.deepEqual(retire(spentProof(db)), { state: 'retired' });
  assert.equal(delivery.releaseRecord({ ...args, accountId: s.w.load().accountId }).delivery.state, 'retired');
  assert.equal((await f.steps.signature({})).status, 403);
  assert.deepEqual([s.node.confirms.length, s.node.broadcasts.length], [0, 0]);
});

test('a purchase that ran out with the client claim and no saved request is shown as not known on its page and in the chat, and stays held', async t => {
  const w = await releaseWorld(t), buyer = await w.linkBuyer(), { db, services: { ops, switchOn: sdk } } = w.h.app;
  const p = await strandedAgreement(w, buyer, { read: null, beforeRequest: ({ operationId }) => {
    db.prepare("UPDATE operations SET state = json_set(state, '$.protocol.walletAnchorClaimed', json('true')) WHERE id = ?").run(operationId);
    ops.record(operationId, 'protocol_wallet_anchor_claimed', { requestHash: 'ac'.repeat(32) });
    w.end(buyer, { operationId }, 'expired');
  } });
  const { operationId, token } = p, key = { accountId: buyer.accountId, operationId };
  assert.equal(w.delivered(p), undefined);
  assert.deepEqual(sdk.delivery.releaseRecord(key), { operationId, complete: false, delivery: null });
  assert.equal(sdk.signedLane({ operationId, kind: 'create' }), 'unknown');
  const post = async (route, body) => {
    const response = await fetch(`${w.h.origin}/portal/api/purchase/${operationId}/${route}`, { method: 'POST',
      headers: { 'content-type': 'application/json' }, body: JSON.stringify({ token, ...body }) });
    return { status: response.status, body: await response.json() };
  };
  const NOT_KNOWN = /It is not known whether your wallet signed or sent something for it\./, ENDED = /No transaction was signed|nothing was paid/i;
  for (const [route, body] of [['view', {}], ['decline', { page: 'agreement' }]]) {
    const { status, body: page } = await post(route, body);
    // Only an ended purchase asks for its wallet, so there is no release to tell.
    assert.deepEqual([status, page.status, page.evidence.outcomeUnknown, page.ended?.state, page.walletRelease], [200, 'agreement_pending', true, 'record-unreadable', undefined], route);
    assert.match(page.evidence.next, NOT_KNOWN);
    assert.match(page.ended.text, /^It is not known whether your wallet signed or sent anything\. Nothing was ended/);
    assert.doesNotMatch(JSON.stringify(page), ENDED);
  }
  const chat = await toolRaw(w.h, buyer.user, 'get_purchase_status', { operationId });
  assert.match(chat.structuredContent.next, NOT_KNOWN);
  assert.doesNotMatch(JSON.stringify(chat), ENDED);
  assert.deepEqual([ops.get(buyer.accountId, operationId).status, (await p.plan()).stage], ['expired', 'handoff-issued']);
  assert.deepEqual(w.asked.filter(id => id === operationId).length, 1);
});
