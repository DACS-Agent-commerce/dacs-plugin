// Nine moments that cut the write of an order short, and what the files say afterwards. The purchase runs through the real server, page, keystore
// signer and client. At five moments its process is killed. Then a new server opens the same files: it may read, and it signs, sends and asks for
// nothing. The payment has no cuts here, because this version makes none.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createFactoryWorld } from '../helpers/factory-world.mjs';
import { atOrderRecord } from '../helpers/journal-cuts.mjs';

const { PURCHASE_PASS_WINDOW_MS } = await import('../../src/step-wallet.mjs');

const CHILD = fileURLToPath(new URL('../helpers/crash-child.mjs', import.meta.url)), STOP = 'STOP in the state folder';
const read = result => JSON.parse(result.content[0].text), later = () => new Promise(resolve => setTimeout(resolve, 100));
const loseAnswer = wanted => ({ onNode(event) { if (event === wanted) throw new TypeError('fetch failed'); } });
const CONFIRMED = ['p1 signed', 'p1 confirm-started', 'p1 confirm-acknowledged'], STARTED = [...CONFIRMED, 'p2 signed', 'p2 dispatch-started'];
const UNKNOWN = ['agreement_pending', 'unknown', 'purchase_in_progress'];
// Only a witnessed refusal or positive proof of withholding permits an end.
const ENDED = ['cancelled', 'readback-only', 'ended_record_unknown'];

/**
 * How the write is cut, and what it leaves: the records of the order (the pass, the state and the cause), the signatures (messages, transactions),
 * the calls that reached the node (checks, sends), and how the purchase reads.
 */
const CUTS = {
  'P1, a kill after the signature and before its record': { kill: 'signature', records: [], effects: [6, 1, 0, 0], view: UNKNOWN },
  'P2, a disk that refuses the record of the signature': { record: ['signed', () => {}, { fails: true }], records: [], effects: [7, 1, 0, 0], view: ENDED },
  'P3, a kill after the record of the signature': { kill: 'signed', records: ['p1 signed'], effects: [7, 1, 0, 0], view: UNKNOWN },
  'P4, a stop after the record of the signature': { record: ['signed', world => world.raise(STOP)], records: ['p1 signed', 'p1 signed-held writes_stopped'], effects: [7, 1, 0, 0], view: ['agreement_pending', 'unknown', 'buyer_operation_refused'], afterStop: ENDED },
  'P5, a kill after the record of the intent to send': { kill: 'dispatch-started', records: STARTED, effects: [8, 1, 1, 0], view: UNKNOWN },
  'P6, a send whose answer is lost': { world: loseAnswer('broadcastTx'), records: [...STARTED, 'p2 dispatch-unknown effect_failed'], effects: [8, 1, 1, 1], view: UNKNOWN },
  'P7, a kill after the send and before its answer': { kill: 'send', records: STARTED, effects: [8, 1, 1, 1], view: UNKNOWN },
  'P8, a kill after the answer of the check and before the intent to send': { kill: 'confirm-acknowledged', records: CONFIRMED, effects: [7, 1, 1, 0], view: UNKNOWN },
  'P9, a check whose answer is lost': { world: loseAnswer('confirmTx'), records: ['p1 signed', 'p1 confirm-started', 'p1 confirm-unknown effect_failed'], effects: [7, 1, 1, 0], view: UNKNOWN },
};

/** The child ends at the requested record, or returns the purchase result in the elapsed-time control. */
async function runChild(t, moment, elapsed) {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'crash-'))), file = join(home, 'saved.json'), env = { ...process.env, TMPDIR: home };
  delete env.NODE_TEST_CONTEXT;
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const [signal, log] = await new Promise(resolve => execFile(process.execPath, [CHILD, moment, file, ...(elapsed ? [String(elapsed)] : [])], { env, timeout: 60_000, signal: t.signal },
    (error, _stdout, stderr) => resolve([error?.signal ?? error, stderr])));
  if (elapsed) assert.equal(signal, null, log);
  else assert.equal(signal, 'SIGKILL', log);
  return JSON.parse(readFileSync(file, 'utf8'));
}

/** Run the purchase here into its cut and close the server. */
async function cutHere(t, { world: options, record: [state, act, how] = [], view }) {
  const world = await createFactoryWorld(t, options);
  let cuts = 0;
  if (state) atOrderRecord(t.mock, state, () => { cuts++; act(world); }, how);
  const { purchaseId, status, outcome } = read(await (await world.serverTools())('dacs_buy', world.request));
  await Promise.allSettled(world.visits);
  await world.closeServer();
  assert.deepEqual([cuts, status, outcome.class, outcome.code], [state ? 1 : 0, ...view]);
  return { ...JSON.parse(JSON.stringify(world.saved())), purchaseId };
}

/** What the files say: every record of the client's journal, and the two reserved amounts. */
const evidenceOf = async world => ({ records: await world.records(), reserved: world.reserved() });

describe('nine crash cuts of an order retain exact signed and dispatch evidence through the composed keystore signer', () => {
  for (const [name, cut] of Object.entries(CUTS)) test(name, async t => {
    const saved = cut.kill ? await runChild(t, cut.kill) : await cutHere(t, cut), [, , confirms, broadcasts] = cut.effects;
    assert.deepEqual([saved.signed.messages, saved.signed.transactions, saved.node.confirms, saved.node.broadcasts, saved.blocks.length], [...cut.effects, broadcasts]);

    const world = await createFactoryWorld(t, { from: saved }), before = await evidenceOf(world), order = before.records.filter(({ kind }) => kind === 'create');
    assert.deepEqual(order.map(({ passId, state, cause }) => [passId, state, cause?.code].filter(Boolean).join(' ')), cut.records);
    assert.deepEqual(before.reserved.map(({ stage, released }) => [stage, released]).sort(), [['anchor', false], ['payment', false]], 'both amounts stay reserved');
    const signed = order.filter(({ state }) => state === 'signed').map(({ bytes }) => JSON.parse(Buffer.from(bytes, 'base64')));
    for (const { hash, signature } of [...signed, ...saved.blocks.map(block => block.signed)]) assert.deepEqual([hash, signature.data.replace('0x', '')], [signed[0].hash, saved.signed.given[0]], 'what is on record and what the node got is what the signer gave');

    const call = await world.serverTools(), lock = `${world.keystorePath}.purchase-lock`, isUnchanged = when => assert.deepEqual([world.links, world.effects()], [[], { messages: 0, transactions: 0, confirms, broadcasts, requests: 0 }], when);
    assert.equal(existsSync(lock), Boolean(cut.kill));
    if (cut.kill) {
      // A killed process leaves its lock. The server refuses until a person has removed it, as BUYER.md says.
      assert.deepEqual(read(await call('dacs_buy', world.request)).code, 'journal_locked');
      isUnchanged('while the lock is there');
      rmSync(lock);
    }
    let purchaseId = saved.purchaseId;
    const needsProof = ['signature', 'signed'].includes(cut.kill) || (cut.records.includes('p1 confirm-started') && broadcasts === 0);
    const isReadOnly = async when => {
      const isStopped = existsSync(world.markers[STOP]), expected = cut.afterStop ? (isStopped ? UNKNOWN : cut.afterStop) : cut.view;
      for (let round = 0; round < 2; round++) {
        const again = read(await call('dacs_buy', world.request));
        purchaseId ??= again.purchaseId;
        const views = [...isStopped ? [] : [again], ...purchaseId ? [read(await call('dacs_purchase_status', { purchaseId }))] : []], shown = ({ purchaseId: id, status, outcome }) => [id, status, outcome?.class, outcome?.code, outcome?.transportInvoked];
        if (isStopped) assert.equal(again.code, 'writes_stopped', when);
        for (const view of views) assert.deepEqual(shown(view), [purchaseId, ...expected, null], when);
        if (!purchaseId) continue;
        // No proof of withholding keeps the claim held. A send recorded by the node can be read back.
        const continued = read(await call('dacs_buy', { purchaseId }));
        if (isStopped) assert.equal(continued.code, 'writes_stopped', when);
        else assert.deepEqual(shown(continued), [purchaseId, ...needsProof ? [expected[0], 'unknown', 'purchase_reconciliation_incomplete'] : expected, null], when);
      }
      await later();
      isUnchanged(when);
    };
    await isReadOnly('after the restart');
    if (existsSync(world.markers[STOP])) { world.clear(STOP); await isReadOnly('after the stop is gone'); }
    assert.match(purchaseId, /^pur_/);
    await world.closeServer();
    const after = await evidenceOf(world);
    if (broadcasts) {
      // Only a CREATE observed in the node's block settles. The order fee stays charged and the payment is untouched.
      const order = before.reserved.find(row => row.stage === 'anchor');
      const [event] = after.reserved.find(row => row.stage === 'anchor').settlements;
      assert.match(event.id, new RegExp('^' + purchaseId + ':anchor:[1-9][0-9]*:executed$'));
      order.released = true;
      order.revision = 1;
      order.settlements = [{ id: event.id, prior: order.parts, retained: order.parts, released: true, revision: 1 }];
    }
    assert.deepEqual(after, before, 'only a verified order gets its executed settlement');
  });
});

test('the confirmation acknowledgement requires a live pass after the signed record', async t => {
  const elapsed = PURCHASE_PASS_WINDOW_MS + 1;
  const result = await runChild(t, 'confirm-acknowledged', elapsed);
  assert.equal(result.shift, elapsed);
  assert.deepEqual(result.records, ['signed', 'confirm-started', 'confirm-unknown effect_failed'], JSON.stringify(result));
  const { transactions, confirms, broadcasts } = result.effects;
  assert.deepEqual([transactions, confirms, broadcasts], [1, 0, 0], JSON.stringify(result));
  assert.deepEqual([result.status, result.code], ['cancelled', 'ended_record_unknown'], JSON.stringify(result));
});
