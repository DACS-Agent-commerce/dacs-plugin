// What the tests of a purchase start share: one run of `buy` in a world of its own, the ways it can end, and changes at exact points of it.
import assert from 'node:assert/strict';
import { createStartWorld } from './start-world.mjs';

export const BOTH = ['anchor', 'payment'], NOTHING = Object.freeze({ signatures: 0, confirms: 0, broadcasts: 0 });
export const ONE_CREATE = Object.freeze({ signatures: 1, confirms: 1, broadcasts: 1 });
/** What the key signed as a transaction and what reached the node. */
export const sentOf = ({ signatures, confirms, broadcasts }) => ({ signatures, confirms, broadcasts });
export const coded = (code, message = code) => Object.assign(new Error(message), { code });
/** The seller's signed refusal of a request that it did not take up. */
export const REFUSAL = Object.freeze({ status: 409, error: 'context_generated_at', message: 'The challenge time is stale' });

/**
 * Buy once in a new world. `onAnchor(world, page)` is the person at each page of the CREATE, and `before(world)` runs before the purchase.
 * Resolves the world, the answer, its view, what is saved and what was touched.
 */
export async function runStart(t, { onAnchor = () => 'approve', before = () => {}, ...options } = {}) {
  const world = await createStartWorld(t, { answer: (page, given) => page.kind === 'start' ? 'approve' : onAnchor(given, page), ...options });
  await before(world);
  return finished(world, await world.buy());
}
export async function finished(world, answer) {
  const operation = world.newest(), id = operation?.id ?? null, effects = world.effects();
  return { world, answer, view: answer.value, id, operation, effects, saved: id && await world.saved(id) };
}
/** The pages of the CREATE that the person saw. */
export const anchorPages = ({ pages }) => pages.filter(({ kind }) => kind === 'anchor');

/** The one sentence about a reserved amount that stays reserved, at the end of a view's message. */
export const KEPT = 'The reserved amount still counts toward the daily limit of the day it is counted for.';
/** Such a view says so once, at its end. */
export const assertSaysKept = ({ message }) => assert.ok(message?.endsWith(KEPT) && message.split('still counts').length === 2, String(message));

const ENDING = ['service.cancel', 'service.retireUnsentAgreementPlan', 'guard.closeBinding', 'lane.releaseUnsentStart'];
/**
 * The Start ended, and nothing of its CREATE was signed or sent: the purchase is over, Approval 1 is closed, and the lane was asked once and
 * freed both stages. `attempted`: the client asked for the CREATE, so its plan is retired too. `isKept`: the lane refused, so both stages stay
 * reserved and the view says so.
 */
export function assertUnsent({ world, view, saved, effects, answer }, code, { status = 'cancelled', attempted = true, isKept = false } = {}) {
  assert.deepEqual([view?.outcome.class, view?.outcome.code, view?.status, view?.next], ['refused', code, status, 'none'], answer.message);
  assert.deepEqual(sentOf(effects), NOTHING);
  assert.deepEqual(ENDING.map(world.count), [1, attempted ? 1 : 0, 1, 1]);
  assert.equal(saved.approval1.closed, true);
  assert.deepEqual([saved.held, view.diagnostics], [isKept ? BOTH : [], { ended: true, plan: attempted ? 'retired' : 'none', reservation: isKept ? 'purchase_release_unproven' : 'released' }]);
  assert.deepEqual(saved.debits.map(({ settlements }) => settlements.length), isKept ? [0, 0] : [1, 1]);
  assert.deepEqual([saved.entry, saved.record], [null, null]);
  if (isKept) assertSaysKept(view); else assert.doesNotMatch(view.message, /still counts/);
}
/** The lane refuses to free the stages of a Start, as it does without the proof that nothing was given out. */
export const refuseRelease = world => world.on('lane.releaseUnsentStart', async () => { throw coded('purchase_release_unproven'); });
/**
 * The CREATE was claimed and its first request never started: the purchase is over, the order record is closed as unsent, and both amounts stay
 * reserved, which the view says. `status` is `agreement_rejected` where the client itself ended the purchase.
 */
export function assertReleased({ world, view, saved, effects, answer }, { status = 'cancelled', code = status, held = BOTH, sent = NOTHING } = {}) {
  assert.deepEqual([answer.code, view?.status, view?.outcome.code, view?.next], [null, status, code, 'none'], answer.message);
  assert.equal(view.outcome.class, status === 'agreement_rejected' ? 'readback-only' : 'refused');
  assert.deepEqual([view.diagnostics, sentOf(effects)], [{ ended: true, plan: 'retired', reservation: 'kept' }, sent]);
  assert.deepEqual(ENDING.map(world.count), [status === 'agreement_rejected' ? 0 : 1, 1, 0, 0]);
  assert.deepEqual([saved.writeState, saved.slots['1:anchor-create'].closed, saved.approval1.closed, saved.held], ['unsent', true, true, held]);
  assert.deepEqual([saved.entry, saved.record], [null, null]);
  assertSaysKept(view);
}
/**
 * The CREATE may have left: nothing ends, closes or frees this purchase, it is not started again, and Pay finds no record. `isRejected`: the
 * client itself ended the purchase, because its wallet refused the claimed CREATE before the signature. What is reserved stays held then too,
 * and the view says so. No view offers a next step.
 */
export function assertHeld({ world, view, saved, answer }, { code, writeState = 'issued', held = BOTH, isClosed = false, isRejected = false } = {}) {
  assert.deepEqual([answer.code, view?.status, view?.outcome.retry, view?.next], [null, isRejected ? 'agreement_rejected' : 'agreement_pending', 'none', 'none'], answer.message);
  assertSaysKept(view);
  assert.ok((isRejected ? ['readback-only'] : ['unknown', 'held']).includes(view.outcome.class), view.outcome.class);
  if (code) assert.equal(view.outcome.code, code);
  assert.deepEqual(ENDING.map(world.count), [0, 0, isClosed ? 1 : 0, 0]);
  assert.deepEqual([saved.writeState, saved.held, saved.approval1.closed === true], [writeState, held, isClosed]);
  assert.deepEqual([saved.entry, saved.record], [null, null]);
}

/** Run `hook` after the client saved its own claim of the CREATE and before the wallet is asked. */
export function atDispatch(world, hook) {
  let facade = null;
  world.on('anchorPermit.requestWallet', run => {
    const port = run();
    return facade ??= { ...port, async request(...args) { await hook(); return port.request(...args); } };
  });
}
/** Run `hook` once, right before the check of one phase of the send: 'sign', 'confirmTx' or 'broadcastTx'. */
export function beforePhase(world, wanted, hook) {
  let isDone = false;
  world.on('guard.finalCheck', (run, { phase }) => {
    if (phase === wanted && !isDone) { isDone = true; hook(); }
    return run();
  });
}
