// Stop-file checks around the `sign` step of a staged Start, plus plain single-sentence status text for a paused
// purchase on both the purchase page and the chat, stating only what saved records prove.
import { refused, stagedWorld } from './helpers/staged-start-world.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createStopFileCheckSync } from '../src/stop-file.mjs';
import { createStopGuard } from '../src/stop-guard.mjs';
import { createLogger } from '../src/util/log.mjs';
import { canonicalize } from '@kynesyslabs/dacs';
import { sha256Hex } from '../src/util/ids.mjs';
import { TP1_APPROVED_IDENTITY_RECORD } from '@kynesyslabs/dacs/wire';

const { admittedSessionWorld, SELLER, LISTING } = await import('./helpers/admitted-session.mjs');
const { toolRaw } = await import('./helpers/flows.mjs');
const { saveRow } = await import('./helpers/switch-on-world.mjs');

const SILENT_LOGGER = createLogger({ level: 'error', sink: () => {} });
const STOPPED = [409, 'writes_stopped'];
const SUSPENDED = [409, 'writes_suspended'];
const { chainIdentity: CHAIN, network: NETWORK } = TP1_APPROVED_IDENTITY_RECORD;

async function stopSignWorld(t) {
  const dataDir = mkdtempSync(join(tmpdir(), 'dacs-kill-sign-'));
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  const stopped = createStopFileCheckSync({ dataDir, logger: SILENT_LOGGER });
  let guard = null;
  const guardProxy = {
    stoppedNow: (...a) => guard.stoppedNow(...a),
    rawStopped: (...a) => guard.rawStopped(...a),
    isSuspended: (...a) => guard.isSuspended(...a),
    afterAuthorization: (...a) => guard.afterAuthorization(...a),
    beginResume: (...a) => guard.beginResume(...a),
    checkEffect: (...a) => guard.checkEffect(...a),
    commitObservation: (...a) => guard.commitObservation(...a),
    noteObserved: (...a) => guard.noteObserved(...a),
    status: (...a) => guard.status(...a),
    start: (...a) => guard.start(...a),
    middleware: (opts) => (req, res, next) => guard.middleware(opts)(req, res, next),
  };
  const world = await stagedWorld(t, { routerOptions: { stopGuard: guardProxy } });
  guard = createStopGuard({ stopped, db: world.db, dataDir, now: () => world.clock.at, logger: SILENT_LOGGER });
  guard.start();
  const killPath = join(dataDir, 'KILL');
  const installKill = () => writeFileSync(killPath, '');
  const removeKill = () => rmSync(killPath, { force: true });
  const pauseRows = () => world.db.prepare('SELECT * FROM stop_suspensions WHERE operation_id = ?').all(world.id);
  return { world, installKill, removeKill, pauseRows, guard };
}

test('stop file right before signing refuses sign, saves one pause, and lets a clicked Start continue once without double send', async (t) => {
  const s = await stopSignWorld(t);
  await s.world.openStage('sign');
  s.world.forget();

  // Stop appears right before the wallet signs.
  s.installKill();
  const stoppedRes = await s.world.stage('sign', s.world.signed.sign());
  assert.deepEqual(refused(stoppedRes), STOPPED);
  assert.deepEqual(s.world.actions(), []);
  assert.equal(s.pauseRows().length, 1);

  // Removing stop alone keeps the purchase paused on automatic retry.
  s.removeKill();
  assert.deepEqual(refused(await s.world.stage('sign', s.world.signed.sign())), SUSPENDED);
  assert.deepEqual(s.world.actions(), []);

  // A clicked Start lifts the pause and lets sign finish once.
  const resumed = await s.world.start({ buyerClick: true });
  assert.equal(resumed.status, 200);
  assert.equal(resumed.body.start.resume.kind, 'accepted');
  assert.equal(s.pauseRows().length, 0);
  s.world.forget();
  const completed = await s.world.stage('sign', s.world.signed.sign());
  assert.equal(completed.status, 200);
  assert.deepEqual(s.world.actions(), ['agreementSubmit']);
});

test('stop file right after signing saves the pause, never shows the signed Agreement as nothing happened, and lets Start resume without a second signature', async (t) => {
  const s = await stopSignWorld(t);
  await s.world.openStage('sign');
  s.world.forget();

  // Stop appears right after agreementSubmit saved the signed Agreement.
  s.world.points['agreementSubmit:end'] = () => { s.installKill(); };
  const stoppedRes = await s.world.stage('sign', s.world.signed.sign());
  assert.deepEqual(refused(stoppedRes), STOPPED);
  assert.deepEqual(s.world.actions(), ['agreementSubmit']);
  assert.equal(s.pauseRows().length, 1);
  delete s.world.points['agreementSubmit:end'];

  // The signed Agreement remains saved and is never shown as "nothing happened".
  const savedAfter = JSON.parse(s.world.db.prepare('SELECT state FROM operations WHERE id = ?').get(s.world.id).state);
  assert.ok(savedAfter.protocol?.signatures?.agreement, 'agreement signature stays saved');
  s.removeKill();
  // Clicking Start resumes as `signed` (no second signature required), and completing sign makes no duplicate submission.
  const resumed = await s.world.start({ buyerClick: true });
  assert.equal(resumed.status, 200);
  assert.equal(resumed.body.start.resume.kind, 'signed');
  assert.doesNotMatch(JSON.stringify(resumed.body), /No transaction was signed|nothing happened/i);
  assert.equal(s.pauseRows().length, 0);
  s.world.forget();
  const done = await s.world.stage('sign');
  assert.equal(done.status, 200);
  assert.deepEqual(s.world.actions(), ['agreementSubmit']);
});

test('a paused purchase says in one plain sentence on the page and in chat that it cannot go on by itself, stating only what saved records prove', async (t) => {
  const w = await admittedSessionWorld(t);
  const { db, services } = w.h.app;
  const buyer = await w.linkBuyer();
  const terms = {
    profile: 'dacs-chatgpt-plugin/sr2-wallet-agreement/v1',
    operation: 'purchase',
    network: NETWORK,
    rail: 'demos-native:DEM',
    domain: { network: NETWORK, rail: 'demos-native:DEM', mode: 'public-chain-read', chainIdentity: CHAIN },
    buyer: { accountId: buyer.accountId, wallet: buyer.wallet },
    seller: { claim: SELLER.claim, payee: SELLER.address },
    listing: { listingId: LISTING.listingId, version: LISTING.listingVersion, contentHash: 'a'.repeat(64), anchor: 'fixture' },
    price: { amount: LISTING.pricing.price.amount, currency: 'DEM', amountOs: '2500000000' },
    preparedAt: new Date().toISOString(),
    approvalExpiresAt: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
    protocol: { mode: 'dacs-sr2-wallet-agreement', profile: 'dacs-chatgpt-plugin/sr2-wallet-agreement/v1', jobId: 'job-paused-copy', sellerAgent: 'https://seller.example' },
  };
  const saved = services.ops.createIdempotent({
    accountId: buyer.accountId,
    idempotencyKey: 'key-paused-copy',
    kind: 'purchase',
    request: { key: 'key-paused-copy' },
    status: 'agreement_pending',
    terms,
    termsHash: sha256Hex(canonicalize(terms)),
    state: { protocol: { stage: 'listing-verified', listing: LISTING, attempts: [] } },
    expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
  });
  const opId = saved.operation.id;
  db.prepare('UPDATE operations SET handoff_expires_at = ?, job_id = ? WHERE id = ?').run(new Date(Date.now() + 3_600_000).toISOString(), 'job-paused-copy', opId);
  saveRow(w.h, { operationId: opId, accountId: buyer.accountId, wallet: buyer.wallet });
  services.stopGuard.commitObservation({ operationId: opId, route: 'intent/sign', cause: 'stopped' });

  const viewRes = await fetch(`${w.h.origin}/portal/api/purchase/${opId}/view`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ token: saved.handoffToken }),
  });
  const viewBody = await viewRes.json();
  assert.equal(viewRes.status, 200);
  assert.equal(viewBody.writesSuspended, true);
  const expected = 'This purchase is paused and cannot go on by itself; no wallet fetched its Agreement request and no payment was handed out, so open its page to continue or end it.';
  assert.equal(viewBody.evidence.protocol.next, expected);

  const chat = await toolRaw(w.h, buyer.user, 'get_purchase_status', { operationId: opId });
  assert.equal(chat.structuredContent.next, expected);
});
