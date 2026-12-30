// A finished Start whose first approval could not be closed and that has one saved renewal, so that the approvals 1 and 'R' are open. For tests.
import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createPayWorld } from './pay-world.mjs';

const { OperationError } = await import('@kynesyslabs/dacs-client');
const { sha256Hex } = await import('@kynesyslabs/dacs');
const { replaceReapprovalRound } = await import('../../src/approval-records.mjs');

/** The names of the approvals in `records` that are still open. */
export const openOf = records => ['1', '2', 'R'].filter(name => records[name] && !records[name].closed);

/** Make the template for `openFromTemplate` of pay-world.mjs. */
export async function createOpenTemplate() {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'pay-open-tpl-')));
  chmodSync(dir, 0o700);
  process.on('exit', () => { try { rmSync(dir, { recursive: true, force: true }); } catch {} });
  const world = await createPayWorld({ after() {}, mock: { method(o, n, f) { o[n] = f; } } }, { home: dir });
  try {
    let failures = 0;
    world.on('guard.closeBinding', run => { if (failures++ === 0) throw new OperationError('purchase_journal_conflict', 'purchase_journal_conflict'); return run(); });
    const { startRes, id, operation, priceOs, deadlineAt } = await world.startAnchored();
    assert.deepEqual([startRes.code, operation.status, failures], [null, 'awaiting_approval', 1]);
    await world.journal.withLock(owner => world.journal.updateApprovals(owner, section => {
      const { operationId, listingPin, seller, jobId, expiresAt } = JSON.parse(section.approvals[id][1].binding);
      const { sessionPublicKey } = operation.state.protocol.sessionDelegation.payload;
      return replaceReapprovalRound(section, { purchaseId: id, binding: { round: 1, operationId, sessionPublicKey, messageSha256: sha256Hex('renewal'), listingPin, seller, jobId, expiresAt } });
    }));
    return { dir, id, priceOs, deadlineAt, startAt: world.clock.now() };
  } finally { await world.close(); }
}
