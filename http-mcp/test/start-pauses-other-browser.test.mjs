// The embedded wallet tells the relay's refusal of this browser by its own code, which the page shows as "Open this purchase in the
// browser where you signed in", and any other failed node read as an unreachable node. The reads go through the real SDK and transport.
import test from 'node:test';
import assert from 'node:assert/strict';
import { transactionWallet } from './helpers/tp1-transaction-wallet.mjs';

const { Demos } = await import('../public/portal/embedded-wallet/demos-runtime.mjs');
const SENTENCE = 'Open this purchase in the browser where you signed in. This browser cannot use your wallet for it.';
const denied = () => Response.json({ error: 'relay_access_denied', message: 'relay access denied' }, { status: 403 });

// `read` is the node read that reaches the relay, which `answer` stands for; the other reads keep the helper's answers.
async function relayAnswering(t, kind, read, answer) {
  const w = await transactionWallet(t, kind, { extend: (Runtime) => class extends Runtime {
    async nodeCall(name, data) { return name === read ? Demos.prototype.nodeCall.call(this, name, data) : super.nodeCall(name, data); }
  } });
  const asked = [];
  w.receive = (init) => { asked.push(JSON.parse(init.body).params[0].message); return answer(); };
  return { w, asked, answer: await w.send() };
}

for (const [kind, reads] of [['pay', ['getNetworkParameters', 'getNetworkInfo']], ['create', ['getNetworkInfo', 'getAddressNonce', 'getNetworkParameters']]]) {
  for (const read of reads) {
    test(`a ${kind} whose ${read} the relay refuses for this browser names that refusal, signs nothing and asks once`, async (t) => {
      const { w, asked, answer } = await relayAnswering(t, kind, read, denied);
      assert.deepEqual([answer.success, answer.error.code, answer.data.state], [false, 'relay_access_denied', 'held']);
      assert.deepEqual(asked, [read]);
      assert.deepEqual([w.events.includes('sign'), w.posts], [false, []]);
    });
  }
}

test('a node read that fails in another way is still told as an unreachable node', async (t) => {
  for (const answer of [() => Response.json({ error: 'TEST' }, { status: 401 }), () => Response.json({ error: 'TEST' }, { status: 404 }), () => Response.json({ result: 200 })]) {
    const { w, answer: told } = await relayAnswering(t, 'pay', 'getNetworkParameters', answer);
    assert.deepEqual([told.error.code, told.data.state, w.posts], ['upstream_unavailable', 'held', []]);
    w.restore();
  }
});

test('a network binding that the relay refuses for this browser carries the sentence for the buyer', async (t) => {
  const w = await transactionWallet(t, 'create', { profile: 'devnet-agreement' });
  w.phase = () => denied();
  const answer = await w.send({ ...w.effect, approvalRefresh: async () => true });
  assert.deepEqual([answer.error.code, answer.error.message], ['relay_access_denied', SENTENCE]);
  assert.deepEqual([w.events.includes('sign'), w.posts], [false, []]);
});
