// Test-only preload: exits the process directly after a named saved purchase step is committed.
// Changes no answer and names no product switch.
import fs from 'node:fs';
import { DatabaseSync } from 'node:sqlite';

const step = process.env.DACS_TEST_STOP_AT_STEP;
const ackFile = process.env.DACS_TEST_STOP_ACK_FILE;
const journalPath = process.env.DACS_TEST_STOP_JOURNAL_PATH;
const PAYMENTS_ROUTE = '/dacs/v1/payments';

if (step) {
  if (process.env.NODE_ENV !== 'test') throw new Error('test process required');

  let stopping = false;
  let lastDb = null;

  function readPaymentIntentState(operationId) {
    if (!journalPath || !fs.existsSync(journalPath)) return null;
    try {
      const doc = JSON.parse(fs.readFileSync(journalPath, 'utf8'));
      return doc?.useIntents?.[operationId]?.['2:payment']?.writeState ?? null;
    } catch {
      return null;
    }
  }

  function paymentClaimEntries(protocol) {
    const handoffs = protocol?.delegatedCommandHandoffs;
    if (!handoffs || typeof handoffs !== 'object') return [];
    return Object.values(handoffs).filter(entry => entry?.route === PAYMENTS_ROUTE);
  }

  function matches(row, db) {
    const state = JSON.parse(row.state || '{}');
    const protocol = state.protocol ?? {};
    const stage = protocol.stage ?? null;
    switch (step) {
      case 'payment_handoff': {
        if (row.status !== 'payment_handoff') return null;
        if (readPaymentIntentState(row.id) === 'issued') return null;
        return { operationId: row.id, status: row.status, stage };
      }
      case 'payment_handoff-claimed': {
        if (row.status !== 'payment_handoff') return null;
        if (readPaymentIntentState(row.id) !== 'issued') return null;
        return { operationId: row.id, status: row.status, stage, writeState: 'issued' };
      }
      case 'payment_uncertain':
        return row.status === 'payment_uncertain' ? { operationId: row.id, status: row.status, stage } : null;
      case 'broadcast_reported': {
        if (row.status !== 'broadcast_reported') return null;
        const coord = db.prepare('SELECT reported_tx_hash FROM write_coordinates WHERE operation_id = ?').get(row.id);
        if (!coord?.reported_tx_hash) return null;
        return { operationId: row.id, status: row.status, stage, reportedTxHash: coord.reported_tx_hash };
      }
      case 'settled_verified':
        return row.status === 'settled_verified' && stage === 'seller-committed'
          ? { operationId: row.id, status: row.status, stage } : null;
      case 'payment-observed':
        return row.status === 'settled_verified' && stage === 'payment-observed' && paymentClaimEntries(protocol).length === 0
          ? { operationId: row.id, status: row.status, stage } : null;
      case 'payment-observed-claimed':
        return row.status === 'settled_verified' && stage === 'payment-observed'
          && paymentClaimEntries(protocol).some(entry => entry?.stage === 'pending')
          ? { operationId: row.id, status: row.status, stage } : null;
      case 'native-payment-evidence-held':
        return row.status === 'settled_verified' && stage === 'native-payment-evidence-held'
          ? { operationId: row.id, status: row.status, stage } : null;
      case 'payment-evidenced':
        return row.status === 'settled_verified' && stage === 'payment-evidenced'
          ? { operationId: row.id, status: row.status, stage } : null;
      case 'delivery-ready-held':
        return row.status === 'settled_verified' && stage === 'delivery-ready' && Boolean(protocol.delivery?.evidenceHold)
          ? { operationId: row.id, status: row.status, stage } : null;
      case 'delivery-ready':
        return row.status === 'settled_verified' && stage === 'delivery-ready' && !protocol.delivery?.evidenceHold
          ? { operationId: row.id, status: row.status, stage } : null;
      case 'delivered':
        return row.status === 'settled_verified' && stage === 'delivered'
          ? { operationId: row.id, status: row.status, stage } : null;
      default:
        throw new Error(`unknown stop-at-step target: ${step}`);
    }
  }

  function finish(hit) {
    if (stopping) return;
    stopping = true;
    if (ackFile) {
      fs.writeFileSync(ackFile, JSON.stringify({ step, ...hit }) + '\n', { mode: 0o600 });
    }
    process.exit(42);
  }

  function checkDb(db) {
    if (stopping || !db) return;
    let rows;
    try {
      const hasOps = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'operations'").get();
      if (!hasOps) return;
      lastDb = db;
      rows = db.prepare('SELECT id, status, state FROM operations').all();
    } catch {
      return;
    }
    for (const row of rows) {
      const hit = matches(row, db);
      if (hit) finish(hit);
    }
  }

  const origExec = DatabaseSync.prototype.exec;
  DatabaseSync.prototype.exec = function exec(sql) {
    const out = origExec.call(this, sql);
    if (!stopping && typeof sql === 'string' && /\bCOMMIT\b/i.test(sql)) {
      checkDb(this);
    }
    return out;
  };

  if (step === 'payment_handoff-claimed') {
    const origRename = fs.renameSync;
    fs.renameSync = function renameSync(from, to) {
      const out = origRename.call(this, from, to);
      if (!stopping && journalPath && to === journalPath && lastDb) checkDb(lastDb);
      return out;
    };
    const origWrite = fs.writeFileSync;
    fs.writeFileSync = function writeFileSync(target, data, opts) {
      const out = origWrite.call(this, target, data, opts);
      if (!stopping && journalPath && target === journalPath && lastDb) checkDb(lastDb);
      return out;
    };
  }
}
