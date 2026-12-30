// A buyer who says No, or whose page ran out, before any wallet fetched the Agreement request: the purchase ends and its wallet is
// freed. After the fetch, or without a readable record, nothing ends. Over the enabled app, its routes and the installed client.
import { numberUsed } from './helpers/fetched-guidance.mjs';
import { test } from 'node:test';
import { separateConnections } from './fixtures/purchase-record.mjs';
import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { canonicalize } from '@kynesyslabs/dacs';
import * as installedClient from '@kynesyslabs/dacs-client';
import './helpers/lift-purchase-hold.mjs';

separateConnections();

const { PURCHASE_SERVICE_ACTIVE } = await import('../src/sdk/activation-seams.mjs');
const { bindStart, fetchRequest, openPurchase, releaseWorld, storeRequest, strandedAgreement } = await import('./helpers/stranded-agreement.mjs');
const { toolRaw } = await import('./helpers/flows.mjs');
const { sha256Hex } = await import('../src/util/ids.mjs');
const { endAgreement } = await import('../src/sdk/unsent-agreement.mjs');
const { createSignedLaneReader } = await import('../src/wallet/signed-relay-admission.mjs');

// The regular fetch commits the request and its relay grant together.
function fetchWithGrant(w, buyer, purchase) {
  const { operationId } = purchase, start = bindStart(w, buyer, purchase), { switchOn } = w.h.app.services;
  return switchOn.delivery.claim({ operationId, start, consume() {}, mintRelay() {
    const row = w.delivered(purchase);
    w.h.app.db.prepare(`INSERT INTO signed_relay_grants (capability_hash, operation_id, account_id, wallet, kind, approved_hash, issuer, expires_at)
      VALUES (?,?,?,?,'create',?,'claim',?)`).run(sha256Hex(operationId), operationId, buyer.accountId, buyer.wallet, row.request_hash, Number(row.claim_expires_at));
  } });
}

const PAST = -1;
const NO_TRANSACTION = 'No transaction was signed and nothing was paid. This purchase has ended.';
const STARTED = 'The purchase already started. Nothing was ended. You can still say No on the Agreement page, as long as your wallet has not fetched the request.';
const FETCHED = `The purchase already started: a wallet fetched the Agreement request and may have signed it. This wallet stays locked. Do not approve it again. ${numberUsed} this page again.`;
const UNREADABLE = 'It is not known whether your wallet signed or sent anything. Nothing was ended, and this wallet stays locked. Do not approve it. The saved record cannot show whether a wallet received this order request or a payment. The wallet stays reserved for this purchase at least until the order is found on the network. Check again later.';
const released = (state, { operationId }) => ({ state, purchaseId: operationId });
const stageOf = async purchase => (await purchase.plan())?.stage;

async function post(w, { operationId, token }, action, body = {}) {
  const response = await fetch(`${w.h.origin}/portal/api/purchase/${operationId}/${action}`, { method: 'POST', headers: { 'content-type': 'application/json', connection: 'close' }, body: JSON.stringify({ token, ...body }) });
  return { http: response.status, ...await response.json() };
}
const decline = (w, purchase, page) => post(w, purchase, 'decline', { page });
const stopAfterEnd = () => { throw new Error('TEST the process stops here'); };
const endOf = (w, buyer, { operationId }) => w.h.app.services.switchOn.endPurchase({ accountId: buyer.accountId, operationId, why: 'agreement' });
// The client service of the newest session. A call on it passes none of the server's own checks.
const clientOf = w => [...w.captured.services.values()].at(-1);
const sign = (w, { operationId, token, signature }) => clientOf(w).agreementSubmit({ operationId, token, agreementSignature: signature });

test('saying No on the start page or on the Agreement page ends the purchase and frees the wallet when nobody fetched the request', async t => {
  const w = await releaseWorld(t), buyer = await w.linkBuyer();
  const legs = [['start', NO_TRANSACTION, () => openPurchase(w, buyer, { planned: false })], ['start', NO_TRANSACTION, () => openPurchase(w, buyer, { signed: false })],
    ['agreement', NO_TRANSACTION, () => strandedAgreement(w, buyer)], ['agreement', NO_TRANSACTION, () => strandedAgreement(w, buyer, { read: null })]];
  for (const [page, text, seed] of legs) {
    const purchase = await seed(), before = await w.saved();
    for (const unknown of ['expired', 'Start', undefined, ['start']]) assert.equal((await decline(w, purchase, unknown)).error, 'invalid_request');
    assert.equal(await w.saved(), before, 'an unknown page writes nothing');

    const answer = await decline(w, purchase, page), planned = Boolean(purchase.plan);
    assert.deepEqual([answer.http, answer.status, answer.ended], [200, 'cancelled', { state: 'ended', text }]);
    assert.deepEqual(answer.walletRelease, planned ? released('free', purchase) : undefined);
    if (planned) assert.equal(await stageOf(purchase), 'denied-unsigned');
    const after = await w.saved(), again = await decline(w, purchase, page);
    assert.deepEqual([again.status, again.ended], [answer.status, answer.ended]);
    assert.equal(await w.saved(), after, 'a second No writes nothing');
  }
  assert.equal(await stageOf(await strandedAgreement(w, buyer, { read: null })), 'handoff-issued', 'the next purchase plans its Agreement');
});

test('a yes that comes after No is refused for good, also after a restart', async t => {
  const w = await releaseWorld(t), buyer = await w.linkBuyer(), signing = await openPurchase(w, buyer, { signed: false });
  const unfetched = await strandedAgreement(w, buyer, { read: null }), start = bindStart(w, buyer, unfetched);
  async function late(fetched) {
    await assert.rejects(sign(w, signing), { code: 'invalid_state' });
    assert.equal(w.stored(buyer, signing).state.protocol.signatures, undefined);
    assert.equal((await storeRequest(w, buyer, signing)).error.code, 'delivery_unbound');
    assert.equal(w.delivered(signing), undefined);
    fetched();
    assert.equal(w.delivered(unfetched).state, 'issued');
    assert.equal(w.counters.sellerRequests, 0);
  }
  const closed = () => assert.deepEqual(fetchRequest(w, buyer, unfetched, start), { delivery: { id: w.delivered(unfetched).delivery_id, state: 'closed' } });
  // The purchase has its recovery row, so a late request is refused for its purchase alone.
  w.h.app.services.switchOn.reserveEffectIds({ operationId: signing.operationId, accountId: buyer.accountId, wallet: buyer.wallet, effect: 'agreementSubmit' });
  assert.equal((await decline(w, signing, 'start')).ended.state, 'ended');
  w.faults.retire = stopAfterEnd;
  assert.deepEqual((await decline(w, unfetched, 'agreement')).walletRelease, released('uncertain', unfetched));
  await late(closed);
  w.faults.retire = null;
  assert.deepEqual((await decline(w, unfetched, 'agreement')).walletRelease, released('free', unfetched));
  await late(closed);
  await w.restart();
  assert.deepEqual(await w.retire(buyer, unfetched), { retired: true });
  await late(() => assert.throws(() => fetchRequest(w, buyer, unfetched, start), { code: 'recovery_held' }));
});

function stopRaceChild(child) {
  if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
}

test('race cleanup stops a child with no reply and leaves an exited child alone', () => {
  const signals = [];
  const child = { connected: true, disconnect() {}, exitCode: null, signalCode: null, kill(signal) { signals.push(signal); } };
  stopRaceChild(child);
  assert.deepEqual(signals, ['SIGKILL']);
  child.signalCode = 'SIGKILL';
  stopRaceChild(child);
  child.signalCode = null;
  child.exitCode = 0;
  stopRaceChild(child);
  assert.deepEqual(signals, ['SIGKILL']);
});

test('yes and No at the same moment in two tabs never both win, and the page of the loser says what happened', async t => {
  const w = await releaseWorld(t), buyer = await w.linkBuyer();
  await t.test('No against the Agreement signature', async () => {
    await w.nextPrepare(buyer); // opens the buyer's session
    const signed = await openPurchase(w, buyer, { signed: false });
    await assert.rejects(sign(w, signed));
    assert.ok(w.stored(buyer, signed).state.protocol.signatures, 'the client saved the signature before the seller step failed');
    const saved = await w.saved(), refused = await decline(w, signed, 'start');
    assert.deepEqual([refused.status, refused.ended], ['agreement_pending', { state: 'already-started', text: STARTED }]);
    assert.equal(await w.saved(), saved);

    for (const yesFirst of [true, false]) {
      const purchase = await openPurchase(w, buyer, { signed: false }), yes = () => sign(w, purchase), sayNo = () => decline(w, purchase, 'start');
      const settled = await Promise.allSettled(yesFirst ? [yes(), sayNo()] : [sayNo(), yes()]), no = settled[yesFirst ? 1 : 0].value;
      const { status, state: { protocol } } = w.stored(buyer, purchase), won = protocol.signatures !== undefined;
      assert.deepEqual([no.ended.state, status], won ? ['already-started', 'agreement_pending'] : ['ended', 'cancelled']);
    }
  });

  await t.test('No against the fetch, in two processes over one database file', async ({ signal }) => {
    const child = fork(new URL('./helpers/decline-race-child.mjs', import.meta.url), [w.h.config.databasePath]);
    const exit = once(child, 'exit');
    const ask = async message => {
      const answer = once(child, 'message', { signal });
      child.send(message);
      return Promise.race([answer.then(([reply]) => reply), exit.then(([code, reason]) => assert.fail(`Child exited with ${reason ?? code}`))]);
    };
    // `order` is the side that goes first, whose saved result starts the other one, or the milliseconds No starts ahead of the fetch.
    async function race(purchase, order) {
      assert.deepEqual(await ask({ bind: { operationId: purchase.operationId, accountId: buyer.accountId, wallet: buyer.wallet } }), { bound: true });
      let ending, answer;
      if (order === 'No') {
        ending = endOf(w, buyer, purchase);
        assert.equal(w.stored(buyer, purchase).status, 'cancelled', 'No is saved before the fetch starts');
        answer = ask({ claimAt: 0 });
      } else if (order === 'fetch') {
        answer = ask({ claimAt: 0 });
        await answer;
        ending = endOf(w, buyer, purchase);
      } else {
        const claimAt = performance.timeOrigin + performance.now() + 15;
        answer = ask({ claimAt });
        while (performance.timeOrigin + performance.now() < claimAt - order) { /* both sides start on the same moment */ }
        ending = endOf(w, buyer, purchase);
      }
      const [{ ended, walletRelease }, fetched] = await Promise.all([ending, answer]);
      const won = fetched.state === 'claimed';
      assert.deepEqual([fetched.bytes, ended.state, w.stored(buyer, purchase).status, w.delivered(purchase).state],
        won ? [true, 'already-started', 'agreement_pending', 'claimed'] : [false, 'ended', 'cancelled', 'issued']);
      return { won, walletRelease };
    }
    const wins = [], rounds = 40;
    try {
      for (let round = 0; round < rounds; round += 1) {
        const purchase = await openPurchase(w, buyer);
        await storeRequest(w, buyer, purchase);
        // The first round lets No go first and the last one the fetch; the others start within 2 ms of each other.
        wins.push((await race(purchase, round === 0 ? 'No' : round === rounds - 1 ? 'fetch' : (round % 9 - 4) / 2)).won);
      }
      assert.deepEqual([wins[0], wins.at(-1)], [false, true]);
      const planned = await strandedAgreement(w, buyer, { read: null }), { won, walletRelease } = await race(planned, 0);
      if (won) assert.deepEqual([(await decline(w, planned, 'agreement')).ended, await stageOf(planned)], [{ state: 'already-started', text: FETCHED }, 'handoff-issued']);
      else assert.deepEqual([walletRelease, await stageOf(planned)], [released('free', planned), 'denied-unsigned']);
    } finally {
      stopRaceChild(child);
      await exit;
    }
    t.diagnostic(`the fetch won ${wins.filter(Boolean).length} of ${rounds} rounds`);
  });
});

test('a stop right after No is finished by the next page read or the next prepare', async t => {
  const w = await releaseWorld(t), buyer = await w.linkBuyer();
  const steps = { page: async purchase => (await post(w, purchase, 'view')).walletRelease, prepare: () => w.nextPrepare(buyer) };
  for (const restart of [false, true]) {
    for (const [name, step] of Object.entries(steps)) {
      const purchase = await strandedAgreement(w, buyer);
      w.faults.retire = stopAfterEnd;
      const stopped = await decline(w, purchase, 'agreement');
      assert.deepEqual([stopped.status, stopped.ended.state, stopped.walletRelease], ['cancelled', 'ended', released('uncertain', purchase)]);
      assert.ok(stopped.ended.text.startsWith(NO_TRANSACTION) && stopped.ended.text.includes(purchase.operationId), 'the page says that the release is not finished');
      assert.equal(await stageOf(purchase), 'prepared');
      if (restart) await w.restart();
      w.faults.retire = null;
      assert.deepEqual(await step(purchase), released('free', purchase), `${name}, restart ${restart}`);
      assert.equal(await stageOf(purchase), 'denied-unsigned');
    }
  }

  await t.test('an end whose event cannot be saved changes nothing, and No after a restart still ends the open purchase', async () => {
    const purchase = await strandedAgreement(w, buyer, { read: null }), saved = await w.saved();
    w.h.app.db.exec("CREATE TRIGGER TEST_unsaved BEFORE INSERT ON operation_events BEGIN SELECT RAISE(ABORT, 'TEST the save failed'); END");
    const failed = await decline(w, purchase, 'agreement');
    w.h.app.db.exec('DROP TRIGGER TEST_unsaved');
    assert.deepEqual([failed.http, failed.message, failed.ended], [500, 'internal error', undefined]);
    assert.equal(await w.saved(), saved);
    await w.restart();
    const { status, ended, walletRelease } = await decline(w, purchase, 'agreement');
    assert.deepEqual([status, ended, walletRelease], ['cancelled', { state: 'ended', text: NO_TRANSACTION }, released('free', purchase)]);
  });
});

test('an Agreement page that ran out before the fetch ends and frees the wallet without a click, and one that ran out after the fetch stays locked', async t => {
  const w = await releaseWorld(t, { settings: { intentApproval: 'on' } }), buyer = await w.linkBuyer(), shown = await strandedAgreement(w, buyer);
  const saved = await w.saved();
  w.clock.at = shown.expiresAt - 1;
  const early = await post(w, shown, 'view');
  assert.deepEqual([early.status, early.ended, early.walletRelease], ['agreement_pending', undefined, undefined]);
  assert.equal(await w.saved(), saved, 'one millisecond before its end the page changes nothing');
  w.clock.at = shown.expiresAt;
  const late = await post(w, shown, 'view');
  assert.deepEqual([late.status, late.ended, late.walletRelease], ['expired', { state: 'ended', text: NO_TRANSACTION }, released('free', shown)]);
  assert.equal(await stageOf(shown), 'denied-unsigned');

  for (const step of [purchase => post(w, purchase, 'intent/start', { address: buyer.wallet }), () => w.nextPrepare(buyer)]) {
    w.clock.at += 1000;
    const purchase = await strandedAgreement(w, buyer, { expiresAt: w.clock.at + PAST });
    await step(purchase);
    assert.deepEqual([w.stored(buyer, purchase).status, await stageOf(purchase)], ['expired', 'denied-unsigned']);
  }

  w.clock.at += 1000;
  const fetched = await strandedAgreement(w, buyer, { read: null, expiresAt: w.clock.at + 60_000 });
  fetchWithGrant(w, buyer, fetched);
  const before = await w.saved();
  w.clock.at = fetched.expiresAt;
  const locked = await post(w, fetched, 'view');
  assert.deepEqual([locked.http, locked.ended], [200, { state: 'already-started', text: FETCHED }]);
  assert.equal(await w.saved(), before);
  assert.deepEqual(await w.nextPrepare(buyer), released('may-have-been-sent', fetched));
});

test('a stop file that appears while a pass ends older purchases leaves the next one as it was, and a later pass ends it', async t => {
  let afterRetire = null;
  const base = { ...installedClient, createPurchaseService(options) {
    const service = installedClient.createPurchaseService(options);
    return { ...service, async retireUnsentAgreementPlan(args) { try { return await service.retireUnsentAgreementPlan(args); } finally { afterRetire?.(args); } } };
  } };
  const w = await releaseWorld(t, { base, settings: { intentApproval: 'on' } }), { db } = w.h.app, kill = join(w.h.config.dataDir, 'KILL');
  const text = ({ operationId }) => JSON.stringify(['operations', 'purchase_session_recovery'].map(table => db.prepare(`SELECT * FROM ${table} WHERE ${table === 'operations' ? 'id' : 'operation_id'} = ?`).get(operationId)));
  const past = { expiresAt: Date.now() + PAST };
  t.afterEach(() => { afterRetire = null; rmSync(kill, { force: true }); });
  for (const [route, open] of [['view', true], ['intent/start', true], ['view', false], ['intent/start', false]]) await t.test(`${route}, the older purchase is ${open ? 'open' : 'ended'}`, async () => {
    // The newer purchase asked for the wallet last and made no plan, so the pass goes on to the older one, which holds the wallet.
    const buyer = await w.linkBuyer(), base = Date.now(), order = await openPurchase(w, buyer, past);
    w.clock.at = base + 1000;
    const newer = await strandedAgreement(w, buyer, { read: 'plan', ...past });
    w.clock.at = base;
    const older = await strandedAgreement(w, buyer, { purchase: order });
    w.clock.at = null;
    if (!open) w.end(buyer, older, 'cancelled');
    const before = text(older), row = w.row(older), asked = w.asked.length;
    assert.ok(row, 'the older purchase was saved with its recovery row');
    afterRetire = ({ operationId }) => { if (operationId === newer.operationId) writeFileSync(kill, ''); };
    const answer = await post(w, newer, route, route === 'view' ? {} : { address: buyer.wallet, buyerClick: true });
    afterRetire = null;
    assert.deepEqual(w.asked.slice(asked), [newer.operationId], 'the client is not asked about the older purchase');
    assert.equal(w.stored(buyer, newer).status, 'expired', 'the write before the stop stays');
    assert.deepEqual([w.stored(buyer, older).status, w.row(older), text(older) === before, await stageOf(older)], [open ? 'agreement_pending' : 'cancelled', row, true, 'prepared'], 'the older purchase stays as it was');
    if (route === 'view') assert.deepEqual([answer.http, answer.status, answer.walletRelease], [200, 'expired', released('try-again', older)], 'the read answers, and says that the wallet is not free yet');
    else assert.deepEqual([answer.http, answer.error], [409, 'writes_stopped']);

    rmSync(kill, { force: true });
    assert.deepEqual(await w.nextPrepare(buyer), released('free', older));
    assert.deepEqual([w.stored(buyer, older).status, await stageOf(older)], [open ? 'expired' : 'cancelled', 'denied-unsigned']);
  });
});

test('a page that ran out shows one outcome: its end when nobody fetched the stored request, and only the unknown outcome when request() refused before storing one; a row delete is refused', async t => {
  const w = await releaseWorld(t), { db } = w.h.app;
  for (const [name, refuseRequest, expected] of [['nobody fetched the stored request', false, ['expired', undefined, { state: 'ended', text: NO_TRANSACTION }]],
    ['the mark was saved and request() refused before storing a row', true, ['agreement_pending', true, { state: 'record-unreadable', text: UNREADABLE }]]]) await t.test(name, async () => {
    const buyer = await w.linkBuyer();
    const purchase = await strandedAgreement(w, buyer, { read: null,
      beforeRequest: refuseRequest ? p => { w.clock.at = Date.parse(w.stored(buyer, p).handoffExpiresAt); } : undefined });
    w.clock.at = null;
    const { operationId } = purchase;
    // The client marks the purchase before it gives the request to the server.
    db.prepare("UPDATE operations SET state = json_set(state, '$.protocol.walletAnchorClaimed', json('true')), expires_at = ? WHERE id = ?").run(new Date(Date.now() + PAST).toISOString(), operationId);
    assert.equal(w.stored(buyer, purchase).state.protocol.walletAnchorClaimed, true);
    if (refuseRequest) {
      assert.equal(w.delivered(purchase), undefined, 'request() refused before storing a row');
    } else {
      w.h.app.services.ops.record(operationId, 'protocol_wallet_anchor_claimed', { requestHash: w.delivered(purchase).request_hash });
      assert.throws(() => db.prepare('DELETE FROM agreement_create_deliveries WHERE operation_id = ?').run(operationId), /agreement_create_deliveries/);
      assert.ok(w.delivered(purchase), 'the database refused the delete and kept the row');
    }
    const beforeSave = await toolRaw(w.h, buyer.user, 'get_account_status', {});
    assert.equal(beforeSave.structuredContent.purchases.find(row => row.operationId === operationId).status, expected[0], 'get_account_status shows the same status before the expiry is saved');
    for (const read of ['the first read', 'after the end is saved']) {
      const page = await post(w, purchase, 'view');
      assert.deepEqual([page.status, page.evidence.outcomeUnknown, page.ended], expected, read);
      assert.equal(JSON.stringify(page).includes('It is not known whether'), refuseRequest, read);
    }
  });
});

test('a fetched or unreadable delivery record ends nothing, frees nothing and says what the buyer can do', async t => {
  const w = await releaseWorld(t), buyer = await w.linkBuyer(), { delivery } = w.h.app.services.switchOn;
  const change = sql => ({ operationId }) => w.h.app.db.prepare(`UPDATE agreement_create_deliveries SET ${sql} WHERE operation_id = ?`).run(operationId);
  const records = { 'a fetched request': [FETCHED, 'already-started', purchase => fetchWithGrant(w, buyer, purchase)],
    'a claimed request without its grant': [UNREADABLE, 'record-unreadable', purchase => fetchRequest(w, buyer, purchase)],
    'bytes that do not match their hash': [UNREADABLE, 'record-unreadable', change(`request_hash = '${'ab'.repeat(32)}'`)],
    'the row of another account': [UNREADABLE, 'record-unreadable', change("account_id = 'acct-other'")],
    'a read that throws': [UNREADABLE, 'record-unreadable', () => t.mock.method(delivery, 'releaseRecord', () => { throw new Error('TEST read failed'); })] };
  for (const [name, [text, state, spoil]] of Object.entries(records)) {
    const purchase = await openPurchase(w, buyer);
    await storeRequest(w, buyer, purchase);
    spoil(purchase);
    const before = await w.saved(), answers = [await decline(w, purchase, 'start'), await decline(w, purchase, 'agreement')];
    w.clock.at = purchase.expiresAt;
    answers.push(await post(w, purchase, 'view'));
    w.clock.at = null;
    for (const answer of answers) assert.deepEqual([answer.http, answer.ended, answer.walletRelease], [200, { state, text }, undefined], name);
    assert.equal(await w.saved(), before, name);
  }
});

test('a pending purchase whose payment lane is not unsigned, or cannot be read, is not ended', async t => {
  const w = await releaseWorld(t), buyer = await w.linkBuyer(), { db, services: { ops, switchOn: { delivery } } } = w.h.app, stored = async () => {
    const purchase = await openPurchase(w, buyer);
    await storeRequest(w, buyer, purchase);
    return purchase;
  };
  // A saved payment without a grant or a mark: nobody can tell whether a page got it.
  const saved = await stored(), signedLane = createSignedLaneReader({ db });
  db.prepare(`INSERT INTO write_coordinates (operation_id, kind, network, from_address, nonce_fence, expected_nonce, target, amount_os, payload, payload_hash, saved_at)
    VALUES (?, 'dem-transfer', 'demos-testnet', ?, 0, 1, ?, '1', '{}', ?, 'now')`).run(saved.operationId, buyer.wallet, '0x' + '7'.repeat(64), 'ab'.repeat(32));
  assert.equal(signedLane({ operationId: saved.operationId, kind: 'pay' }), 'unknown');
  const before = await w.saved(), answers = [await decline(w, saved, 'start'), await decline(w, saved, 'agreement')];
  w.clock.at = saved.expiresAt;
  answers.push(await post(w, saved, 'view'));
  w.clock.at = null;
  for (const answer of answers) assert.deepEqual([answer.http, answer.ended, answer.walletRelease], [200, { state: 'record-unreadable', text: UNREADABLE }, undefined]);
  assert.equal(await w.saved(), before);

  const unread = await stored(), rows = await w.saved(), end = (lane, why) => endAgreement({ db, ops, delivery, signedLane: lane, accountId: buyer.accountId, operationId: unread.operationId, why, now: Date.now });
  for (const [name, lane] of Object.entries({ 'a reader that throws': () => { throw new Error('TEST read failed'); }, signed: () => 'signed', unknown: () => 'unknown', 'no answer': () => undefined })) {
    for (const why of ['start', 'agreement', 'expired', 'withdrawn']) assert.deepEqual(end(lane, why), { state: 'record-unreadable', page: 'agreement' }, `${name} (${why})`);
    assert.equal(await w.saved(), rows, name);
  }
  assert.equal(end(signedLane, 'agreement').state, 'ended', 'the same purchase ends once its lane reads unsigned');
});

test('a purchase whose request a wallet fetched is never called expired, also after the client saved the expiry and after a restart', async t => {
  const w = await releaseWorld(t), buyer = await w.linkBuyer(), told = id => `Do not start or pay it a second time. Keep your order number: ${id}.`;
  async function runOut(fetch) {
    const purchase = await openPurchase(w, buyer);
    await storeRequest(w, buyer, purchase);
    if (fetch) assert.equal(fetchWithGrant(w, buyer, purchase).delivery.state, 'claimed');
    w.h.app.db.prepare('UPDATE operations SET expires_at = ? WHERE id = ?').run(new Date(Date.now() + PAST).toISOString(), purchase.operationId);
    return purchase;
  }
  const { fetched, control } = { fetched: await runOut(true), control: await runOut(false) };
  async function read(purchase, page) {
    const { operationId } = purchase, chat = await toolRaw(w.h, buyer.user, 'get_purchase_status', { operationId }), account = await toolRaw(w.h, buyer.user, 'get_account_status', {});
    return { statuses: [page.status, chat.structuredContent.status, account.structuredContent.purchases.find(row => row.operationId === operationId).status],
      texts: [page.evidence.next, chat.structuredContent.next, chat.structuredContent.protocol.next, chat.content.map(part => part.text).join('\n')],
      unknown: page.evidence.outcomeUnknown, canDecline: page.canDecline, approvalUrl: chat.structuredContent.approvalUrl };
  }
  async function check(step, page) {
    const { statuses, texts, unknown, canDecline, approvalUrl } = await read(fetched, page);
    assert.deepEqual([statuses, unknown, canDecline, approvalUrl], [Array(3).fill('agreement_pending'), true, undefined, null], step);
    for (const text of texts) assert.ok(text.includes(told(fetched.operationId)) && !/expired|new purchase|new wallet/i.test(text), `${step}: ${text}`);
    assert.doesNotMatch(JSON.stringify(page), /new wallet/i, `${step}: an unknown outcome never sends the buyer to another wallet`);
  }
  // The same order asked for once more in the chat finds this purchase, and the answer offers nothing to approve.
  const order = { ...w.prepareArgs(buyer) }, { db } = w.h.app, id = fetched.operationId;
  delete order.accountId;
  delete order.idempotencyKey;
  db.prepare('UPDATE operations SET request_hash = ? WHERE id = ?').run(sha256Hex(canonicalize({ ...order, wallet: buyer.wallet })), id);
  const { key } = db.prepare('SELECT idempotency_key AS key FROM operations WHERE id = ?').get(id);
  await check('before the expiry is saved', await post(w, fetched, 'view'));
  await check('the answer to a late No', await decline(w, fetched, 'agreement'));
  assert.equal(w.stored(buyer, fetched).status, 'agreement_pending');

  const { content, structuredContent: again } = await toolRaw(w.h, buyer.user, 'prepare_purchase', { ...order, idempotencyKey: key }), text = content.map(part => part.text).join('\n');
  assert.deepEqual([again?.operationId, again?.created, again?.status, again?.approvalUrl], [id, false, 'agreement_pending', null], text);
  assert.ok(text.startsWith(`Existing purchase ${id}: The time to approve this purchase is over.`) && text.includes(told(id)), text);
  assert.doesNotMatch(text, /expired|nothing signed|not paid|review and sign|new wallet/i);
  assert.equal(w.stored(buyer, fetched).status, 'expired', 'the client saved the expiry');
  await check('after the expiry is saved', await post(w, fetched, 'view'));
  await w.restart();
  await check('after a restart', await post(w, fetched, 'view'));
  assert.deepEqual((await post(w, fetched, 'view')).ended, { state: 'already-started', text: FETCHED });

  const { statuses, texts, unknown } = await read(control, await post(w, control, 'view'));
  assert.deepEqual([statuses.slice(0, 2), unknown], [['expired', 'expired'], undefined], 'nobody fetched this one');
  for (const text of texts) assert.ok(!text?.includes('It is not known whether'), text);
});

test('after a restart only a proven unfetched request frees a declined, expired or rejected purchase', async t => {
  const w = await releaseWorld(t), buyer = await w.linkBuyer(), { accountId, wallet } = buyer;
  const others = PURCHASE_SERVICE_ACTIVE.filter(name => !['prepare', 'retireUnsentAgreementPlan'].includes(name));
  async function onlyReleased({ operationId, token }) {
    for (const name of others) await assert.rejects(w.h.app.services.purchases[name]({ operationId, token }), { code: 'recovery_held' }, name);
  }
  const reserve = (purchase, change = {}) => w.h.app.services.switchOn.reserveEffectIds({ operationId: purchase.operationId, accountId, wallet, effect: 'retireUnsentAgreementPlan', ...change });
  const link = value => w.h.app.db.prepare('UPDATE wallets SET link_challenge_id = ? WHERE address = ?').run(value, wallet);

  for (const status of ['cancelled', 'expired', 'agreement_rejected']) {
    // The purchase ends between the client's handoff mark and the wallet's request, so the delivery saves none.
    const heldBuyer = await w.linkBuyer();
    const missing = await strandedAgreement(w, heldBuyer, { read: null, beforeRequest: purchase => w.end(heldBuyer, purchase, status) });
    assert.equal(w.delivered(missing), undefined);
    await w.restart();
    await onlyReleased(missing);
    const row = w.row(missing);
    assert.deepEqual(await w.nextPrepare(heldBuyer), released('record-unreadable', missing), `${status}, no request`);
    assert.equal(await stageOf(missing), 'handoff-issued', 'a missing row cannot prove that the request was never fetched');
    assert.deepEqual(w.row(missing), row, 'the recovery row is read and not written');
    const issued = await strandedAgreement(w, buyer, { read: null });
    w.end(buyer, issued, status);
    await w.restart();
    await onlyReleased(issued);
    assert.deepEqual(await w.nextPrepare(buyer), released('free', issued), `${status}, an unfetched request`);
  }
  const unsaved = await strandedAgreement(w, buyer, { read: null, expiresAt: Date.now() + PAST });
  await w.restart();
  await onlyReleased(unsaved);
  assert.deepEqual(await w.nextPrepare(buyer), released('free', unsaved), 'ran out before the restart');

  await t.test('a changed link alone does not stop the release, and every other change does', async () => {
    const linked = w.h.app.db.prepare('SELECT link_challenge_id AS id FROM wallets WHERE address = ?').get(wallet).id;
    const other = 'TEST-another-link';
    const purchase = await strandedAgreement(w, buyer);
    w.end(buyer, purchase, 'cancelled');
    await w.restart();
    assert.throws(() => reserve(purchase, { accountId: 'acct-other' }), { code: 'recovery_account_changed' });
    assert.throws(() => reserve(purchase, { wallet: '0x' + 'cd'.repeat(32) }), { code: 'recovery_wallet_changed' });
    const { startup_binding_digest: digest, ...row } = w.row(purchase), names = Object.keys(row);
    const rebind = value => {
      w.h.app.db.prepare('DELETE FROM purchase_session_recovery WHERE operation_id = ?').run(purchase.operationId);
      w.h.app.db.prepare(`INSERT INTO purchase_session_recovery (${names.join(', ')}, startup_binding_digest) VALUES (${names.map(() => '?').join(', ')}, ?)`).run(...Object.values(row), value);
    };
    rebind('TEST another startup binding');
    await assert.rejects(w.retire(buyer, purchase), { code: 'recovery_binding_changed' });
    rebind(digest);

    link(other);
    for (const effect of others) assert.throws(() => reserve(purchase, { effect }), { code: 'recovery_generation_changed' }, effect);
    const saved = JSON.stringify(w.row(purchase));
    w.h.app.services.coordinates.save({ operationId: purchase.operationId, kind: 'dem-transfer', network: 'demos-testnet', from: wallet, nonceFence: 0, expectedNonce: 1, target: '0x' + 'cd'.repeat(32), amountOs: '1', payload: { amount: '1' } });
    await assert.rejects(w.retire(buyer, purchase), { code: 'recovery_generation_changed' }, 'a payment was handed out');
    w.h.app.db.prepare('DELETE FROM write_coordinates WHERE operation_id = ?').run(purchase.operationId);
    assert.deepEqual(await w.retire(buyer, purchase), { retired: true });
    assert.equal(JSON.stringify(w.row(purchase)), saved);
    link(linked);

    const unread = await openPurchase(w, buyer);
    await storeRequest(w, buyer, unread);
    w.h.app.db.prepare("UPDATE agreement_create_deliveries SET request_bytes = x'7b' WHERE operation_id = ?").run(unread.operationId);
    const claimed = await strandedAgreement(w, buyer, { read: null });
    fetchRequest(w, buyer, claimed);
    for (const held of [unread, claimed]) w.end(buyer, held, 'cancelled');
    await w.restart();
    for (const held of [unread, claimed]) {
      await assert.rejects(w.retire(buyer, held), { code: 'recovery_held' });
      await onlyReleased(held);
      link(other);
      assert.throws(() => reserve(held), { code: 'recovery_generation_changed' });
      link(linked);
    }
  });
});
