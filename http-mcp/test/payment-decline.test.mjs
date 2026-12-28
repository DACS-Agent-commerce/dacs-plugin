import './helpers/lift-purchase-hold.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';

const { NOTHING_SENT, assertHeldActions, assertShownUnknown, left, unresolved, world } = await import('./payment-checks.mjs');

test('a declined payment or a wallet locked during the approval leaves the purchase open and uses nothing up', async (t) => {
  const stops = { user_rejected: () => false, locked: (_request, session) => { session.lock(); return true; } };
  for (const [code, approve] of Object.entries(stops)) for (const restarted of [false, true]) {
    await t.test(`${code}${restarted ? ' and a restart' : ''}`, async (t) => {
      const { w, p, order } = await world(t), nonce = w.nonce();
      const answer = await p.pay(order, { approve });
      assert.deepEqual([answer.success, answer.error.code, answer.data.hash], [false, code, undefined]);
      const untouched = () => {
        assert.deepEqual(left(w, p), { ...NOTHING_SENT, dialogs: 1 });
        assert.deepEqual([w.nonce(), p.records(order), w.laneOf(order)], [nonce, [], 'unsigned']);
      };
      untouched();
      await assertShownUnknown(w, order, 'payment_handoff');
      assert.equal((await p.report(order, answer)).status, 'payment_handoff');
      await assertShownUnknown(w, order, 'payment_handoff');
      assert.equal((await w.route(order, 'handoff')).body.payload ?? null, null, 'the payment is handed out once');
      if (restarted) {
        await w.restartApp();
        await assertShownUnknown(w, order, 'payment_handoff');
        await assertHeldActions(w, order);
        assert.equal((await p.report(order, answer)).status, 'payment_handoff');
        assert.equal((await w.route(order, 'protocol/recheck')).body.status, 'payment_handoff');
      }
      await assert.rejects(w.prepare('next'), unresolved(order), 'the wallet stays held until the buyer cancels');
      // After a restart nothing on record shows that no page got this payment, so the cancel is refused and writes nothing.
      const row = w.recovery(order), saved = await w.saved(), { cancelled, status, error } = await w.cancelTool(order);
      assert.deepEqual({ cancelled, status, error }, restarted ? { cancelled: undefined, status: undefined, error: 'recovery_held' } : { cancelled: true, status: 'cancelled', error: undefined });
      for (const { status: shown } of Object.values(await w.statusTools(order))) assert.equal(shown, restarted ? 'payment_handoff' : 'cancelled');
      untouched();
      assert.deepEqual([w.recovery(order), row.state], [row, restarted ? 'recovered' : 'active'], 'the cancel leaves the recovery row as it is');
      if (!restarted) {
        await w.restartApp();
        for (const { status: shown } of Object.values(await w.statusTools(order))) assert.equal(shown, 'cancelled');
        for (const action of ['handoff', 'protocol/recheck']) {
          const { body } = await w.route(order, action);
          assert.equal(body.payload ?? null, null);
          assert.equal(w.status(order), 'cancelled');
        }
        assert.deepEqual(left(w, p), { ...NOTHING_SENT, dialogs: 1 });
        assert.deepEqual([w.nonce(), p.records(order), w.laneOfApp(order)], [nonce, [], 'unsigned']);
        return;
      }
      assert.deepEqual(await w.saved(), saved, 'the refused cancel writes nothing');
      await assertHeldActions(w, order);
      await assert.rejects(w.prepare('next'), unresolved(order));
    });
  }
});
