// The plugin's chain reader with the saved copy of a confirmed payment: it reads the transfer, then the transaction, and
// answers `included` only when both agree with the copy. The copy reader is made with the database and the wallet alone.
import test from 'node:test';
import assert from 'node:assert/strict';
import './helpers/lift-purchase-hold.mjs';

const { signedWorld } = await import('./helpers/signed-relay-world.mjs');
const { buildChainReader, confirmWithoutBroadcast } = await import('./helpers/confirmed-copy-world.mjs');

/** A confirmed payment that is on the chain and that the wallet journal doesn't hold. */
async function landed(t) {
  const s = await signedWorld(t), { p } = await confirmWithoutBroadcast(s);
  s.node.applied.set(p.tx.hash, p.tx);
  return { s, p, hash: p.tx.hash };
}

/** Counts the calls of the two reads and runs `after.transfer` once the first has answered and `after.body` in the second. */
function watched(after = {}) {
  const calls = { transfer: 0, body: 0 };
  return { calls, reads: ({ observePurchaseTransfer, getTransaction }) => ({
    observePurchaseTransfer: async (...args) => {
      calls.transfer += 1;
      const seen = await observePurchaseTransfer(...args);
      after.transfer?.();
      return seen;
    },
    getTransaction: async (...args) => {
      calls.body += 1;
      return after.body ? after.body(...args) : getTransaction(...args);
    },
  }) };
}

test('a session that ends before, between or during the two reads throws its own error each time', async (t) => {
  const { s, hash } = await landed(t);
  const ended = Object.assign(new Error('not found'), { code: 'not_found' });
  for (const [when, expected] of [['before', [0, 0]], ['between', [1, 0]], ['during', [1, 1]], ['never', [1, 1]]]) {
    let current = when !== 'before';
    const { calls, reads } = watched({ transfer: () => { if (when === 'between') current = false; },
      ...(when === 'during' && { body: async () => { current = false; throw new Error('the connection has closed'); } }) });
    const { reader } = await buildChainReader(s, { reads, assertCurrent: () => { if (!current) throw ended; } });
    const read = reader.observePurchaseTransfer(hash);
    if (when === 'never') assert.equal((await read).sourceDisposition, 'included');
    else await assert.rejects(read, (error) => error === ended, when);
    assert.deepEqual([calls.transfer, calls.body], expected, when);
  }
});

test('an abort before, between or during the two reads throws the abort\'s reason each time', async (t) => {
  const { s, hash } = await landed(t);
  for (const when of ['before', 'between', 'during', 'after the answer']) {
    const stop = new AbortController(), reason = new Error(`stopped ${when}`), asked = s.node.calls.length;
    if (when === 'before') stop.abort(reason);
    const { calls, reads } = watched({ transfer: () => { if (when === 'between') stop.abort(reason); },
      ...(when === 'during' && { body: async () => { stop.abort(reason); throw reason; } }),
      ...(when === 'after the answer' && { body: async () => { stop.abort(reason); return s.node.applied.get(hash); } }) });
    const { reader } = await buildChainReader(s, { reads });
    await assert.rejects(reader.observePurchaseTransfer(hash, { signal: stop.signal }), (error) => error === reason, when);
    if (when === 'before') assert.deepEqual([calls.body, s.node.calls.length], [0, asked], 'nothing was asked of the node');
  }
});

test('a second read that fails while the session is current and nothing was aborted answers unavailable', async (t) => {
  const { s, hash } = await landed(t);
  const { calls, reads } = watched({ body: async () => { throw new Error('the node did not answer'); } });
  const { reader } = await buildChainReader(s, { reads });
  assert.deepEqual(await reader.observePurchaseTransfer(hash), { status: 'unavailable', reason: 'confirmed payment readback unverified' });
  assert.equal(calls.body, 1);
});
