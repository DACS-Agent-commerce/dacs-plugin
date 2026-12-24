// Worker thread for two-connection SQLite race tests: runs an action on its own database connection
// and synchronizes with the main thread via SharedArrayBuffer while holding a write transaction.
import { parentPort, workerData } from 'node:worker_threads';
import { openDatabase } from '../../src/store/database.mjs';
import { createApprovalWithdrawal } from '../../src/sdk/approval-withdrawal.mjs';
import { createAgreementCreateDelivery } from '../../src/portal/agreement-create-delivery.mjs';
import { createSignedLaneReader } from '../../src/wallet/signed-relay-admission.mjs';

const { databasePath, action, operationId, accountId, nowMs, sab, holdMs = 40, retireArgs } = workerData;
const gate = sab ? new Int32Array(sab) : null;
const db = openDatabase(databasePath);

function holdInsideTx() {
  if (!gate) return;
  Atomics.store(gate, 0, 1);
  Atomics.notify(gate, 0);
  // Keep the write transaction open briefly so the other connection blocks on SQLite's write lock.
  Atomics.wait(gate, 1, 0, holdMs);
}

try {
  if (action === 'withdraw-hold') {
    const withdraw = createApprovalWithdrawal({ db, now: () => { holdInsideTx(); return nowMs; } });
    parentPort.postMessage({ ok: true, result: withdraw(operationId, accountId) });
  } else if (action === 'withdraw-wait') {
    const withdraw = createApprovalWithdrawal({ db, now: () => nowMs });
    if (gate) Atomics.wait(gate, 0, 0, 5000);
    parentPort.postMessage({ ok: true, result: withdraw(operationId, accountId) });
  } else if (action === 'retire-hold' || action === 'retire-wait') {
    const signedLane = createSignedLaneReader({ db });
    let held = false;
    const delivery = createAgreementCreateDelivery({
      db, starts: { current: () => null, get: () => null }, signedLane,
      gates: { purchasesOn: () => true, stopped: () => false, bindingCause: () => null, pathHeld: () => false },
      now: () => {
        if (action === 'retire-hold' && !held) { held = true; holdInsideTx(); }
        return nowMs;
      },
    });
    if (action === 'retire-wait' && gate) Atomics.wait(gate, 0, 0, 5000);
    parentPort.postMessage({ ok: true, result: delivery.retire(retireArgs) });
  } else {
    throw new Error(`unknown action: ${action}`);
  }
} catch (error) {
  if (gate && Atomics.load(gate, 0) === 0) {
    Atomics.store(gate, 0, 1);
    Atomics.notify(gate, 0);
  }
  parentPort.postMessage({ ok: false, code: error?.code ?? null, causeCode: error?.causeCode ?? null, message: error?.message ?? String(error) });
} finally {
  if (db.isOpen) db.close();
}
