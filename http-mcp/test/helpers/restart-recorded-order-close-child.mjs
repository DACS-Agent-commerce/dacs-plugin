// End the process at a known point in a recorded cancellation over the parent's two stores.
import assert from 'node:assert/strict';
import { writeSync } from 'node:fs';
import { createCoordinateStore } from '@kynesyslabs/dacs-client';
import { openDurableWalletJournal } from '@kynesyslabs/dacs-client/wallet/durable-journal';
import { createAccountService } from '../../src/accounts.mjs';
import { createOperationStore } from '../../src/operations.mjs';
import { createAgreementCreateDelivery } from '../../src/portal/agreement-create-delivery.mjs';
import { createRestartCancel } from '../../src/sdk/restart-readback.mjs';
import { openDatabase } from '../../src/store/database.mjs';
import { createSignedLaneReader } from '../../src/wallet/signed-relay-admission.mjs';

const { path, journalPath, owner, binding, cause, at, point } = JSON.parse(process.argv[2]);
const db = openDatabase(path), now = () => at, { operationId } = owner;
const journal = openDurableWalletJournal({ path: journalPath, mode: 'open' });
const ops = createOperationStore({ db, handoffSecret: 'TEST-recorded-cancel'.repeat(2), now });
const signedLane = createSignedLaneReader({ db, now });
const delivery = createAgreementCreateDelivery({ db, gates: {}, signedLane, now });

function end(stage) {
  assert.equal(ops.get(owner.accountId, operationId).status, 'cancelled');
  assert.equal(db.prepare('SELECT state FROM purchase_session_recovery WHERE operation_id = ?').get(operationId).state,
    stage === 'transition' ? 'recovered' : 'terminal');
  writeSync(1, stage);
  process.kill(process.pid, 'SIGKILL');
}

const cancel = createRestartCancel({
  db, accounts: createAccountService({ db }), held: new Map([[operationId, cause]]), now, stopped: () => false,
  currentBindingDigest: () => binding, coordinates: createCoordinateStore({ db }), deliveryOf: () => delivery,
  signedLaneOf: () => signedLane, journalOf: () => journal,
  ops: { ...ops, transition(...args) {
    const changed = ops.transition(...args);
    if (point === 'transition') end(point);
    return changed;
  } },
  starts: { revoke: () => end('commit') },
});
await cancel(owner);
assert.fail('expected a recorded cancellation');
