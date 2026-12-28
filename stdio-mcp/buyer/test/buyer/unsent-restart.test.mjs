// A purchase whose order record was never sent, or may have been, through the real server and the real purchase factory over a scripted node, Directory
// and seller. The person declines the order record, or the process is killed at one moment and other servers open the same files, one before the end of
// the purchase's time and others after it. With two arguments this file is that process: node unsent-restart.test.mjs <moment> <file>.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { mock, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createFactoryWorld } from '../helpers/factory-world.mjs';
import { atOrderRecord } from '../helpers/journal-cuts.mjs';
import { blockedBy, CLAIMED_TEXT, FREED as SAYS_FREED, unclaimedText, unsentText } from '../helpers/start-answers.mjs';
import { filesUnder } from '../helpers/world-effects.mjs';

const { KEPT, UNSENT_TEXTS } = await import('../../src/outcomes.mjs');
const FIRST_PAGE = 'the page of the purchase is open', PAGE = 'the page of the order record is open', STARTING = 'its first request is on record as started', REACHED = 'the node has its first request';

const [, , moment, savedFile] = process.argv;
if (moment) {
  let world;
  const leave = () => { writeFileSync(savedFile, JSON.stringify(world.saved())); process.kill(process.pid, 'SIGKILL'); };
  // The client writes the real time into its locks, so this world begins now. The first page asks for the purchase and the second one for its order record.
  world = await createFactoryWorld({ mock, after() {} }, { startAt: Date.now(), answer({ number }) { if (moment === (number === 1 ? FIRST_PAGE : PAGE)) leave(); return 'approve'; },
    onNode(event) { if (moment === REACHED && event === 'confirmTx') leave(); } });
  if (moment === STARTING) atOrderRecord(mock, 'confirm-started', leave);
  await (await world.serverTools())('dacs_buy', world.request);
  process.exit(1);
}

const journalOf = w => JSON.parse(readFileSync(`${w.keystorePath}.purchases.json`, 'utf8'));
const amountsOf = (w, id) => w.reserved().filter(({ purchaseId }) => purchaseId === id).sort((a, b) => a.stage < b.stage ? -1 : 1);
/** What the wallet's purchase journal and the daily limit hold for a purchase. */
const heldFor = (w, id) => {
  const { approvals, useIntents, reservations, settlementIntents = [] } = journalOf(w), own = rows => rows.filter(({ purchaseId }) => purchaseId === id);
  return { approvals: approvals[id], slots: useIntents[id], reservations: own(reservations), settlements: own(settlementIntents), amounts: amountsOf(w, id) };
};
/** Both amounts are reserved in full, and none was ever freed. */
function assertReserved(w, id) {
  const rows = amountsOf(w, id);
  assert.deepEqual(rows.map(({ stage, released, settlements }) => [stage, released, settlements]), [['anchor', false, []], ['payment', false, []]]);
  for (const { parts, remaining } of rows) assert.deepEqual(remaining, parts);
}
/** Approval 1 is closed, and both amounts were freed once, by the release that names this close. */
function assertFreedOnce(w, id) {
  const { approvals: { 1: { closed, closedRevision } }, settlements, amounts } = heldFor(w, id), NONE = { priceOs: 0n, networkFeeOs: 0n, storageFeeOs: 0n };
  assert.equal(closed, true);
  assert.deepEqual(amounts.map(({ stage, released, remaining, settlements: made }) => [stage, released, remaining, made.map(({ id: name, retained }) => [name, retained])]),
    ['anchor', 'payment'].map(stage => [stage, true, NONE, [[`unsent:${stage}:${closedRevision}`, NONE]]]));
  assert.deepEqual(settlements.map(({ stage, state }) => [stage, state]).sort(), [['anchor', 'done'], ['payment', 'done']]);
}
const EMPTY = createHash('sha256').digest('hex');
/** Every saved file with the hash of its bytes. SQLite's index of a log and an empty log are left out: a reader makes both, and they hold no row. */
const savedFiles = w => Object.fromEntries(Object.entries(filesUnder(w.dir)).filter(([name, hash]) => !name.endsWith('.sqlite-shm') && !(name.endsWith('.sqlite-wal') && hash === EMPTY)));
const createsOf = async w => (await w.records()).filter(({ kind }) => kind === 'create').map(({ state }) => state);
const shown = ({ structuredContent: { purchaseId, status, outcome, message } }) => ({ purchaseId, status, code: outcome?.code, message });

/** Buys in a process of its own until it is killed at `when`, takes its lock file away as a person has to, and gives a world on its files a minute later. `passEnd()` moves the clock past the end of the purchase's time. */
async function stoppedWorld(t, when) {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'unsent-restart-'))), file = join(home, 'saved.json'), env = { ...process.env, TMPDIR: home };
  delete env.NODE_TEST_CONTEXT;
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const [signal, log] = await new Promise(resolve => execFile(process.execPath, [fileURLToPath(import.meta.url), when, file], { env, timeout: 60_000, signal: t.signal },
    (error, _stdout, stderr) => resolve([error?.signal ?? error, stderr])));
  assert.equal(signal, 'SIGKILL', log);

  const realNow = performance.now.bind(performance);
  let shift = 0;
  // The world and the approval guard both follow this clock.
  t.mock.method(performance, 'now', () => realNow() + shift);
  const saved = JSON.parse(readFileSync(file, 'utf8')), w = await createFactoryWorld(t, { from: saved }), { node: { confirms, broadcasts } } = saved;
  // While the first page is open the process holds no lock.
  if (when !== FIRST_PAGE) rmSync(`${w.keystorePath}.purchase-lock`);
  const db = new DatabaseSync(`${w.keystorePath}.purchases.sqlite`, { readOnly: true }), [{ id, expires_at: end }, ...others] = db.prepare('SELECT id, expires_at FROM operations').all();
  db.close();
  assert.deepEqual([others, Object.keys(journalOf(w).approvals ?? {})], [[], when === FIRST_PAGE ? [] : [id]]);
  assert.ok(Date.parse(end) > w.clock.now());
  return { w, id, end: Date.parse(end), moveTo(time) { shift += time - w.clock.now(); }, passEnd() { shift += Date.parse(end) - w.clock.now() + 1; }, isBeforeEnd: () => Date.parse(end) > w.clock.now(),
    /** Runs `work` with the tools of a server that starts on these files and closes again. Nobody is asked, and nothing is signed or sent. */
    async restart(work) {
      const call = await w.serverTools(), answers = await work(call);
      await w.closeServer();
      assert.deepEqual([w.links, w.effects()], [[], { messages: 0, transactions: 0, confirms, broadcasts, requests: 0 }]);
      return answers;
    } };
}
/** The answers to the purchase's own order, to its ID and to a question for its status. */
const askAll = (w, id) => async call => [await call('dacs_buy', w.request), await call('dacs_buy', { purchaseId: id }), await call('dacs_purchase_status', { purchaseId: id })];

test('declining the page of the order record ends the purchase and frees both amounts once, and a later start frees nothing more', async t => {
  const w = await createFactoryWorld(t, { answer: ({ number }) => number % 2 ? 'approve' : 'deny' }), call = await w.serverTools(), { structuredContent: view } = await call('dacs_buy', w.request), { purchaseId: id } = view;
  await Promise.allSettled(w.visits);
  assert.deepEqual([view.status, view.outcome.class, view.outcome.code, view.outcome.retry, view.message], ['cancelled', 'refused', 'approval_declined', 'explicit-new', UNSENT_TEXTS.approval_declined], JSON.stringify(view));
  assert.deepEqual([w.links.length, w.sigs.transactions, w.node.confirms, w.node.broadcasts], [2, 0, 0, 0], 'the order record was not signed and not sent');
  assertFreedOnce(w, id);
  await w.closeServer();
  assert.deepEqual(await createsOf(w), [], 'the wallet has no record of a signed or sent order');

  const freed = heldFor(w, id), effects = w.effects();
  const repeats = async call => {
    for (const answer of [await call('dacs_buy', w.request), await call('dacs_buy', { purchaseId: id })]) {
      const { purchaseId, status, message } = shown(answer);
      assert.deepEqual([purchaseId, status, message.includes(KEPT)], [id, 'cancelled', false], message);
    }
    assert.deepEqual(heldFor(w, id), freed);
  };
  const again = await w.serverTools();
  await repeats(again);
  assert.deepEqual([w.effects(), w.links.length], [effects, 2]);
  // Another purchase moves the journal on, and it is declined at the same page.
  const { revision } = journalOf(w), { structuredContent: other } = await again('dacs_buy', { ...w.request, new_purchase: true });
  assert.deepEqual([other.status, other.outcome.code, other.purchaseId === id, w.links.length, journalOf(w).revision > revision], ['cancelled', 'approval_declined', false, 4, true]);
  assertFreedOnce(w, other.purchaseId);
  await repeats(again);
  await w.closeServer();
  await repeats(await w.serverTools());
  await w.closeServer();
  assert.deepEqual([w.sigs.transactions, w.node.confirms, w.node.broadcasts], [0, 0, 0]);
});

test('a process that stops at the open page of the order record leaves both amounts reserved until the end of its time, and a later start frees them once', async t => {
  const { w, id, end, passEnd, isBeforeEnd, restart } = await stoppedWorld(t, PAGE), stopped = heldFor(w, id);
  assertReserved(w, id);
  for (const { structuredContent: { purchaseId, status, message, labels } } of await restart(askAll(w, id))) {
    assert.deepEqual([purchaseId, status, message], [id, 'agreement_pending', unclaimedText(end)]);
    assert.doesNotMatch(message, SAYS_FREED);
    assert.match(labels.status, /Nothing is paid until/);
  }
  assert.equal(isBeforeEnd(), true);
  assert.deepEqual(heldFor(w, id), stopped, 'nothing is freed before the end');

  passEnd();
  for (const answer of await restart(askAll(w, id))) {
    const { purchaseId, status, message } = shown(answer);
    assert.deepEqual([purchaseId, status, message.includes('The seller was not paid.'), message.includes(KEPT)], [id, 'expired', true, false], message);
    assert.equal(message, unsentText(id));
  }
  assertFreedOnce(w, id);
  assert.deepEqual(await createsOf(w), []);
  const freed = heldFor(w, id);
  await restart(askAll(w, id));
  assert.deepEqual(heldFor(w, id), freed, 'another start frees nothing more');
});

for (const [name, when, isReserved] of [['the order record', PAGE, true], ['the purchase', FIRST_PAGE, false]]) {
  test(`after a process that stopped at the open page of ${name}, a new purchase is refused one second before the end of its time and works one second after it`, async t => {
    const { w, id, end, moveTo } = await stoppedWorld(t, when), call = await w.serverTools(), order = { ...w.request, new_purchase: true };
    assert.equal(amountsOf(w, id).length, isReserved ? 2 : 0);
    moveTo(end - 1_000);
    const { isError, structuredContent: refused } = await call('dacs_buy', order);
    assert.deepEqual([isError, refused, w.links], [true, blockedBy(id, end, { isReserved }), []]);
    moveTo(end + 1_000);
    const { structuredContent: { purchaseId, status } } = await call('dacs_buy', order);
    assert.deepEqual([purchaseId === id, status], [false, 'settled_verified']);
    await w.closeServer();
  });
}

test('a process that stops once the first request of its order record may have started leaves both amounts and the wallet held', async t => {
  for (const when of [STARTING, REACHED]) await t.test(when, async t => {
    const { w, id, passEnd, restart } = await stoppedWorld(t, when), stopped = heldFor(w, id);
    assertReserved(w, id);
    assert.deepEqual(await createsOf(w), ['signed', 'confirm-started']);
    for (const isOver of [false, true, true]) {
      if (isOver) passEnd();
      const blocked = await restart(async call => {
        for (const answer of await askAll(w, id)(call)) assert.deepEqual({ ...shown(answer), code: undefined }, { purchaseId: id, status: 'agreement_pending', code: undefined, message: CLAIMED_TEXT.replace('The reserved amount', 'If its dacs_buy call is still running, wait for it. If the purchase is still open after that, restart this server and call dacs_buy with its purchase ID. If the answer stays unknown, the wallet stays blocked. The reserved amount') });
        return call('dacs_buy', { ...w.request, new_purchase: true });
      });
      assert.deepEqual([blocked.isError, blocked.structuredContent.code, blocked.structuredContent.blockingPurchaseId], [true, 'purchase_wallet_blocked', id], JSON.stringify(blocked.structuredContent));
      assert.deepEqual(heldFor(w, id), stopped);
    }
  });
});

test('without a readable journal of the wallet nothing is freed, signed, sent or written, also after the end of the time', async t => {
  for (const [name, spoil] of Object.entries({
    'the journal cannot be read': path => writeFileSync(path, 'not a journal'),
    'the journal is missing, and the purchase journal names it': path => rmSync(path),
  })) await t.test(name, async t => {
    const { w, id, end, passEnd, restart } = await stoppedWorld(t, PAGE), path = `${w.keystorePath}.wallet-journal.sqlite`;
    // One start on whole files puts the last rows of the killed process into the database files.
    await restart(call => call('dacs_buy', w.request));
    passEnd();
    const whole = readFileSync(path), stopped = heldFor(w, id);
    spoil(path);
    const files = savedFiles(w);
    for (let start = 0; start < 2; start++) {
      const [bought, continued, { structuredContent: status }] = await restart(askAll(w, id));
      for (const { isError, structuredContent: { purchaseId, code } } of [bought, continued]) assert.deepEqual([isError, purchaseId, code], [true, undefined, 'buyer_operation_refused']);
      assert.deepEqual([status.purchaseId, status.status, status.message], [id, 'agreement_pending', unclaimedText(end)]);
      assert.deepEqual(savedFiles(w), files, 'every saved file has the same bytes');
      assertReserved(w, id);
    }
    // The same files with their journal free both amounts, so only the journal was missing.
    writeFileSync(path, whole);
    assert.deepEqual(heldFor(w, id), stopped);
    await restart(call => call('dacs_buy', w.request));
    assertFreedOnce(w, id);
  });
});
