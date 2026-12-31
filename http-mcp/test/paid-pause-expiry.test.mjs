import test from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { paidPurchase } from './helpers/paid-readback-world.mjs';
import { postJson } from './helpers/switch-on-world.mjs';
import { toolRaw } from './helpers/flows.mjs';

test('after KILL and link expiry only automatic delivery completes the saved verified payment', async t => {
  const p = await paidPurchase(t, {
    settings: { intentApproval: 'on', portalAutoAdvance: 'off' },
    async delivery({ id }) {
      const stage = p.deliveries.length === 1 ? 'payment-observed' : 'delivered';
      const { state, status } = read();
      p.services().ops.transition(id, status, status, {
        event: 'seller_answer', state: { protocol: { ...state.protocol, stage } },
      });
    },
  });
  const { w, operationId: id, accountId } = p;
  const read = () => p.services().ops.get(accountId, id);
  const retry = async () => {
    const loop = p.services().switchOn.routeInputs.portal.restartCheck;
    await loop.retryPaid(new AbortController().signal, 20);
    await loop.drain();
  };
  assert.equal((await p.verify()).verification.outcome, 'verified');
  assert.equal(read().state.protocol.stage, 'payment-observed');
  const kill = join(w.h.config.dataDir, 'KILL');
  writeFileSync(kill, 'stop');
  const { db } = w.h.app;
  db.prepare('UPDATE operations SET updated_at=? WHERE id=?').run(new Date(Date.now() - 60_000).toISOString(), id);
  await retry();
  assert.ok(p.services().stopGuard.isSuspended(id));
  db.prepare('UPDATE operations SET updated_at=? WHERE id=?').run(new Date().toISOString(), id);
  unlinkSync(kill);
  // Expire only this handoff. The chat session can still read as its owner.
  db.prepare('UPDATE operations SET handoff_expires_at=? WHERE id=?').run(new Date(Date.now() - 1).toISOString(), id);
  const token = p.services().ops.handoffTokenFor(id);
  const page = path => postJson(w.h, '/portal/api/purchase/' + id + '/' + path, { token, resume: true });
  assert.equal((await page('protocol/recheck')).status, 404);
  for (let i = 0; i < 2; i++) {
    const { structuredContent: saved } = await toolRaw(w.h, p.buyer.user, 'verify_deal', { operationId: id });
    assert.equal(saved.status, 'settled_verified');
    t.diagnostic('verify_deal ' + (i + 1) + ' outcome ' + saved.verification.outcome);
  }
  assert.deepEqual(p.deliveries, [id]);
  db.prepare('UPDATE operations SET updated_at=? WHERE id=?').run(new Date(Date.now() - 60_000).toISOString(), id);
  await retry();
  await retry();
  assert.deepEqual([w.captured.walletRequests.length, p.node.sent.length, p.deliveries.length - 1, read().state.protocol.stage],
    [0, 0, 1, 'delivered']);
});
