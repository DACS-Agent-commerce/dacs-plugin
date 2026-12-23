// Two tabs of one page ask for the same operation. A tab that did not start signing does not say what the other one's
// record means: while the other one may still send, its answer is unknown.
import test from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate as turn } from 'node:timers/promises';
import { transactionWallet } from '../helpers/tp1-transaction-wallet.mjs';
import { FENCE_TIMEOUT_MS } from '../../public/portal/embedded-wallet/wallet-fence.mjs';

const kindsOf = (w) => w.rows().map(({ kind }) => kind);
const extras = (w) => w.posts.map(({ extra }) => extra);
// Holds the relay's answer to each phase until it is let go.
function holdPhases(w, ...names) {
  const held = Object.fromEntries(names.map((name) => [name, { reached: Promise.withResolvers(), go: Promise.withResolvers() }]));
  w.phase = async (phase) => { held[phase]?.reached.resolve(); await held[phase]?.go.promise; };
  return held;
}

test('pay: a second tab that gives up waiting while the first one signs answers unknown, and the first one sends', async (t) => {
  const w = await transactionWallet(t, 'pay'), other = await w.tab();
  const { bind, signature } = holdPhases(w, 'bind', 'signature');
  const first = w.send();
  await bind.reached.promise;
  const requests = w.locks.requests, second = w.send(w.effect, other);
  for (let i = 0; i < 1000 && w.locks.requests === requests; i += 1) await turn();
  assert.equal(w.locks.requests, requests + 1);
  // The second tab's wait runs out while the first one, itself within its limits, waits for its lease.
  w.clock.advance(FENCE_TIMEOUT_MS - 3000);
  bind.go.resolve();
  await signature.reached.promise;
  assert.deepEqual(kindsOf(w), ['signing-started']);
  w.clock.advance(3000);
  const answer = await second;
  signature.go.resolve();
  const sent = await first;
  assert.equal(sent.success, true, JSON.stringify(sent));
  assert.deepEqual(extras(w), ['confirmTx', 'broadcastTx']);
  assert.deepEqual([answer.success, answer.data.state, answer.error.code, answer.error.cause], [false, 'unknown', 'outcome_unknown', 'tp1_fence_timeout'], answer.error.message);
});

test('create: a second tab that asks while the first one signs is answered after it, and unknown', async (t) => {
  const w = await transactionWallet(t, 'create'), other = await w.tab();
  const { signature } = holdPhases(w, 'signature');
  const first = w.send();
  await signature.reached.promise;
  let answered = false;
  const second = w.send(w.effect, other).finally(() => { answered = true; });
  for (let i = 0; i < 100; i += 1) await turn();
  assert.equal(answered, false);
  signature.go.resolve();
  assert.equal((await first).success, true);
  const answer = await second;
  assert.deepEqual([extras(w), answer.success, answer.data.state, answer.error.code], [['confirmTx', 'broadcastTx'], false, 'unknown', 'outcome_unknown'], answer.error.message);
});
