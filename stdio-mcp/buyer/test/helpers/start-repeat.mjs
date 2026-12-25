// Repeated and new purchase calls after the saved time of an earlier purchase of the same Listing is over.
import assert from 'node:assert/strict';
import { coded, finished } from './start-checks.mjs';
import { createStartWorld } from './start-world.mjs';

/** Buy once in a new world, then let `change` alter what is saved. */
export async function begun(t, { before = () => {}, change = () => {}, ...options } = {}) {
  const world = await createStartWorld(t, { realReconciliation: true, realHistoryPort: true, ...options });
  await before(world);
  const first = await finished(world, await world.buy());
  await change(world, first);
  return { world, id: first.id, first, before: world.effects() };
}
/** Buy again after the saved time. Nothing is signed, sent, asked or shown by a repeat. */
export async function repeated({ world, id, before }) {
  if (Date.parse(world.newest().expiresAt) > world.clock.now()) world.advance(Date.parse(world.newest().expiresAt) - world.clock.now() + 1000);
  const answer = await world.buy();
  assert.deepEqual([answer.code, answer.value?.purchaseId, world.newest().id], [null, id, id], answer.message);
  assert.deepEqual(world.effects(), before);
  return { view: answer.value, saved: await world.saved(id) };
}
/** The seller does not answer the Start, so no order record is made. */
export const lostAnswer = world => world.on('service.agreementBeginAccept', () => { throw coded('seller_timeout'); });
/** Save another status of purchase `id`, with what `change` does to its protocol. */
export const saveStatus = (world, id, to, change = () => {}) => {
  const { status, state: { protocol } } = world.readers.operation(id);
  change(protocol);
  world.ops.transition(id, status, to, { state: { protocol } });
};
/** The node gives no answer to the order record, so it may be out. */
export const lostRecord = world => { world.node.onCall = ({ extra }) => { if (extra === 'broadcastTx') throw new TypeError('fetch failed'); }; };
