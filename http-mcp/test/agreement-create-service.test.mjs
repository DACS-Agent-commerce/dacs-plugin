// A buyer's Agreement CREATE through the installed client's own purchase service: the seller answers over the client's own
// HTTPS connector, then the client asks the app for the wallet request, reads the CREATE back and checks the seller's commitment.
import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { canonicalize } from '@kynesyslabs/dacs';
import { DACS_SELLER_HTTP_PATHS } from '@kynesyslabs/dacs/wire';
import './helpers/lift-purchase-hold.mjs';

// These cases look behind the purchase hold; purchase-hold.test.mjs covers the hold itself.
const { createEphemeralWallet } = await import('./fixtures/wallet.mjs');
const { walletLane } = await import('../src/portal/agreement-create-lane.mjs');
const { AGREEMENT_CREATE_FINISH_HEADROOM_BYTES: FINISH_HEADROOM, AGREEMENT_CREATE_JOURNAL_MAX_BYTES: JOURNAL_LIMIT } = await import('../public/portal/agreement-create-limits.mjs');
const { UNREACHABLE_SELLER } = await import('./helpers/create-delivery-world.mjs');
const { claimEvidence, issueCreate, signedCreateRecord, wideSignedEnvelope } = await import('./helpers/create-evidence-world.mjs');
const { HOUR } = await import('./helpers/relay-world.mjs');
const { SELLER_ADDRESS, serveSeller } = await import('./helpers/seller-connection.mjs');
const { deliveryFlow, JOB, payableFlow, SECOND_JOB } = await import('./helpers/service-flows.mjs');

const LARGEST_ARTIFACT = 24 * 1024, canonicalBytes = value => Buffer.byteLength(canonicalize(value));

test('the installed client refuses a seller at a private address before it opens any connection', async t => {
  const { seller, calls, deliveries, purchase } = await deliveryFlow(t, UNREACHABLE_SELLER), bought = await purchase(JOB);
  const connect = t.mock.method(net.Socket.prototype, 'connect');
  await bought.submit();
  const { step, outcome, causeCode, dispatched } = bought.lastAttempt();
  assert.deepEqual([step, outcome, causeCode, dispatched], ['agreement', 'indeterminate', 'address', false]);
  assert.equal(connect.mock.callCount(), 0);
  assert.deepEqual([seller.commands, calls, deliveries()], [[], [], []]);
});

test('a purchase from the public test address fails before any connection while nothing redirects that address', async t => {
  const { seller, calls, deliveries, purchase } = await deliveryFlow(t), bought = await purchase(JOB);
  const connect = t.mock.method(net.Socket.prototype, 'connect', () => { throw new Error('no test may connect here'); });
  const notRedirected = /the seller address is not redirected to this machine/;
  await assert.rejects(bought.submit(), notRedirected);
  await assert.rejects(bought.recheck(), notRedirected);
  assert.equal(connect.mock.callCount(), 0);
  assert.deepEqual([seller.commands, calls, deliveries()], [[], [], []]);
});

test('the installed client sends no request to a seller whose certificate names another address', async t => {
  const { seller, calls, purchase } = await deliveryFlow(t), bought = await purchase(JOB);
  const { connects, requests } = await serveSeller(t, seller.answer, { certificateAddress: '192.0.2.1' });
  await bought.submit();
  const { causeCode, dispatched } = bought.lastAttempt();
  assert.deepEqual([causeCode, dispatched], ['tls', false]);
  assert.deepEqual([connects, requests, calls], [[`${SELLER_ADDRESS}:443`], [], []]);
});

test('a seller declines one Agreement and the next purchase on the same wallet gets one CREATE request', async t => {
  const { seller, journal, calls, purchase, deliveries } = await deliveryFlow(t);
  seller.refuseProposalFor(JOB);
  const { refused } = await serveSeller(t, seller.answer);
  const first = await purchase(JOB);
  await first.submit();
  assert.deepEqual([first.read().status, first.protocolState().stage], ['agreement_rejected', 'agreement-rejected']);
  assert.match(first.lastAttempt().reason, /seller declined this proposal/);
  assert.deepEqual([calls, deliveries(), await journal.entries()], [[], [], []]);

  const second = await purchase(SECOND_JOB);
  await second.submit();
  assert.deepEqual(calls.map(({ id }) => id), [second.id]);
  assert.deepEqual(deliveries().map(({ operation_id, state }) => [operation_id, state]), [[second.id, 'issued']]);
  assert.deepEqual((await journal.entries()).map(([, entry]) => entry.logicalAddress), [`dacs3:agreement:${SECOND_JOB}`]);
  assert.deepEqual(refused, []);
});

test('a later CREATE on the same wallet after app retirement still refuses wallet-fenced with the client journal unchanged', async t => {
  const { w, seller, journal, calls, purchase, deliveries } = await deliveryFlow(t), { refused } = await serveSeller(t, seller.answer);
  const first = await purchase(JOB);
  await first.submit();
  const claimed = await first.claim();
  assert.equal(claimed.status, 200);
  const before = await journal.entries();
  assert.deepEqual(before.map(([, { stage, logicalAddress }]) => [stage, logicalAddress]), [['handoff-issued', `dacs3:agreement:${JOB}`]]);
  assert.deepEqual(await first.send('retire', { hash: null, history: [] }, claimed.body.journalCapability), { status: 200, retirement: { state: 'retired' } });
  assert.deepEqual(await journal.entries(), before);

  const second = await purchase(SECOND_JOB);
  await second.submit();
  const { stage, walletAnchor } = second.protocolState();
  assert.deepEqual([second.read().status, stage, walletAnchor], ['agreement_pending', 'agreement-signing', null]);
  assert.match(second.lastAttempt().reason, /wallet-fenced/);
  assert.deepEqual(second.history('protocol_wallet_anchor_not_issued').map(({ reason }) => reason), ['wallet-fenced']);
  assert.deepEqual(calls.map(({ id }) => id), [first.id]);
  assert.equal(w.delivery.forOperation(second.id), null);
  assert.equal(deliveries().length, 1);
  assert.deepEqual(await journal.entries(), before);
  assert.deepEqual(refused, []);
});

test('after submission has resolved, the same delivery is claimed sequentially through the installed client, and a later explicit recheck reconciles it by readback with exactly one delivery', async t => {
  const { w, held, seller, journal, calls, broadcasts, purchase, deliveries } = await deliveryFlow(t);
  await serveSeller(t, seller.answer);
  const bought = await purchase(JOB);
  await bought.submit();
  assert.match(bought.lastAttempt().reason, /outcome_unknown/);
  const [queued] = deliveries(), { body: claimed } = await bought.claim(), bytes = Buffer.from(claimed.request, 'base64');
  assert.equal(claimed.delivery.id, queued.delivery_id);
  assert.deepEqual(bytes, Buffer.from(queued.request_bytes));
  assert.equal((await bought.claim()).body.request, undefined);

  const record = await signedCreateRecord(w.wallet, JSON.parse(bytes)), { lane, hash, signedTransaction } = record;
  for (const stage of ['broadcast-started', 'broadcast-accepted']) {
    const answer = await bought.send('journal', { op: 'put', lane, record: { ...record, stage } }, claimed.journalCapability);
    assert.deepEqual([answer.status, answer.stored], [200, true], answer.error);
  }
  await bought.recheck();
  assert.deepEqual([bought.read().status, bought.protocolState().stage], ['agreement_pending', 'agreement-signing']);
  await issueCreate(held.transport, w.wallet, signedTransaction, w.clock);
  await bought.recheck();
  const { stage, agreement } = bought.protocolState();
  assert.equal(stage, 'agreement-anchored', JSON.stringify(bought.lastAttempt()));
  assert.equal(agreement.anchorReceipt.transactionRef.value, hash);
  assert.equal((await journal.get('sr2/wallet/' + lane)).anchorReceipt.transactionRef.value, hash);
  assert.deepEqual([calls.length, broadcasts(), deliveries().map(({ delivery_id }) => delivery_id)], [1, 1, [queued.delivery_id]]);
});

test('a second buyer on one protocol object is refused by the client', async t => {
  const { w, seller, journal, calls, purchase, deliveries } = await deliveryFlow(t), other = createEphemeralWallet();
  await serveSeller(t, seller.answer);
  const first = await purchase(JOB), second = await purchase(SECOND_JOB, other), { protocol } = first;
  const before = first.read(), renamed = structuredClone(before);
  renamed.terms.buyer.wallet = other.address;
  const otherSignature = { agreementSignature: other.signHex(first.agreementMessage) };
  for (const operation of [renamed, before]) await assert.rejects(protocol.submitAgreement(operation, otherSignature), { code: 'bad_signature' });
  assert.deepEqual(first.read(), before);

  await protocol.submitAgreement(second.read(), second.signature);
  assert.deepEqual([second.read().status, second.protocolState().stage], ['agreement_rejected', 'agreement-rejected']);
  assert.match(second.lastAttempt().reason, /wrong-writer/);
  assert.deepEqual([calls, deliveries(), await journal.entries()], [[], [], []]);

  await first.submit();
  assert.deepEqual([calls.map(({ id }) => id), deliveries().map(({ operation_id }) => operation_id)], [[first.id], [first.id]]);
  assert.equal(calls[0].request.params[0].owner, w.wallet.claim);
});

test('a repeated wallet result after the browser loses its answer changes no count and the admitted client recovers payment eligibility', async t => {
  const { app, clock, counts, broadcasts, purchase } = await payableFlow(t), bought = await purchase(), { w, reports } = bought;
  const once = [[w.jobId, w.hash, 'submitted', 1, false]], unchanged = async () => assert.deepEqual([await reports(), counts(), broadcasts()], [once, [1, 1, 1], 1]);
  await bought.broadcast();
  await w.discardReply('result', w.report);
  await unchanged();
  assert.equal((await w.result()).count, 1);
  clock.at += HOUR;
  assert.deepEqual(app.ports.delivery.effectAuthority(w.id), { ok: false, reason: 'expired' });
  assert.equal((await w.result()).count, 1);
  await unchanged();
  await bought.becomesPayable();
  assert.equal((await w.result()).count, 1);
  await unchanged();
  const current = await w.current();
  await app.restart(false);
  assert.deepEqual((await w.get()).record, current);
  assert.equal(bought.read().status, 'awaiting_approval');
});

test('the wallet-request seam records the delivery and returns outcome_unknown at once, and Agreement submission through the installed client resolves to the queued pending operation and its delivery id while every challenge and claim call is withheld', async t => {
  const { w, seller, calls, purchase, deliveries } = await deliveryFlow(t), { requests } = await serveSeller(t, seller.answer);
  const bought = await purchase(JOB);
  assert.equal(w.delivery.forOperation(bought.id), null);
  const operation = await bought.submit(), { stage, walletAnchor, agreementBinding, planned, attempts } = operation.state.protocol;
  assert.deepEqual([operation.id, operation.status, stage], [bought.id, 'agreement_pending', 'agreement-signing']);
  assert.deepEqual([walletAnchor.jobId, walletAnchor.writer, walletAnchor.receiptContentHash], [JOB, w.wallet.claim, planned.plan.agreementHash]);
  assert.equal(agreementBinding.agreementHash, planned.plan.agreementHash);
  assert.match(attempts.at(-1).reason, /outcome_unknown/);
  const [queued] = deliveries();
  assert.equal(w.delivery.forOperation(operation.id).id, queued.delivery_id);
  assert.deepEqual([deliveries().length, queued.state, queued.claimed_at], [1, 'issued', null]);
  assert.deepEqual(calls.map(({ request }) => canonicalize(request.params[0])), [Buffer.from(queued.request_bytes).toString()]);
  assert.equal(w.db.prepare('SELECT count(*) AS n FROM challenges').get().n, 0);
  // The seller got the client's own commands, with the client's own headers and no others.
  const { state, proposals } = DACS_SELLER_HTTP_PATHS;
  assert.deepEqual(seller.commands, [state, proposals, state, state]);
  for (const { headers: { 'content-length': length, ...headers }, body } of requests) {
    assert.equal(Number(length), body.length);
    assert.deepEqual(headers, { host: SELLER_ADDRESS, connection: 'close', accept: 'application/json', 'accept-encoding': 'identity', 'content-type': 'application/json', 'user-agent': 'dacs-seller-https/v1' });
  }
});

test("through the installed client's public bridge and the real store, both browser stages, the client's recheck and its receipt transition reach payment eligibility, and readback and a restart then show the exact lane mapping, the current-record projection and a history holding both browser records, and a second delivery in the same lane starts over that released record, projects its own stages and completes the same way", async t => {
  const { app, node, held, buyer, counts, broadcasts, reopen, purchase } = await payableFlow(t), first = await purchase(JOB);
  const { network, chainIdentity } = held.transport.pins, lane = walletLane({ network, chainIdentity, address: buyer.address });
  // The released record is the browser's accepted record with the receipt that the client read back.
  const shows = async ({ w, read }) => {
    const current = await w.current(), { anchorReceipt, observation, ...record } = current;
    assert.deepEqual([w.lane, w.key, record, observation], [lane, 'sr2/wallet/' + lane, w.accepted, 'native-read-visible']);
    assert.equal(anchorReceipt.transactionRef.value, w.hash);
    assert.deepEqual((await w.get()).record, current);
    assert.deepEqual(w.events().map(({ record: stage }) => stage), [w.first, w.accepted]);
    assert.equal(read().status, 'awaiting_approval');
  };
  await first.broadcast();
  await first.becomesPayable();
  await shows(first);
  await app.restart(false);
  await shows(first);

  await reopen();
  const released = await first.w.current(), second = await purchase(SECOND_JOB);
  assert.deepEqual([first.w.first.nonce, second.w.first.nonce, node.nonceOf(buyer.address)], [1, 2, 1]);
  assert.deepEqual((await second.w.get()).record, released);
  await second.broadcast();
  await second.becomesPayable();
  await shows(second);
  assert.deepEqual([counts(), broadcasts()], [[2, 2, 2], 2]);
  assert.deepEqual(first.w.events().map(({ record }) => record), [first.w.first, first.w.accepted]);
  await app.restart(false);
  await shows(second);
});

test("the same flow with the browser's answer lost, and with effect authority ended after broadcast-started, keeps journal access and completes the client's transition with no further effect", async t => {
  const { app, clock, counts, broadcasts, purchase } = await payableFlow(t), bought = await purchase(), { w } = bought, { delivery } = app.ports;
  await w.discardReply('journal', { op: 'put', lane: w.lane, record: w.first });
  assert.deepEqual(w.events().map(({ record }) => record), [w.first]);
  await bought.issue();
  assert.deepEqual(delivery.effectAuthority(w.id), { ok: true });
  clock.at += HOUR;
  assert.deepEqual(delivery.effectAuthority(w.id), { ok: false, reason: 'expired' });
  assert.deepEqual(await w.get(), { status: 200, record: w.first });
  assert.deepEqual(await w.put(w.first), { status: 200, stored: false, record: w.first });
  await bought.store(w.accepted, w.pending);
  await bought.becomesPayable();
  assert.deepEqual([counts(), broadcasts()], [[1, 1, 1], 1]);
  const current = await w.current();
  assert.equal(current.anchorReceipt.transactionRef.value, w.hash);
  await app.restart(false);
  assert.deepEqual((await w.get()).record, current);
});

test('a submitted wallet result after the accepted CREATE makes the purchase eligible through the admitted client', async t => {
  const { counts, broadcasts, purchase } = await payableFlow(t), bought = await purchase(), { w, reports } = bought, once = [[w.jobId, w.hash, 'submitted', 1, false]];
  await bought.store(w.first);
  await bought.store(w.accepted, w.pending);
  assert.equal((await w.result()).count, 1);
  // The browser's report alone moves nothing: the node does not hold the CREATE yet.
  await bought.recheck();
  assert.deepEqual([bought.read().status, bought.read().state.protocol.stage], ['agreement_pending', 'agreement-signing']);
  assert.deepEqual([await reports(), broadcasts()], [once, 0]);
  await bought.issue();
  await bought.becomesPayable();
  assert.deepEqual([await reports(), counts(), broadcasts()], [once, [1, 1, 1], 1]);
});

test('a CREATE whose record stayed at broadcast-started is finished by the client once the chain shows it, and the same wallet lane then takes the next CREATE', async t => {
  const { clock, counts, broadcasts, purchase } = await payableFlow(t), first = await purchase(JOB), { w } = first;
  // The browser saved no accepted record: its broadcast ended unknown.
  await first.store(w.first);
  await first.recheck();
  assert.deepEqual([first.read().status, (await w.current()).stage], ['agreement_pending', 'broadcast-started']);
  await first.issue();
  await first.becomesPayable();
  const { stage, hash, anchorReceipt } = await w.current();
  assert.deepEqual([stage, hash, anchorReceipt.transactionRef.value], ['broadcast-accepted', w.hash, w.hash]);
  assert.deepEqual(w.events().map(({ record }) => record), [w.first]);

  // The wallet signs its node requests at the current time, and never twice for the same time.
  clock.at += 1000;
  const second = await purchase(SECOND_JOB);
  await second.broadcast();
  await second.becomesPayable();
  assert.deepEqual([counts(), broadcasts()], [[2, 2, 2], 2]);
});

test('a signed Agreement at the 24 KiB limit is anchored through the installed service, its finished record fits the journal limit and survives a restart, and so does a signed envelope over 64 KiB', async t => {
  const { app, purchase } = await payableFlow(t, LARGEST_ARTIFACT), bought = await purchase(SECOND_JOB), { w } = bought;
  const artifact = w.first.signedTransaction.content.data[1].data;
  assert.equal(canonicalBytes(artifact), LARGEST_ARTIFACT);
  assert.ok(canonicalBytes(w.accepted) <= JOURNAL_LIMIT);
  await bought.broadcast();
  await bought.recheck();
  assert.equal(bought.read().state.protocol.agreement.anchorReceipt.transactionRef.value, w.hash);
  const current = await w.current();
  assert.deepEqual(current.signedTransaction.content.data[1].data, artifact);
  assert.ok(current.anchorReceipt && current.observation && canonicalBytes(current) <= JOURNAL_LIMIT + FINISH_HEADROOM);

  const wide = await wideSignedEnvelope(), kept = await claimEvidence(app, wide);
  assert.ok(canonicalBytes(wide.request.transaction.content.data[1].data) < LARGEST_ARTIFACT);
  assert.ok(canonicalBytes(wide.record.signedTransaction) > 64 * 1024);
  for (const [record, projected] of [[kept.first, kept.first], [kept.accepted, kept.pending]]) assert.deepEqual(await kept.put(record), { status: 200, record: projected, stored: true });
  await app.restart(false);
  assert.deepEqual((await w.get()).record, current);
  assert.deepEqual((await kept.get()).record, kept.pending);
});
