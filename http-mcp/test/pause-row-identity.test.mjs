import test from 'node:test';
import assert from 'node:assert/strict';
import { dirname } from 'node:path';
import { createStopGuard } from '../src/stop-guard.mjs';
import { purchasePause } from './helpers/purchase-pause.mjs';

const order = { operationId: 'order', route: 'intent/sign' };

test('startup keeps the general observation identity and renews each purchase', t => {
  const { db, guard, stop } = purchasePause(t);
  const identity = db.prepare('SELECT CAST(rowid AS TEXT) AS id FROM stop_suspensions WHERE operation_id = ?');
  stop();
  guard.start();
  const general = identity.get('*').id, saved = identity.get('order').id;
  guard.start();
  assert.equal(identity.get('*').id, general);
  assert.notEqual(identity.get('order').id, saved);
});

for (const [field, value] of [['route', 'decline'], ['cause', 'seller_stopped'], ['observed_at', '2000-01-01T00:00:00.000Z']]) {
  test(`a changed ${field} keeps a saved pause visible throughout an active click`, t => {
    const { db, guard } = purchasePause(t);
    guard.commitObservation(order);
    const click = guard.beginResume(order);
    click.started();
    assert.equal(guard.isSuspended('order'), false);
    db.prepare(`UPDATE stop_suspensions SET ${field} = ? WHERE operation_id = 'order'`).run(value);
    assert.equal(guard.isSuspended('order'), true);
    click.taken();
    click.ended();
    assert.equal(guard.isSuspended('order'), true);
  });
}

test('a seller observation saved again in the same tick has its own identity', t => {
  const { db, guard, path, rows } = purchasePause(t);
  const observer = createStopGuard({ db, stopped: () => false, dataDir: dirname(path), now: () => 1000 });
  observer.noteObserved(order);
  db.prepare("UPDATE stop_suspensions SET rowid = 1 WHERE operation_id = 'order'").run();
  const click = guard.beginResume(order);
  click.started();
  db.prepare("DELETE FROM stop_suspensions WHERE operation_id = 'order'").run();
  observer.noteObserved(order);
  assert.equal(guard.isSuspended('order'), true);
  click.taken();
  click.ended();
  assert.deepEqual(rows(), [['order', order.route]]);
});
