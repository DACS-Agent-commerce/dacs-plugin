// What the wallet says when the relay refuses a payment or an Agreement CREATE for its room, its connection or its time: at the bind that
// nothing was signed or paid in that step, with the way out, and at every later step that the outcome is unknown.
import test from 'node:test';
import assert from 'node:assert/strict';
import { transactionWallet } from '../helpers/tp1-transaction-wallet.mjs';
import { EmbeddedWalletError, knownRefusal } from '../../public/portal/embedded-wallet/outcome-classes.mjs';

const TEXTS = {
  relay_busy: "This server's connection to the network was in use. Nothing was signed or paid in this step. Cancel this purchase in ChatGPT.",
  journal_capacity: 'This server has no room to record this step. Nothing was signed or paid in this step. Cancel this purchase in ChatGPT.',
  signed_relay_payment_window_ended: 'The time for this payment is over. Nothing was signed or paid in this step. Cancel this purchase in ChatGPT and prepare a new one if you still want to buy.',
};
const AGREEMENT_TEXTS = {
  relay_busy: "This server's connection to the network was in use. Nothing was signed or paid in this step. Check the purchase page again.",
  journal_capacity: 'This server has no room to record this step. Nothing was signed or paid in this step. Check the purchase page again.',
};
const refuseAt = (w, phase, code) => { w.phase = name => (name === phase ? Response.json({ error: code, message: 'TEXT OF THE SERVER' }, { status: 409 }) : undefined); };

for (const kind of ['pay', 'create']) {
  for (const [code, text] of Object.entries(kind === 'create' ? AGREEMENT_TEXTS : TEXTS)) {
    test(`${kind}: ${code} at the bind says that nothing was signed or paid and how to go on`, async t => {
      const w = await transactionWallet(t, kind);
      refuseAt(w, 'bind', code);
      const answer = await w.send();
      assert.deepEqual([answer.success, answer.error, answer.data], [false, { code, message: text }, { lane: w.lane, state: 'held' }]);
      assert.deepEqual([w.inputs, w.posts, w.rows()], [[], [], []]);
      assert.doesNotMatch(text, /try again|shortly|retry/i);
    });

    test(`${kind}: ${code} at a later step leaves the outcome unknown`, async t => {
      for (const phase of ['signature', 'broadcast']) {
        const w = await transactionWallet(t, kind);
        refuseAt(w, phase, code);
        const answer = await w.send();
        assert.deepEqual([answer.success, answer.error.code, answer.error.cause, answer.data.state], [false, 'outcome_unknown', undefined, 'unknown'], phase);
        assert.doesNotMatch(answer.error.message, /Nothing was|TEXT OF THE SERVER/);
        w.restore();
      }
    });
  }
}

test('create: a payment-window code at the bind returns the generic refusal', async t => {
  const w = await transactionWallet(t, 'create');
  refuseAt(w, 'bind', 'signed_relay_payment_window_ended');
  const answer = await w.send();
  assert.deepEqual([answer.success, answer.error, answer.data],
    [false, { code: 'signed_relay_payment_window_ended', message: 'The wallet refused this request. Nothing was sent.' }, { lane: w.lane, state: 'held' }]);
  assert.deepEqual([w.inputs, w.posts, w.rows()], [[], [], []]);
});

test('a code counts as a refusal of the bind only when the relay gave it there', () => {
  for (const code of Object.keys(TEXTS)) {
    const error = extra => Object.assign(new EmbeddedWalletError(code, ''), extra);
    assert.deepEqual([{ fromRelay: true, atBind: true }, { fromRelay: true }, { atBind: true }, {}].map(extra => knownRefusal(error(extra))), [code, null, null, null], code);
  }
  assert.equal(knownRefusal(Object.assign(new EmbeddedWalletError('made_up', ''), { fromRelay: true, atBind: true })), null);
});
