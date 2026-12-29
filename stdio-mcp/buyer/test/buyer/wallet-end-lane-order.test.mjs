import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { recordedOrder } from './recorded-order.mjs';

test('wallet proof matches later order bytes on either side of the signed record', async t => {
  const { world, id, resume } = await recordedOrder(t);
  const { durableJournal, journal, ledger, readers } = world;
  assert.equal((await resume(world)).status, 'order_recorded_never_paid');
  const { debits } = await world.saved(id);
  const first = 'earlier/dispatch', last = 'trailing/dispatch';
  await durableJournal.put(first, {});
  const later = await world.startAnchored('second-report', { newPurchase: true });
  assert.equal(later.startRes.code, null, later.startRes.error?.stack);
  assert.notEqual(later.id, id);
  const before = world.effects();
  const verify = () => journal.withLock(owner => readers.walletEnding.verify({ owner, journal, ledger, id }));
  const { hash } = later.operation.state.protocol.agreement.signedProjection;
  const [key, signed] = (await durableJournal.entries()).find(([, row]) => row.lane === world.laneKey
    && row.state === 'signed' && row.kind === 'create' && JSON.parse(Buffer.from(row.bytes, 'base64')).hash === hash);
  const tx = JSON.parse(Buffer.from(signed.bytes, 'base64'));
  const handoff = readers.history(id).find(row => row.type === 'payment_handoff');
  assert.equal(tx.content.nonce, handoff.data.expectedNonce);
  const dispatch = { lane: signed.lane, state: 'dispatch-started', kind: 'create', bytes: signed.bytes, artifactHash: signed.artifactHash };
  await durableJournal.put(last, dispatch);
  await verify();
  tx.content.to = 'other';
  const bytes = Buffer.from(JSON.stringify(tx));
  await durableJournal.put(first, { ...dispatch, bytes: bytes.toString('base64'), artifactHash: createHash('sha256').update(bytes).digest('hex') });
  await assert.rejects(verify(), /wallet_close_unproven/);
  await durableJournal.put(first, dispatch);
  const keys = (await durableJournal.entries()).map(([name]) => name);
  assert.ok(keys.indexOf(first) < keys.indexOf(key) && keys.indexOf(key) < keys.indexOf(last));
  await verify();
  assert.deepEqual((await world.saved(id)).debits, debits);
  assert.equal(world.count('service.cancel'), 1);
  assert.deepEqual(world.effects(), before);
});
