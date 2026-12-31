// Freeing a wallet whose planned Agreement CREATE never reached it: the release behind the buyer's own cancel and prepare,
// over the enabled app, the installed client and its real wallet journal.
import { test } from 'node:test';
import { separateConnections } from './fixtures/purchase-record.mjs';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { WALLET_RELEASE_STATES, deliveryOpenText, outcomeUnknownText, purchaseEndedText, walletReleaseText } from '../src/sdk/purchase-refusals.mjs';

separateConnections();

const { fetchedPurchase } = await import('./helpers/spent-request.mjs');
const { toolRaw } = await import('./helpers/flows.mjs');
const { PURCHASE_LIMITS } = await import('../src/config.mjs');
const { PURCHASE_SERVICE_ACTIVE } = await import('../src/sdk/activation-seams.mjs');
const { releaseUnsentAgreement, walletHolder } = await import('../src/sdk/unsent-agreement.mjs');
const { ANCHOR_NOT_ISSUED, openPurchase, releaseWorld, storeRequest, strandedAgreement, wireCounts } = await import('./helpers/stranded-agreement.mjs');
const { NODE_ORIGIN, postJson, saveRow } = await import('./helpers/switch-on-world.mjs');
const { OTHER_ORIGIN } = await import('./helpers/node-change-world.mjs');
const { paidPurchase, until } = await import('./helpers/paid-readback-world.mjs');

const PAST = -1;
const released = (state, { operationId }) => ({ state, purchaseId: operationId });
const stageOf = async purchase => (await purchase.plan())?.stage;
const lockOf = ({ operationId }) => `plugin/agreement/${operationId}`;
const tryAgain = ({ operationId }) => `Freeing the wallet from purchase ${operationId} was not started. Ask again shortly.`;

test('cancelling a purchase whose Agreement never reached the wallet frees the wallet, and the next purchase plans its Agreement', async t => {
  const w = await releaseWorld(t), buyer = await w.linkBuyer(), stranded = await strandedAgreement(w, buyer), before = wireCounts(w);
  const { cancelled, walletRelease } = await w.cancel(buyer, stranded);
  assert.deepEqual([cancelled, walletRelease], [true, released('free', stranded)]);
  assert.deepEqual(wireCounts(w), before, 'the release asks no wallet and no seller and writes nothing to the node');
  assert.equal(await stageOf(stranded), 'denied-unsigned');
  // Without the release the client refuses this plan as wallet-fenced.
  assert.equal(await stageOf(await strandedAgreement(w, buyer, { read: null })), 'handoff-issued');
});

test('a purchase that expired while nobody looked and a rejected one are freed by the next prepare when their Agreement never reached the wallet, and a purchase refused wallet-fenced is not taken for the one that holds the wallet', async t => {
  const w = await releaseWorld(t), buyer = await w.linkBuyer();
  const elapsed = await strandedAgreement(w, buyer, { expiresAt: Date.now() + PAST }), fenced = await strandedAgreement(w, buyer, { fenced: true });
  w.end(buyer, fenced, 'cancelled');
  assert.equal(w.stored(buyer, elapsed).status, 'agreement_pending');
  await (await w.openJournal()).withWalletLock(lockOf(elapsed), async () => assert.deepEqual(await w.nextPrepare(buyer), released('try-again', elapsed), 'the holder is named, not the purchase it stopped'));
  await (await w.openJournal()).withWalletLock(lockOf(fenced), async () => assert.deepEqual(await w.nextPrepare(buyer), released('free', elapsed), 'the purchase it stopped is not asked at all'));
  assert.equal(w.stored(buyer, elapsed).status, 'expired');
  assert.deepEqual(w.events(elapsed, 'expired').map(({ data }) => data), [{ reason: 'approval window elapsed' }]);

  await t.test('a terminal recovery row lets the release through and nothing else', async () => {
    for (const status of ['expired', 'agreement_rejected']) {
      const ended = await strandedAgreement(w, buyer), { operationId, token } = ended;
      w.end(buyer, ended, status);
      await Promise.resolve();
      const row = w.row(ended);
      assert.equal(row.state, 'terminal');
      for (const name of PURCHASE_SERVICE_ACTIVE.filter(name => !['prepare', 'retireUnsentAgreementPlan'].includes(name))) {
        await assert.rejects(w.h.app.services.purchases[name]({ operationId, token }), ({ code, details }) => code === 'recovery_held' && details.cause === 'terminal', name);
      }
      assert.deepEqual(await w.nextPrepare(buyer), released('free', ended));
      assert.equal(await stageOf(ended), 'denied-unsigned');
      assert.deepEqual(w.row(ended), row, 'the recovery row is read and not written');
    }
  });

  await t.test("the buyer's own cancel of a purchase that ran out reports invalid_state and frees the wallet", async () => {
    const ended = await strandedAgreement(w, buyer, { expiresAt: Date.now() + PAST });
    await assert.rejects(w.cancel(buyer, ended), { code: 'invalid_state' });
    assert.equal(w.stored(buyer, ended).status, 'expired');
    assert.equal(await stageOf(ended), 'denied-unsigned');
  });

  await t.test('a rejected purchase is freed after a restart', async () => {
    const rejected = await strandedAgreement(w, buyer);
    w.end(buyer, rejected, 'agreement_rejected');
    await w.restart();
    assert.deepEqual(await w.nextPrepare(buyer), released('free', rejected));
    assert.equal(await stageOf(rejected), 'denied-unsigned');
  });
});

test('no sentence about a wallet that stays locked sends the buyer to another wallet', () => {
  const ended = ['already-started', 'record-unreadable'].flatMap(state => ['start', 'agreement'].map(page => purchaseEndedText({ state, page })));
  const keptStates = WALLET_RELEASE_STATES.filter(state => state !== 'free');
  const kept = keptStates.map(state => walletReleaseText({ state, purchaseId: 'pur_TEST' }));
  assert.deepEqual(keptStates, [
    'may-have-been-sent', 'stays-locked', 'fetched-not-freed', 'claim-not-freed',
    'record-unreadable', 'cannot-be-proven', 'held-by-another', 'binding-changed', 'try-again', 'uncertain',
  ]);
  assert.equal(walletReleaseText({ state: 'claim-not-freed', purchaseId: 'pur_TEST' }),
    'The saved claim of purchase pur_TEST can no longer be recorded, but this version of the server cannot free the wallet from it yet, so this wallet stays locked.');
  for (const text of [...ended, purchaseEndedText({ state: 'already-started', page: 'agreement', provable: true }), ...kept]) assert.doesNotMatch(text, /(?:new|another|different) wallet/i);
});

test('a cancel from the chat of a purchase that ran out says what is not known only when a wallet fetched its request', async t => {
  const w = await releaseWorld(t, { settings: { intentApproval: 'on' } }), buyer = await w.linkBuyer(), runOut = ({ operationId }) => w.h.app.db.prepare('UPDATE operations SET expires_at = ? WHERE id = ?').run(new Date(Date.now() + PAST).toISOString(), operationId);
  const cancel = async ({ operationId }) => {
    const { isError, content, structuredContent } = await toolRaw(w.h, buyer.user, 'cancel_wallet_handoff', { operationId });
    return { isError: isError === true, text: content.map(part => part.text).join('\n'), answer: structuredContent };
  };
  const unfetched = await strandedAgreement(w, buyer);
  runOut(unfetched);
  const refused = await cancel(unfetched);
  assert.equal(refused.isError, true);
  assert.doesNotMatch(refused.text, /It is not known whether/);

  const fetched = await fetchedPurchase(w, buyer);
  assert.equal(fetched.claim.delivery.state, 'claimed');
  runOut(fetched);
  const before = wireCounts(w);
  assert.deepEqual(await cancel(fetched), { isError: false, text: `Not cancelled: ${outcomeUnknownText(fetched.operationId, true, { request: 'fetched', chat: true, provable: true })}`,
    answer: { operationId: fetched.operationId, status: 'agreement_pending', cancelled: false } });
  assert.deepEqual(wireCounts(w), before);
  assert.equal(w.stored(buyer, fetched).status, 'expired');
  assert.equal(await stageOf(fetched), 'handoff-issued', 'the wallet stays held');
});

test('an Agreement that was handed to the wallet stays locked, and cancel and prepare name that purchase', async t => {
  const w = await releaseWorld(t, { settings: { intentApproval: 'on' } }), buyer = await w.linkBuyer(), fetched = await fetchedPurchase(w, buyer);
  const named = ({ release, text }, state, purchase, sentence) => {
    assert.deepEqual(release, released(state, purchase));
    assert.ok(text.includes(sentence(purchase.operationId)), text);
    assert.match(text, /this wallet stays locked/);
    assert.doesNotMatch(text, /new wallet/i);
  };
  const maySent = id => `Purchase ${id} may already have reached the wallet`;
  assert.equal(fetched.claim.delivery.state, 'claimed');
  const asked = w.asked.length;
  named(await w.cancelTool(buyer, fetched), 'may-have-been-sent', fetched, maySent);
  named(await w.prepareTool(buyer), 'may-have-been-sent', fetched, maySent);
  await w.restart();
  named(await w.prepareTool(buyer), 'stays-locked', fetched, maySent);
  assert.equal(await stageOf(fetched), 'handoff-issued');
  assert.equal(w.asked.length, asked, 'the client is not asked about a request the wallet fetched');

  // Its CREATE is verified, so the client has freed the wallet itself and a warning would never end.
  w.h.app.db.prepare("UPDATE operations SET state = json_set(state, '$.protocol.agreement', json('{\"hash\":\"TEST\"}')) WHERE id = ?").run(fetched.operationId);
  assert.equal(await w.nextPrepare(buyer), undefined);

  await t.test('an open purchase whose Agreement is already on the chain stops the walk before older ended purchases', async () => {
    const walker = await w.linkBuyer(), older = await strandedAgreement(w, walker);
    w.end(walker, older, 'cancelled');
    const anchored = await strandedAgreement(w, walker, { read: 'plan' });
    w.h.app.db.prepare("UPDATE operations SET status = 'awaiting_approval', state = json_set(state, '$.protocol.agreement', json('{\"hash\":\"TEST\"}')) WHERE id = ?").run(anchored.operationId);
    const seen = w.asked.length;
    await assert.rejects(w.nextPrepare(walker), /1 unpaid purchase/);
    assert.deepEqual(w.asked.slice(seen), []);
    assert.equal(await stageOf(older), 'prepared');
  });

  await t.test('a newer purchase that made no plan does not hide the older one that holds the wallet', async () => {
    // The first pair asks five seconds in the past, so that both come before the second pair however fast this runs.
    const other = await w.linkBuyer(), base = Date.now() - 5000, order = await openPurchase(w, other, { expiresAt: base + PAST });
    w.clock.at = base + 1000;
    const newer = await strandedAgreement(w, other, { read: 'plan' });
    w.clock.at = base;
    const older = await strandedAgreement(w, other, { purchase: order }), seen = w.asked.length;
    w.clock.at = null;
    w.end(other, newer, 'cancelled');
    assert.deepEqual(await w.nextPrepare(other), released('free', older));
    assert.deepEqual(w.asked.slice(seen), [newer.operationId, older.operationId]);
    assert.equal(await stageOf(older), 'denied-unsigned');

    const secondBase = Date.now(), second = await openPurchase(w, other, { expiresAt: secondBase + PAST });
    w.clock.at = secondBase + 1000;
    const unread = await strandedAgreement(w, other, { read: 'plan' });
    await storeRequest(w, other, unread);
    w.h.app.db.prepare("UPDATE agreement_create_deliveries SET request_bytes = x'7b' WHERE operation_id = ?").run(unread.operationId);
    w.clock.at = secondBase;
    const behind = await strandedAgreement(w, other, { purchase: second }), before = w.asked.length;
    w.clock.at = null;
    w.end(other, unread, 'cancelled');
    // The release goes through the gate like every purchase action, so without its row it is refused, frees nothing and writes no row.
    w.h.app.db.prepare('DELETE FROM purchase_session_recovery WHERE operation_id = ?').run(behind.operationId);
    assert.deepEqual(await w.nextPrepare(other), released('uncertain', behind));
    assert.deepEqual([w.asked.slice(before), w.row(behind), await stageOf(behind)], [[], undefined, 'prepared']);
    saveRow(w.h, { operationId: behind.operationId, accountId: other.accountId, wallet: other.wallet });
    named(await w.prepareTool(other), 'record-unreadable', unread, id => `It cannot be read whether purchase ${id} reached the wallet`);
    assert.deepEqual(w.asked.slice(before), [behind.operationId], 'only the readable purchase is asked about');
    assert.equal(await stageOf(behind), 'denied-unsigned');
    assert.equal(w.row(behind)?.operation_id, behind.operationId);
  });
});

test('a saved plan without a handoff mark keeps refusing agreement_handoff_unproven, and the answer names no other wallet', async t => {
  const w = await releaseWorld(t), buyer = await w.linkBuyer(), old = await strandedAgreement(w, buyer), journal = w.h.app.services.clientJournal;
  const [key, plan] = (await w.journal()).find(([, value]) => value.jobId === old.jobId || value.artifact?.jobId === old.jobId), { handoffMark, ...unmarked } = plan;
  await journal.put(key, unmarked);
  w.end(buyer, old, 'cancelled');
  const { release, text } = await w.prepareTool(buyer);
  assert.deepEqual(release, released('cannot-be-proven', old));
  assert.ok(text.includes(`It cannot be proven that purchase ${old.operationId} was never handed out. This wallet stays locked. The owner can still move the DEM`), text);
  assert.doesNotMatch(text, /new wallet/i);
  assert.deepEqual(await old.plan(), unmarked);

  await journal.put(key, { ...unmarked, handoffMark });
  const freed = await w.prepareTool(buyer);
  assert.deepEqual(freed.release, released('free', old));
  assert.ok(!freed.text.includes(old.operationId), 'a freed wallet adds no sentence');
});

test('a saved plan needs its original verified connection across repeated releases after a node change', async t => {
  const chain = { rpcUrl: NODE_ORIGIN, network: 'demos-testnet', timeoutMs: 10_000 };
  const w = await releaseWorld(t, { settings: { chain } }), buyer = await w.linkBuyer(), old = await strandedAgreement(w, buyer);
  w.end(buyer, old, 'cancelled');
  const plan = await old.plan(), row = w.row(old);
  assert.equal(w.delivered(old), undefined);
  assert.equal(plan.stage, 'prepared');

  // Both endpoints answer from the same fixture.
  const send = globalThis.fetch;
  t.mock.method(globalThis, 'fetch', (input, init) => new URL(input instanceof Request ? input.url : input).origin === OTHER_ORIGIN ? w.node.fetch(input, init) : send(input, init));
  chain.rpcUrl = OTHER_ORIGIN;
  await w.restart();
  const { ops, purchases, switchOn, stopGuard } = w.h.app.services;
  const { delivery, signedLane, currentBindingDigest } = switchOn;
  assert.notEqual(currentBindingDigest(), row.startup_binding_digest);
  const before = await w.saved(), counts = wireCounts(w), refusals = [], answers = [];
  const originCount = w.origins.length, readCount = w.node.reads.length;
  for (let attempt = 0; attempt < 2; attempt++) {
    const release = await releaseUnsentAgreement({
      ops, delivery, signedLane, accountId: buyer.accountId, wallet: buyer.wallet, now: Date.now,
      stopped: () => stopGuard.stoppedNow(),
      act: (name, args) => purchases[name](args).catch(error => { refusals.push(error.code); throw error; }),
    });
    answers.push([release, walletReleaseText(release)]);
    assert.deepEqual(await old.plan(), plan);
    assert.deepEqual(w.row(old), row);
    assert.equal(await w.saved(), before);
    assert.deepEqual({ origins: w.origins.slice(originCount), reads: w.node.reads.slice(readCount) }, { origins: [], reads: [] });
    assert.deepEqual(wireCounts(w), counts);
  }
  assert.deepEqual(refusals, ['recovery_binding_changed', 'recovery_binding_changed']);
  const expected = [released('binding-changed', old), `This wallet stays locked for purchase ${old.operationId}. The saved plan needs its original verified connection. Repeating this check with the current settings cannot clear the plan. Nothing was paid for this purchase. Do not start a payment for it.`];
  assert.deepEqual(answers, [expected, expected]);

  // The fixture caches its first session's transport binding. Start the new buyer with the restarted session's binding.
  const fresh = await import('./helpers/stranded-agreement.mjs?after-restart');
  const other = await w.linkBuyer(), current = await fresh.strandedAgreement(w, other);
  assert.equal(w.row(current).startup_binding_digest, currentBindingDigest());
  const requests = w.origins.length, reads = w.node.reads.length, ready = wireCounts(w);
  assert.deepEqual((await w.cancel(other, current)).walletRelease, released('free', current));
  assert.equal(await stageOf(current), 'denied-unsigned');
  assert.equal(w.events(current, ANCHOR_NOT_ISSUED).length, 1);
  // The fixture's seller counter includes the second node origin. Match each request to a node read.
  const sent = w.origins.slice(requests);
  assert.deepEqual(sent, w.node.reads.slice(reads).map(() => OTHER_ORIGIN));
  assert.deepEqual(wireCounts(w), { ...ready, sellerRequests: ready.sellerRequests + sent.length });
  assert.deepEqual(await old.plan(), plan);
  assert.deepEqual(w.row(old), row);
});

test('a busy journal is told as not started, another journal fault as uncertain, and a repeat finishes the release once', async t => {
  const w = await releaseWorld(t), buyer = await w.linkBuyer(), busy = await strandedAgreement(w, buyer);
  await (await w.openJournal()).withWalletLock(lockOf(busy), async () => {
    const { cancelled, walletRelease } = await w.cancel(buyer, busy);
    assert.deepEqual([cancelled, walletRelease], [true, released('try-again', busy)]);
    assert.equal(walletReleaseText(walletRelease), tryAgain(busy));
  });
  assert.equal(await stageOf(busy), 'prepared');
  w.faults.retire = () => { throw Object.assign(new Error('TEST journal fault'), { code: 'journal-error' }); };
  const uncertain = await w.nextPrepare(buyer);
  assert.deepEqual(uncertain, released('uncertain', busy), 'the fault changes neither the purchase nor its answer');
  assert.equal(walletReleaseText(uncertain), `It is not known whether the wallet was freed from purchase ${busy.operationId}. Ask again; repeating is safe.`);
  assert.equal(await stageOf(busy), 'prepared');
  w.faults.retire = null;
  for (let repeat = 0; repeat < 2; repeat += 1) assert.deepEqual(await w.nextPrepare(buyer), released('free', busy));
  assert.equal(w.events(busy, ANCHOR_NOT_ISSUED).length, 1);

  await t.test('a stop between the saved event and the saved plan is finished by the next prepare after a restart', async () => {
    const half = await strandedAgreement(w, buyer), written = async () => [w.events(half, ANCHOR_NOT_ISSUED).length, await stageOf(half)];
    const put = t.mock.method(w.h.app.services.clientJournal, 'put', async () => { throw new Error('TEST the process stopped here'); });
    assert.deepEqual((await w.cancel(buyer, half)).walletRelease, released('uncertain', half));
    put.mock.restore();
    assert.deepEqual(await written(), [1, 'prepared']);
    await w.restart();
    assert.deepEqual(await w.nextPrepare(buyer), released('free', half));
    assert.deepEqual(await written(), [1, 'denied-unsigned']);
  });

  await t.test('cancel and prepare at the same moment write one retirement', async () => {
    const elapsed = await strandedAgreement(w, buyer, { expiresAt: Date.now() + PAST });
    const [cancelled, next] = await Promise.allSettled([w.cancel(buyer, elapsed), w.nextPrepare(buyer)]);
    assert.equal(cancelled.reason?.code, 'invalid_state');
    assert.ok(['free', 'try-again'].includes(next.value?.state), JSON.stringify(next));
    assert.equal(next.value.purchaseId, elapsed.operationId);
    assert.equal(w.events(elapsed, ANCHOR_NOT_ISSUED).length, 1);
    assert.equal(await stageOf(elapsed), 'denied-unsigned');
  });
});

test('no source file deletes, drops, renames or replaces a delivery row', () => {
  const sources = new URL('../src/', import.meta.url), TABLE = 'agreement_create_deliveries';
  const statements = [`DELETE\\s+FROM\\s+["'\`[]?${TABLE}`, `(DROP|ALTER)\\s+TABLE\\s+(IF\\s+EXISTS\\s+)?["'\`[]?${TABLE}`, `REPLACE\\s+INTO\\s+["'\`[]?${TABLE}`, '(DELETE\\s+FROM|(DROP|ALTER)\\s+TABLE|REPLACE\\s+INTO)\\s+["\'`[]?\\$\\{'];
  const removes = text => statements.some(statement => new RegExp(statement, 'i').test(text));
  for (const sql of [`DELETE FROM ${TABLE}`, `delete\n  from "${TABLE}"`, `DROP TABLE IF EXISTS ${TABLE}`, `ALTER TABLE ${TABLE} RENAME TO x`, `INSERT OR REPLACE INTO ${TABLE}`, 'DELETE FROM ${table}']) assert.ok(removes(sql), sql);
  const files = readdirSync(sources, { recursive: true }).filter(name => name.endsWith('.mjs')), texts = files.map(name => readFileSync(new URL(name, sources), 'utf8'));
  assert.ok(texts.some(text => text.includes(`CREATE TABLE IF NOT EXISTS ${TABLE}`)), 'the scan reads the file that makes the table');
  assert.deepEqual(files.filter((_name, index) => removes(texts[index])), []);
});

test('a purchase stopped because its wallet is locked names the purchase that holds the wallet', async t => {
  const w = await releaseWorld(t), buyer = await w.linkBuyer(), holder = await strandedAgreement(w, buyer), stopped = await strandedAgreement(w, buyer, { fenced: true });
  const next = async (user, { operationId }, name = 'get_purchase_status') => (await toolRaw(w.h, user, name, { operationId })).structuredContent.next;
  const holds = `No Agreement was made, because purchase ${holder.operationId} may still hold this wallet.`, unknown = 'No Agreement was made, because another purchase may still hold this wallet.';
  for (const name of ['get_purchase_status', 'verify_deal']) assert.ok((await next(buyer.user, stopped, name)).includes(holds), name);
  assert.ok(!/No Agreement was made/.test(await next(buyer.user, holder)));
  w.end(buyer, holder, 'cancelled');
  assert.ok((await next(buyer.user, stopped)).includes(holds), 'an ended holder is named too');
  await w.retire(buyer, holder);
  assert.ok((await next(buyer.user, stopped)).includes(unknown), 'neither the freed purchase nor the stopped one is named');

  await t.test('no older purchase is named past a newer one that may still hold the wallet', async () => {
    const other = await w.linkBuyer(), base = Date.now(), order = await openPurchase(w, other);
    w.clock.at = base + 1000;
    const newer = await strandedAgreement(w, other);
    w.end(other, newer, 'cancelled');
    await w.retire(other, newer);
    w.clock.at = base;
    const older = await strandedAgreement(w, other, { purchase: order });
    w.clock.at = null;
    const late = await strandedAgreement(w, other, { fenced: true }), text = await next(other.user, late);
    assert.ok(text.includes(unknown) && !text.includes(older.operationId), text);
  });
});

test('plannedPurchases and walletHolder walk by last anchor event time newest first, unanchored first on a tie, with limit 2 unpaid purchases', async t => {
  const w = await releaseWorld(t, { settings: { purchaseLimits: { ...PURCHASE_LIMITS, maxStartsPerHour: 1000, maxUnpaidPerAccount: 2, maxUnpaidPerWallet: 2 } } });
  const anchorOnChain = ({ operationId }) => w.h.app.db.prepare(
    "UPDATE operations SET status = 'awaiting_approval', state = json_set(state, '$.protocol.agreement', json('{\"hash\":\"TEST\"}')) WHERE id = ?").run(operationId);

  await t.test('open A, open B, B anchored on chain, then start A and decline it before wallet fetch: A wallet is freed', async () => {
    const buyer = await w.linkBuyer();
    const aOrder = await openPurchase(w, buyer);
    const b = await strandedAgreement(w, buyer, { read: 'plan' });
    anchorOnChain(b);
    const a = await strandedAgreement(w, buyer, { purchase: aOrder });
    assert.equal(walletHolder({ ops: w.h.app.services.ops, accountId: buyer.accountId, wallet: buyer.wallet }), a.operationId);
    const decline = await fetch(`${w.h.origin}/portal/api/purchase/${a.operationId}/decline`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ token: a.token, page: 'agreement' }),
    });
    const body = await decline.json();
    assert.deepEqual([decline.status, body.status, body.ended?.state, body.walletRelease], [200, 'cancelled', 'ended', released('free', a)]);
    assert.equal(await stageOf(a), 'denied-unsigned');
  });

  await t.test('B asked for the wallet after A and is on the chain: nothing is asked about A', async () => {
    const buyer = await w.linkBuyer();
    const a = await strandedAgreement(w, buyer);
    w.end(buyer, a, 'cancelled');
    const b = await strandedAgreement(w, buyer, { read: 'plan' });
    anchorOnChain(b);
    const seen = w.asked.length;
    assert.equal(await w.nextPrepare(buyer), undefined);
    assert.deepEqual(w.asked.slice(seen), []);
    assert.equal(await stageOf(a), 'prepared');
  });

  await t.test('at the exact same anchor event time, an unanchored purchase comes before an anchored one', async () => {
    const buyer = await w.linkBuyer();
    const aOrder = await openPurchase(w, buyer);
    const b = await strandedAgreement(w, buyer, { read: 'plan' });
    anchorOnChain(b);
    const a = await strandedAgreement(w, buyer, { purchase: aOrder });
    const sameAt = w.events(b, 'protocol_wallet_anchor_intent').at(-1).at;
    w.h.app.db.prepare("UPDATE operation_events SET at = ? WHERE operation_id IN (?, ?) AND type = 'protocol_wallet_anchor_intent'").run(sameAt, a.operationId, b.operationId);
    assert.equal(walletHolder({ ops: w.h.app.services.ops, accountId: buyer.accountId, wallet: buyer.wallet }), a.operationId);
    w.end(buyer, a, 'cancelled');
    assert.deepEqual(await w.nextPrepare(buyer), released('free', a));
    assert.equal(await stageOf(a), 'denied-unsigned');
  });
});

test('a release that the stop refuses is told as not started, and the next prepare frees the wallet', async t => {
  const w = await releaseWorld(t), buyer = await w.linkBuyer(), held = await strandedAgreement(w, buyer);
  w.end(buyer, held, 'cancelled');
  for (const code of ['writes_stopped', 'stop_check_failed', 'stop_check_invalid', 'stop_check_timeout']) {
    w.faults.retire = () => { throw Object.assign(new Error('TEST stop'), { code }); };
    const release = await w.nextPrepare(buyer);
    assert.deepEqual(release, released('try-again', held), code);
    assert.equal(walletReleaseText(release), tryAgain(held), code);
    assert.equal(await stageOf(held), 'prepared');
  }
  w.faults.retire = null;
  assert.deepEqual(await w.nextPrepare(buyer), released('free', held));
});

test('a verified payment with open delivery shows the limits of a status check on the page and in chat', async t => {
  const p = await paidPurchase(t, { settings: { intentApproval: 'on', portalAutoAdvance: 'off' } });
  const { w, accountId, operationId } = p;
  const saved = () => p.services().ops.get(accountId, operationId);
  const saveProtocol = protocol => w.h.app.db.prepare('UPDATE operations SET state = ? WHERE id = ?')
    .run(JSON.stringify({ ...saved().state, protocol }), operationId);
  saveProtocol({ ...saved().state.protocol, stage: 'seller-committed' });
  assert.equal(await p.restart(), 'verified');
  await until(() => p.deliveries.length === 1);
  const { ops, stopGuard, clientJournal } = p.services(), token = ops.handoffTokenFor(operationId);
  const { protocol } = saved().state, payment = await p.state();
  assert.deepEqual([payment.status, payment.verified, payment.hash], ['settled_verified', true, p.signed.hash]);

  const paid = `Paid: one node shows your payment on the chain. The delivery is still open. Do not pay again. Keep your order number: ${operationId}. `;
  const guidance = (place, paused) => paid + (paused ? 'Deliveries are paused for this purchase. Use “Re-check DACS steps”' : 'Check again')
    + ` ${place} to read the delivery status. A check may resume delivery only while this server can still report your payment to the seller. If that access has ended, the seller must finish the delivery.`;
  const effects = async () => ({
    ...wireCounts(w), sent: [...p.node.sent], reads: [...p.node.asked], deliveries: [...p.deliveries],
    approval: w.h.app.db.prepare('SELECT * FROM approvals WHERE operation_id = ?').all(operationId),
    journal: await clientJournal.entries(), operation: saved(), history: ops.history(operationId),
  });
  // The marker of a stop that could not be saved keeps every delivery back, like the stop file. `lifted` keeps only the saved row.
  const marker = join(w.h.config.dataDir, 'KILL.unrecorded');
  for (const [access, expiresAt, pause] of [
    ['active', Date.now() + 60_000], ['ended', Date.now() - 1], ['unknown', null], ['paused', Date.now() - 1, 'active'], ['lifted', Date.now() - 1, 'lifted'],
  ]) await t.test(access, async () => {
    const paused = pause === 'active';
    saveProtocol({ ...protocol, sessionCommandCapability: expiresAt === null ? null : { ...protocol.sessionCommandCapability, expiresAt } });
    if (paused) {
      stopGuard.commitObservation({ operationId, route: 'protocol/recheck', cause: 'stopped' });
      writeFileSync(marker, '');
    }
    if (pause === 'lifted') unlinkSync(marker);
    assert.deepEqual([stopGuard.isSuspended(operationId), stopGuard.deliveryStopped()], [Boolean(pause), paused]);
    const before = await effects();
    const page = await postJson(w.h, `/portal/api/purchase/${operationId}/view`, { token });
    const chat = await toolRaw(w.h, p.buyer.user, 'get_purchase_status', { operationId });
    assert.deepEqual(await effects(), before);
    assert.deepEqual(await p.state(), payment);
    assert.deepEqual([page.status, page.body.status, chat.structuredContent.status, chat.structuredContent.approvalUrl],
      [200, 'settled_verified', 'settled_verified', null]);
    assert.equal(page.body.evidence.protocol.next, paused ? guidance('on this page', paused) : `Paid. We are still telling the seller. Do not pay again. Keep your order number: ${operationId}.`);
    assert.equal(chat.structuredContent.next, guidance('on the purchase page', paused));
  });
  for (const options of [{ held: true }, { stopped: true }, { held: true, stopped: true, paused: true }]) {
    assert.equal(deliveryOpenText(operationId, options), paid + 'This server has paused deliveries.');
  }
  assert.equal(deliveryOpenText(operationId, { paused: true, readOnly: true }), paid + 'Delivery is paused. This link can only read the saved status.');
});
