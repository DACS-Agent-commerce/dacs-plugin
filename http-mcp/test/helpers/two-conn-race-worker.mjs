// Worker thread for two-connection SQLite race tests: runs an action on its own database connection
// and synchronizes with the main thread (two-conn-race.mjs) via SharedArrayBuffer. A `-hold` action keeps its write
// transaction open; a `-wait` action begins while the main thread holds its own and answers `waited`, whether its
// transaction opened only after the main thread let go.
import { parentPort, workerData } from 'node:worker_threads';
import { openDatabase } from '../../src/store/database.mjs';
import { createApprovalWithdrawal } from '../../src/sdk/approval-withdrawal.mjs';
import { createAgreementCreateDelivery } from '../../src/portal/agreement-create-delivery.mjs';
import { createOperationStore } from '../../src/operations.mjs';
import { createSignedLaneReader } from '../../src/wallet/signed-relay-admission.mjs';
import { endGate } from './spent-proof.mjs';
import { GATE, HOLD_MS, LIMIT_MS, raise } from './two-conn-race.mjs';

const { databasePath, action, operationId, accountId, nowMs, sab, retireArgs } = workerData;
const gate = new Int32Array(sab), holds = action.endsWith('-hold');
const db = openDatabase(databasePath);
let entered = false, waited = false;

// Runs at the first read or clock call inside the write transaction.
function inTransaction() {
  if (entered || !db.isTransaction) return;
  entered = true;
  if (!holds) { waited = Atomics.load(gate, GATE.letGo) === 1; return; }
  raise(gate, GATE.held);
  Atomics.wait(gate, GATE.never, 0, HOLD_MS);
}

function run() {
  const now = () => { inTransaction(); return nowMs; };
  if (action.startsWith('withdraw-')) return createApprovalWithdrawal({ db, now })(operationId, accountId);
  if (!action.startsWith('retire-')) throw new Error(`unknown action: ${action}`);
  const signedLane = createSignedLaneReader({ db });
  return createAgreementCreateDelivery({
    db, starts: { current: () => null, get: () => null }, signedLane: (input) => { inTransaction(); return signedLane(input); }, now,
    gates: { purchasesOn: () => true, stopped: () => false, bindingCause: () => null, pathHeld: () => false,
      endRetired: endGate({ db, ops: createOperationStore({ db, handoffSecret: 'TEST-'.repeat(8) }), now: () => nowMs }) },
  }).retire(retireArgs);
}

const answer = (fields) => parentPort.postMessage({ ...fields, ...(!holds && { waited }) });
try {
  parentPort.postMessage({ ready: true });
  Atomics.wait(gate, holds ? GATE.begun : GATE.held, 0, LIMIT_MS);
  if (!holds) raise(gate, GATE.begun);
  answer({ ok: true, result: run() });
} catch (error) {
  // The main thread may be blocked on either flag; the answer then shows the reason.
  raise(gate, GATE.held);
  raise(gate, GATE.begun);
  answer({ ok: false, code: error?.code ?? null, causeCode: error?.causeCode ?? null, message: error?.message ?? String(error) });
} finally {
  if (db.isOpen) db.close();
}
