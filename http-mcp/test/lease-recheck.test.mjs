// The page's check of a payment whose lease was given back, in the whole app. Only a check that read the node starts a waiting time.
import test from 'node:test';
import assert from 'node:assert/strict';
import { unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import './helpers/lift-purchase-hold.mjs';

const { paidPurchase } = await import('./helpers/paid-readback-world.mjs');
const { postJson } = await import('./helpers/switch-on-world.mjs');
const { RECHECK_BOUNDS } = await import('../src/sdk/restart-readback.mjs');

// The rows of a payment grant whose lease was given back, written through the store's own rules.
function returnedGrant(db, { operationId, accountId, wallet }) {
  const key = 'ab'.repeat(32), hash = 'cd'.repeat(32), at = Date.now() - 1000;
  db.prepare(`INSERT INTO signed_relay_grants
    (capability_hash,operation_id,account_id,wallet,kind,approved_hash,issuer,expires_at,lane_stage,first_signed_phase,signed_at,lease_hash)
    VALUES (?,?,?,?,'pay',?,'handoff',?,'signed','bind',?,?)`).run(key, operationId, accountId, wallet, hash, at + 600000, at, hash);
  for (const [phase, digit] of [['bind', '0'], ['signature', '1']]) db.prepare('INSERT INTO signed_relay_auth VALUES (?,?,?,?,?)').run(digit.repeat(64), key, hash, phase, at);
  db.prepare('UPDATE signed_relay_grants SET given_back_at=?, expires_at=?').run(at + 1, at + 1);
}

test('a check that meets a stop reads nothing and the next click may check at once', async t => {
  const p = await paidPurchase(t, { reported: false, settings: { intentApproval: 'on', portalAutoAdvance: 'off' } });
  const { db } = p.w.h.app, kill = join(p.w.h.config.dataDir, 'KILL'), token = p.services().ops.handoffTokenFor(p.operationId);
  returnedGrant(db, p);
  const click = async () => (await postJson(p.w.h, `/portal/api/purchase/${p.operationId}/protocol/recheck`, { token })).body;
  // The app's clock. `atRead` is called with the number of each reading, so a stop can come at any moment of a click.
  const real = Date.now;
  let offset = 0, reads = 0, atRead = null;
  t.mock.method(Date, 'now', () => {
    reads += 1;
    atRead?.(reads);
    return real.call(Date) + offset;
  });
  const first = await click(), count = reads;
  assert.equal(first.verification.outcome, 'unknown');
  const waiting = (await click()).verification;
  assert.equal(waiting.outcome, 'recheck_paused');
  assert.ok(waiting.retryAfterMs > 0 && waiting.retryAfterMs <= RECHECK_BOUNDS.maxPauseMs);

  let met = 0;
  for (let moment = 1; moment <= count; moment += 1) {
    offset += RECHECK_BOUNDS.maxPauseMs + 1000;
    reads = 0;
    atRead = number => { if (number === moment) writeFileSync(kill, ''); };
    const { verification } = await click();
    atRead = null;
    unlinkSync(kill);
    db.exec('DELETE FROM stop_suspensions');
    if (verification?.outcome !== 'readback_only') continue;
    met += 1;
    assert.equal((await click()).verification.outcome, 'unknown', 'moment ' + moment);
  }
  assert.ok(met > 0, 'no stop came between the click and its check');
  assert.deepEqual([p.node.sent, p.w.captured.walletRequests], [[], []]);
});
