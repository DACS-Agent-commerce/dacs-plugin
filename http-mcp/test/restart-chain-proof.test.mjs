// What a purchase with another startup binding needs before its payment is read back: saved terms that fit their digest and name the
// server's chain, and a node that proves this chain now. And what a click that resumes needs before a proven payment is saved.
import './helpers/lift-purchase-hold.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';

const { createRestartCheck, startRestartReadback } = await import('../src/sdk/restart-readback.mjs');
const { savedChainMatches } = await import('../src/sdk/purchase-recovery.mjs');
const { paidPurchase, until } = await import('./helpers/paid-readback-world.mjs');

const CHANGED = 'recovery_binding_changed', OTHER = 'f'.repeat(64);

/** The restart check over the app's own parts, for one purchase held as `cause`. `opened` changes the opened source. */
function checkOver(t, p, { cause = CHANGED, opened = (source) => source, ...options } = {}) {
  const { db, services } = p.w.h.app, base = services.switchOn.restartParts, held = new Map([[p.operationId, cause]]), delivered = [];
  const check = createRestartCheck({ parts: { ...base, openSource: async () => opened(await base.openSource()) }, db, ops: services.ops, coordinates: services.coordinates,
    journal: services.clientJournal, held, deliver: async ({ operationId }) => { delivered.push(operationId); }, now: Date.now, paused: () => false, stopped: () => false, ...options });
  t.after(() => check.close());
  return { check, held, delivered, purchase: { operationId: p.operationId, accountId: p.accountId, wallet: p.wallet }, signal: new AbortController().signal };
}

test('a payment is read back only when the node proves the network and the chain of the server, and its source is pinned to them', async (t) => {
  const p = await paidPurchase(t), before = await p.state();
  const proving = (changes) => (source) => ({ ...source, observeBinding: async (options) => ({ ...await source.observeBinding(options), ...changes }) });
  const pinned = (changes) => (source) => ({ ...source, pins: { ...source.pins, ...changes } });
  for (const [name, opened] of [
    ['another chain is proven', proving({ chainIdentity: OTHER })], ['another network is proven', proving({ network: 'another-network' })],
    ['the source is pinned to another chain', pinned({ chainIdentity: OTHER })], ['the source is pinned to another network', pinned({ network: 'another-network' })],
    ['nothing is proven', (source) => ({ ...source, observeBinding: async () => undefined })], ['the source proves no chain', (source) => ({ ...source, observeBinding: undefined })],
  ]) {
    const { check, held, delivered, purchase, signal } = checkOver(t, p, { opened });
    assert.equal(await check.check(purchase, signal), 'chain_unproven', name);
    assert.deepEqual([await p.state(), held.get(p.operationId), delivered], [before, CHANGED, []], name);
  }
  const { check, purchase, signal } = checkOver(t, p, { opened: proving({}) });
  assert.equal(await check.check(purchase, signal), 'verified');
  assert.equal((await p.state()).status, 'settled_verified');
});

test('saved terms that do not fit their digest name no chain, so the purchase is not read back', async (t) => {
  const p = await paidPurchase(t), { db, services } = p.w.h.app, before = await p.state();
  const { terms } = services.ops.get(p.accountId, p.operationId), { terms_hash: digest } = db.prepare('SELECT terms_hash FROM operations WHERE id = ?').get(p.operationId);
  const chain = { network: terms.network, chainIdentity: terms.domain.chainIdentity }, changed = { ...terms, price: { ...terms.price, amountOs: `${terms.price.amountOs}0` } };
  assert.equal(savedChainMatches(terms, digest, chain), true);
  assert.equal(savedChainMatches(changed, digest, chain), false);
  for (const missing of [undefined, null, '', ' ']) assert.equal(savedChainMatches(terms, missing, chain), false);

  const { check, held, purchase, signal } = checkOver(t, p);
  assert.deepEqual([check.isHeld(p.operationId), check.due().length], [true, 1]);
  db.prepare('UPDATE operations SET terms = ? WHERE id = ?').run(JSON.stringify(changed), p.operationId);
  assert.deepEqual([check.isHeld(p.operationId), check.due().length], [false, 0]);
  assert.equal(await check.check(purchase, signal), 'binding_changed');
  assert.deepEqual([await p.state(), held.get(p.operationId)], [before, CHANGED]);
});

test('a click that comes while the check after a restart ends waits for the delivery that the check started', async (t) => {
  const p = await paidPurchase(t), { ops } = p.services(), operation = () => ops.get(p.accountId, p.operationId), gate = Promise.withResolvers();
  t.after(gate.resolve);
  let click = null, started = 0, answered = false;
  // The pause is asked for once the payment is saved and before the delivery starts.
  const { check, purchase, signal } = checkOver(t, p, { deliver: async () => { started += 1; await gate.promise; }, paused() {
    if (operation().status === 'settled_verified') click ??= check.recheck(operation()).then((answer) => { answered = true; return answer; });
    return false;
  } });
  assert.equal(await check.check(purchase, signal), 'verified');
  assert.ok(click);
  await new Promise((resolve) => { setTimeout(resolve, 50); });
  assert.deepEqual([started, answered], [1, false]);
  gate.resolve();
  assert.deepEqual([await click, started], [{ outcome: 'verified', retryAfterMs: null }, 1]);
});

test('a click that resumes saves nothing once the wallet was linked again, and the plain check saves the proven payment', async (t) => {
  const p = await paidPurchase(t), cause = 'recovery_readback_only', before = await p.state();
  const operation = () => p.services().ops.get(p.accountId, p.operationId);
  const resumed = checkOver(t, p, { cause, linkCurrent: () => false });
  assert.equal((await resumed.check.recheck(operation(), { resume: true })).outcome, 'link_changed');
  assert.deepEqual([await p.state(), resumed.held.get(p.operationId), resumed.delivered], [before, cause, []]);
  const plain = checkOver(t, p, { cause, linkCurrent: () => false });
  assert.equal((await plain.check.recheck(operation())).outcome, 'verified');
  assert.equal((await p.state()).status, 'settled_verified');
});

test('open payments precede a more recent verified purchase in the readback list', async (t) => {
  const p = await paidPurchase(t), { db, services: { ops, coordinates } } = p.w.h.app;
  const { check, purchase, signal, held } = checkOver(t, p);
  assert.equal(await check.check(purchase, signal), 'verified');
  const { terms, termsHash } = ops.get(p.accountId, p.operationId);
  const added = [];
  for (const year of [2020, 2021]) {
    const { operation } = ops.createIdempotent({ accountId: p.accountId, kind: 'purchase', idempotencyKey: `earlier-${year}`,
      request: { year }, status: 'payment_handoff', terms, termsHash, state: {}, expiresAt: terms.approvalExpiresAt });
    db.prepare('UPDATE operations SET updated_at = ? WHERE id = ?').run(`${year}-01-01T00:00:00.000Z`, operation.id);
    coordinates.save({ ...coordinates.get(p.operationId), operationId: operation.id });
    held.set(operation.id, CHANGED);
    added.push(operation.id);
  }
  assert.deepEqual(check.due().map(row => row.operationId), [added[1], added[0], p.operationId]);
});

test('a brief stop before the network check counts once and starts another pass', async (t) => {
  const p = await paidPurchase(t), outcomes = [];
  let stop = true, closed = false, proofs = 0;
  const { check, delivered } = checkOver(t, p, {
    stopped: () => { const seen = stop; stop = false; return seen; },
    opened: source => ({ ...source, observeBinding(options) {
      if (stop) { stop = false; throw new Error('stopped'); }
      proofs += 1;
      return source.observeBinding(options);
    } }),
  });
  const end = startRestartReadback({ ...check, now: Date.now, pause: async () => {},
    logger: { info: (_, entry) => outcomes.push(entry.outcome), warn() {} },
    close: async () => { await check.close(); closed = true; } });
  t.after(end);
  await until(() => closed);
  assert.deepEqual([outcomes, check.stopsMet(), proofs], [['chain_unproven', 'verified'], 1, 1]);
  assert.deepEqual(delivered, [p.operationId]);
});
