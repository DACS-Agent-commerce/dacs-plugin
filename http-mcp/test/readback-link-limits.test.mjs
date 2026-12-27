// What a purchase link that only reads back still allows: it needs a readable creation time, and a settled purchase takes no new
// wallet report over it.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDatabase } from '../src/store/database.mjs';
import { createAccountService } from '../src/accounts.mjs';
import { createOperationStore, purchaseLinkAccess } from '../src/operations.mjs';
import { createPurchaseReportRecorder } from '../src/portal/purchase-report-evidence.mjs';

const CREATED = Date.UTC(2026, 0, 1), ENDED = CREATED + 60_000, LATER = ENDED + 60_000, HASH = 'a'.repeat(64);
const iso = ms => new Date(ms).toISOString();

test('an ended link reads back only while the time its purchase was created can be read', () => {
  const operation = { kind: 'purchase', status: 'payment_handoff', createdAt: iso(CREATED), handoffExpiresAt: iso(ENDED) };
  const access = changed => purchaseLinkAccess({ ...operation, ...changed }, () => LATER);
  assert.equal(access({}), 'readback');
  for (const createdAt of [undefined, null, '', 'yesterday', '2026-01-01', CREATED, iso(CREATED).replace('Z', '+00:00')]) assert.equal(access({ createdAt }), null, String(createdAt));
  assert.equal(access({ createdAt: iso(ENDED) }), null, 'a link that was never open');
});

test('a settled purchase whose link reads back keeps its reports and takes no new one', t => {
  const dir = mkdtempSync(join(tmpdir(), 'dacs-readback-link-')), db = openDatabase(join(dir, 'state.db'));
  t.after(() => { db.close(); rmSync(dir, { recursive: true, force: true }); });
  const now = () => CREATED, ops = createOperationStore({ db, handoffSecret: 'h'.repeat(40), now });
  const accountId = createAccountService({ db, builtinIssuer: 'builtin', now }).resolveFromToken({ issuer: 'external', subject: 'buyer' }).id;
  const { operation, handoffToken: token } = ops.createIdempotent({ accountId, kind: 'purchase', idempotencyKey: 'TEST', request: {}, status: 'payment_handoff',
    terms: { buyer: { wallet: 'wallet-buyer' }, protocol: {} }, termsHash: 'terms-hash', expiresAt: iso(ENDED), state: { protocol: { stage: 'delivery-pending' } } });
  db.prepare('UPDATE operations SET handoff_expires_at = ? WHERE id = ?').run(iso(ENDED), operation.id);
  const recorder = createPurchaseReportRecorder({ db, ops, now: () => LATER }), rows = () => db.prepare('SELECT tx_hash, wallet_error FROM purchase_wallet_reports').all().map(row => ({ ...row }));
  const access = () => purchaseLinkAccess(ops.get(accountId, operation.id), () => LATER);
  assert.equal(access(), 'readback');
  assert.equal(recorder.record({ operationId: operation.id, token, txHash: HASH }).walletReports.length, 1, 'an open payment still takes a report');
  db.prepare("UPDATE operations SET status = 'settled_verified' WHERE id = ?").run(operation.id);
  assert.equal(access(), 'readback', 'the delivery is still open');
  const before = rows();
  for (const report of [{ txHash: 'b'.repeat(64) }, { walletError: 'TEST late' }, { txHash: HASH }]) {
    assert.throws(() => recorder.record({ operationId: operation.id, token, ...report }), { code: 'invalid_report' });
  }
  assert.deepEqual(rows(), before);
});
