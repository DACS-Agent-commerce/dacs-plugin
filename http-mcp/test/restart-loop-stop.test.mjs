// Which answers make the readback after a restart begin another pass: only a stop that this server sees. Over the enabled app with the
// installed client held as a whole, over a client that answers every readback with `readback_only`, and over the loop itself.
import './helpers/lift-purchase-hold.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { TP1_APPROVED_IDENTITY_RECORD } from '@kynesyslabs/dacs/wire';
import { nativeWalletLaneKey } from '@kynesyslabs/dacs-client/wallet/effect-history';

const { RESTART_BOUNDS, createRestartCheck, startRestartReadback } = await import('../src/sdk/restart-readback.mjs');
const { paidPurchase, until } = await import('./helpers/paid-readback-world.mjs');

const wait = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

for (const [name, setting, answer] of [
  ['held as a whole', { held: true }, 'not_found'],
  ['that answers readback_only without a stop', { verifyDeal: () => ({ verification: { outcome: 'readback_only' } }) }, 'readback_only'],
]) test(`with a client ${name} each of two purchases is read once, and no further pass begins`, async (t) => {
  const client = {}, p = await paidPurchase(t, { client }), { db } = p.w.h.app, other = 'pur_of-another-wallet';
  const second = await p.w.linkBuyer();
  const copy = (table, key, changes) => {
    const row = { ...db.prepare(`SELECT * FROM ${table} WHERE ${key} = ?`).get(p.operationId), [key]: other, ...changes }, names = Object.keys(row);
    db.prepare(`INSERT INTO ${table} (${names}) VALUES (${names.map(() => '?')})`).run(...Object.values(row));
  };
  // The second purchase is of another buyer, whose wallet has its own signed copy. It changed earlier, so it is read after the first one.
  const terms = p.services().ops.get(p.accountId, p.operationId).terms, saved = p.services().coordinates.get(p.operationId);
  copy('operations', 'id', { account_id: second.accountId, idempotency_key: 'another', job_id: 'another', handoff_token_hash: 'another', updated_at: '2020-01-01T00:00:00.000Z',
    terms: JSON.stringify({ ...terms, buyer: { ...terms.buyer, wallet: second.wallet } }) });
  p.services().coordinates.save({ ...saved, operationId: other, from: second.wallet });
  p.services().coordinates.reportHash(other, p.signed.hash);
  const journal = p.services().clientJournal;
  await journal.put(nativeWalletLaneKey(TP1_APPROVED_IDENTITY_RECORD, second.wallet), await journal.get(p.lane));
  copy('purchase_session_recovery', 'operation_id', { account_id: second.accountId, wallet: second.wallet,
    binding_generation: p.services().accounts.walletLinkGeneration(second.wallet), start_id: 'TEST-start', delivery_id: 'TEST-delivery' });
  Object.assign(client, setting);
  await p.w.restart();
  const read = () => p.w.h.logs.map((line) => JSON.parse(line)).filter(({ event }) => event === 'purchase_restart_readback').map(({ operationId, outcome }) => [operationId, outcome]);
  await until(() => read().length >= 2);
  await wait(2 * RESTART_BOUNDS.pauseMs + 500);
  assert.deepEqual(read(), [[p.operationId, answer], [other, answer]]);
});

const BOUNDS = { purchases: 20, pauseMs: 1, totalMs: 60_000 };
/** Runs the loop over two purchases whose checks answer from `answers`, each `[outcome, whatHappens]`; resolves the ids that were read. */
async function passes(answers, { stopped = () => false, stopsMet } = {}) {
  const read = [], script = [...answers];
  let closed = false;
  startRestartReadback({ due: () => (script.length > 0 ? [{ operationId: 'one' }, { operationId: 'two' }] : []), async check({ operationId }) {
    read.push(operationId);
    const [outcome, happens] = script.shift() ?? ['verified'];
    happens?.();
    return outcome;
  }, close: async () => { closed = true; }, drain: async () => {}, logger: { info() {}, warn() {} }, now: Date.now, stopped, stopsMet, bounds: BOUNDS, pause: async () => {} });
  await until(() => closed);
  return read;
}

test('a stop that is seen during a check begins another pass once it is gone, whatever the check answered', async () => {
  for (const outcome of ['readback_only', 'chain_unproven', 'stopped']) {
    let on = false, asked = 0;
    const stopped = () => { if (on && asked++ > 2) on = false; return on; };
    assert.deepEqual(await passes([[outcome, () => { on = true; }], ['verified'], ['verified']], { stopped }), ['one', 'one', 'two'], outcome);
    asked = 0;
    assert.deepEqual(await passes([['verified'], [outcome, () => { on = true; }], ['verified'], ['verified']], { stopped }), ['one', 'two', 'one', 'two'], `${outcome} for the last one`);
  }
});

test('a stop that came and went within a check begins another pass too, and an answer without a stop none', async () => {
  let met = 0;
  assert.deepEqual(await passes([['readback_only', () => { met += 1; }], ['verified'], ['verified']], { stopsMet: () => met }), ['one', 'one', 'two']);
  assert.deepEqual(await passes([['readback_only'], ['readback_only'], ['verified'], ['verified']], { stopsMet: () => met }), ['one', 'two']);
});

test('the restart check counts the stops that it met itself', async (t) => {
  const p = await paidPurchase(t), { db, services } = p.w.h.app;
  let stop = false;
  const check = createRestartCheck({ parts: services.switchOn.restartParts, db, ops: services.ops, coordinates: services.coordinates, journal: services.clientJournal,
    held: new Map([[p.operationId, 'recovery_readback_only']]), deliver: async () => {}, now: Date.now, paused: () => false, stopped: () => stop });
  t.after(() => check.close());
  assert.equal(check.stopsMet(), 0);
  stop = true;
  assert.equal(await check.check(check.due()[0], new AbortController().signal), 'readback_only');
  assert.equal(check.stopsMet(), 1);
});
