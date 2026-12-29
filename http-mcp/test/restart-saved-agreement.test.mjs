// The buyer's resume of a claimed Agreement CREATE after a restart, over the real store and recovery rows. The wallet journal, the
// readback of the chain and the hosted session are simulated, so nothing here can sign, send or ask a seller.
import assert from 'node:assert/strict';
import { generateKeyPairSync, randomUUID, sign } from 'node:crypto';
import test from 'node:test';
import { canonicalize, contentHash, sha256Hex } from '@kynesyslabs/dacs';
import { DACS_SELLER_HTTP_PATHS } from '@kynesyslabs/dacs/wire';
import { agreementRequestHash, createCoordinateStore } from '@kynesyslabs/dacs-client';
import { createOperationStore } from '../src/operations.mjs';
import { purchasePathHeld } from '../src/sdk/purchase-hold.mjs';
import { createRecoveryReaders, createRecoveryRows, recoverAtStartup } from '../src/sdk/purchase-recovery.mjs';
import { createRestartCheck } from '../src/sdk/restart-readback.mjs';
import * as unissued from '../src/sdk/unissued-purchase.mjs';
import { databaseRows } from './helpers/database-rows.mjs';
import { startPortal } from './helpers/portal-world.mjs';
import { savedAgreement } from './helpers/saved-agreement.mjs';
import { openDatabase } from '../src/store/database.mjs';

const NETWORK = 'demos-testnet', CHAIN = 'c'.repeat(64), HELD = 'recovery_readback_only', DIGEST = 'd'.repeat(64), HOUR = 3_600_000;

/** One restarted order whose CREATE a wallet fetched. `finished` is whether its journal record is, `paused` whether a stop paused it. */
async function restartedOrder(t, { finished = true, paused = false, leaseHash = sha256Hex('lease') } = {}) {
  const db = openDatabase(':memory:'), now = Date.now, at = new Date().toISOString(), later = new Date(now() + HOUR).toISOString();
  t.after(() => db.close());
  db.exec('PRAGMA foreign_keys = OFF');
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const signed = message => '0x' + sign(null, Buffer.from(message), privateKey).toString('hex');
  const key32 = publicKey.export({ format: 'der', type: 'spki' }).subarray(-32).toString('hex');
  const id = 'op-' + randomUUID(), accountId = 'acct', wallet = '0x' + key32, writer = 'did:demos:agent:' + key32;
  const planned = savedAgreement({ parties: { buyer: { primaryClaim: writer } } });
  const { draft: artifact, agreementMessage, plan: { agreementHash } } = planned;
  const { jobId, listingRef: listingPin, generatedAt } = artifact, seller = artifact.parties.find(p => p.role === 'seller').primaryClaim;
  const terms = { network: NETWORK, domain: { mode: 'public-chain-read', network: NETWORK, chainIdentity: CHAIN }, protocol: { jobId },
    seller: { claim: seller, payee: artifact.terms.payoutBindings[0].payeeAddress }, buyer: { wallet, accountId },
    price: { ...artifact.terms.price, amountOs: '2500000000' } };
  const logicalAddress = 'dacs3:agreement:' + jobId, nativeAddress = 'stor-' + '1'.repeat(40), planId = 'plan-1';
  const envelopeHash = sha256Hex(canonicalize(artifact));
  const content = { from: wallet, nonce: 1, to: nativeAddress, network: NETWORK, chainIdentity: CHAIN }, hash = sha256Hex(JSON.stringify(content));
  const request = { artifactKind: 'Agreement', network: NETWORK, jobId, owner: writer, logicalAddress, contentHash: agreementHash, envelopeHash, transaction: { content } };
  const requestHash = agreementRequestHash(request), signedTransaction = { hash, content, signature: { type: 'ed25519', data: signed(hash) } };

  const sessionPublicKey = '4'.repeat(64), parties = { buyer: writer, seller, jobId, listingPin };
  const scope = { ...parties, expiresAt: now() + HOUR, contextScopeHash: '3'.repeat(64), agreementHash: null, route: '/dacs/v1/sessions/begin' };
  const proofPayload = { requestId: randomUUID(), ...parties, expiresAt: scope.expiresAt, scopeHash: sha256Hex(canonicalize(scope)) };
  const protocol = { stage: 'agreement-signing', revision: 7, attempts: [], walletAnchorClaimed: true,
    walletAnchor: { logicalAddress, artifact, writer, artifactKind: 'Agreement', jobId, receiptContentHash: agreementHash },
    sessionBegin: { scope, requestId: proofPayload.requestId, proofPayload, buyerProofMessage: 'dacs-session-begin:v1:' + canonicalize(proofPayload), claim: 'did:demos:agent:' + sessionPublicKey },
    sessionDelegation: { payload: { ...parties, sessionPublicKey }, signature: 's' }, delegationMessage: 'm',
    identity: { bundle: { sessionNonce: 'n' }, message: 'm' }, challenge: { sessionNonce: 'n' }, challengeScope: { generatedAt },
    buyerBundle: { sessionNonce: 'n', presentation: { signatures: [{ signature: 's' }] } }, sessionCommandCapability: { token: 't' },
    contextChallenge: { requestId: 'c1', answer: { sessionNonce: 'n' } }, contextAcceptance: { requestId: 'c2', resolved: true },
    planned,
    signatures: { agreement: signed(agreementMessage) } };
  const insert = (table, row) => db.prepare(`INSERT INTO ${table} (${Object.keys(row)}) VALUES (${Object.keys(row).map(() => '?')})`).run(...Object.values(row));
  const owner = { operation_id: id, account_id: accountId, wallet };
  insert('operations', { id, account_id: accountId, kind: 'purchase', idempotency_key: 'k', request_hash: 'r', status: 'agreement_pending', terms: JSON.stringify(terms), terms_hash: contentHash(terms),
    state: JSON.stringify({ protocol }), handoff_token_hash: 'h', handoff_expires_at: later, expires_at: later, created_at: at, updated_at: at, job_id: jobId });
  insert('operation_events', { operation_id: id, seq: 1, at, type: 'protocol_wallet_anchor_claimed', data: JSON.stringify({ planId, nonce: 1, nativeAddress, logicalAddress, agreementHash, requestHash }) });
  insert('agreement_create_deliveries', { ...owner, delivery_id: 'd1', terms_hash: contentHash(terms), kind: 'k', request_bytes: Buffer.from(canonicalize(request)), request_hash: requestHash,
    fee_ceiling_os: '1', state: 'claimed', start_record_id: 's1', claim_expires_at: '1', journal_capability_hash: 'j', created_at: at, claimed_at: at });
  insert('purchase_session_recovery', { ...owner, binding_generation: 'g1', startup_binding_digest: DIGEST, delivery_id: 'd1', start_id: 's1', state: 'active', revision: 1, created_at: at, updated_at: at });
  insert('signed_relay_grants', { ...owner, capability_hash: sha256Hex('cap'), kind: 'create', approved_hash: requestHash, issuer: 'claim', expires_at: 1, lane_stage: 'signed', first_signed_phase: 'bind', signed_at: 1,
    lease_hash: leaseHash, confirmed_hash: hash, confirmed_canonical_hash: sha256Hex(canonicalize(signedTransaction)) });
  if (paused) insert('stop_suspensions', { operation_id: id, observed_at: at, cause: 'stopped_at_start', route: 'startup' });

  const laneKey = 'sr2/wallet/' + JSON.stringify([NETWORK, CHAIN, wallet]), planKey = 'sr2/adapter/' + planId;
  const receipt = { state: 'finalized', observationDisposition: 'established', transactionRef: { value: hash }, nativeAddress, logicalAddress, contentHash: agreementHash, writer, nonce: '1' };
  const sent = { stage: 'sr2-readback-pending', nonce: 1, hash, signedTransaction, approved: { logicalAddress, contentHash: agreementHash, envelopeHash } };
  const lane = { ...sent, stage: 'broadcast-accepted', observation: 'native-read-visible', anchorReceipt: receipt };
  const issued = { planId, stage: 'authorization-issued', logicalAddress, writer, artifactKind: 'Agreement', hash: agreementHash, envelopeHash, artifact };
  const plan = { ...issued, stage: 'verified', transactionHash: hash, authorizedTransaction: signedTransaction };
  const records = new Map([[laneKey, finished ? lane : sent], [planKey, finished ? plan : issued]]);
  const journal = { get: async key => structuredClone(records.get(key)), put: async (key, value) => { records.set(key, structuredClone(value)); },
    entries: async () => structuredClone([...records]), withWalletLock: async (_key, work) => work() };

  const ops = createOperationStore({ db, handoffSecret: '-'.repeat(32), now }), coordinates = createCoordinateStore({ db, now }), held = new Map();
  const readers = { ...createRecoveryReaders({ db, accounts: { walletOwner: () => accountId, walletLinkGeneration: () => 'g1' } }), currentBindingDigest: () => DIGEST,
    readRestartProof: () => ({ requestFetched: true, paymentHandedOut: false }) };
  const recovery = { ...readers, unpaid: input => unissued.unpaidPurchase({ db, coordinates, signedLane: () => 'unsigned', ...input }) };
  const w = { db, id, held, ops, insert, receipt, lane, journal, linked: true, stopped: false, commitment: undefined,
    order: () => ops.get(accountId, id), journalLane: () => records.get(laneKey), row: () => createRecoveryRows({ db }).get(id),
    save: p => db.prepare("UPDATE operations SET state=json_set(state,'$.protocol',json(?)) WHERE id=?").run(JSON.stringify(p), id),
    async restart() {
      held.clear();
      await recoverAtStartup({ descriptor: readers, journal, db, held, logger: { info() {}, warn() {} }, now });
      assert.equal(held.get(id), HELD);
    },
    restartCheck(pathHeld) {
      return createRestartCheck({ db, ops, coordinates, journal, held, deliver: assert.fail, now, stopped: () => w.stopped, linkCurrent: () => w.linked,
        paused: () => Boolean(db.prepare('SELECT 1 FROM stop_suspensions WHERE operation_id=?').get(id)),
        parts: { chain: { network: NETWORK, pinnedIdentity: CHAIN }, openSource: assert.fail, verifyDealOver: assert.fail, pathHeld, recovery,
          openCreateSource: async () => ({ pins: { endpoint: 'http://127.0.0.1', network: NETWORK }, async close() {} }),
          createPurchaseWalletBridge: ({ walletFactory }) => ({ async resume() {
            const copy = walletFactory().journal;
            await copy.put(planKey, plan);
            await copy.put(laneKey, lane);
            return { status: 'native-read-visible' };
          } }),
          readCreateSession: async () => ({ current: () => true, commitment: w.commitment }) } });
    },
    async resume() {
      const check = w.restartCheck(() => false);
      try { return (await check.recheck(w.order(), { resume: true })).outcome; } finally { await check.close(); }
    } };
  await w.restart();
  return w;
}

test('while purchases are held, a manual portal re-check reads the recorded CREATE receipt and leaves the order held', async t => {
  assert.equal(purchasePathHeld(), true);
  const w = await restartedOrder(t), { db, id, ops } = w, token = ops.handoffTokenFor(id);
  db.prepare('UPDATE operations SET handoff_token_hash=? WHERE id=?').run(sha256Hex('dacs-handoff-hash:' + token), id);
  const restartCheck = w.restartCheck(purchasePathHeld);
  const purchases = { portalOperation: ops.getByHandoff, portalEvidence: () => ({ protocol: { stage: 'agreement-signing' } }),
    status: () => ({ recoveryHeld: restartCheck.isHeld(id) }) };
  const portal = await startPortal({ db, id, operations: ops, purchases, restartCheck, config: { sdkPurchases: 'on' } });
  try {
    const before = databaseRows(db), journal = await w.journal.entries();
    for (const body of [{ token, resume: true }, { token }]) {
      const res = await portal.post('protocol/recheck', body);
      assert.equal(res.status, 200, res.body.error);
      assert.deepEqual(res.body.verification, { outcome: 'verified' });
      assert.equal(res.body.recoveryHeld, true);
      assert.equal(w.held.get(id), HELD);
      assert.equal(databaseRows(db), before);
      assert.deepEqual(await w.journal.entries(), journal);
    }
  } finally { await portal.close(); await restartCheck.close(); }
});

test('a resume under a saved pause still finishes the readback of the CREATE, and the order stays held', async t => {
  const w = await restartedOrder(t, { finished: false, paused: true }), before = w.order();
  assert.equal(await w.resume(), 'verified');
  assert.deepEqual(w.journalLane(), w.lane);
  assert.equal(w.held.get(w.id), HELD);
  assert.deepEqual(w.order(), before);
});

test('a matching confirmation on an incomplete CREATE grant cannot release the hold', async t => {
  const w = await restartedOrder(t, { leaseHash: 'incomplete' }), before = w.order();
  assert.equal(await w.resume(), 'readback_only');
  assert.equal(w.held.get(w.id), HELD);
  assert.deepEqual(w.order(), before);
});

test('a resume saves the verified Agreement and ends the hold, and leaves the commitment to the client that also gets the seller receipt', async t => {
  for (const found of [false, true]) {
    const w = await restartedOrder(t);
    if (found) w.commitment = { status: 'verified', address: 'x', ref: {}, contentHash: 'y', signer: w.order().terms.seller.claim, committedAt: 1, substrate: 's', anchored: {} };
    assert.equal(await w.resume(), 'verified');
    const { status, state: { protocol: p } } = w.order();
    assert.deepEqual([status, p.stage, p.commitment, w.row().state, w.held.size], ['agreement_pending', 'agreement-anchored', undefined, 'active', 0]);
    assert.deepEqual(p.agreement.anchorReceipt, w.receipt);
  }
});

test('after a stop at unlock, only the matching active save can end the old hold, once under all three locks', async t => {
  const w = await restartedOrder(t), locks = [], releases = [], remove = w.held.delete.bind(w.held);
  const before = w.row(), lane = structuredClone(w.journalLane());
  let stopOnUnlock = true, changeLane = false;
  w.held.delete = id => { releases.push([...locks]); return remove(id); };
  w.journal.put = assert.fail;
  w.journal.withWalletLock = async (key, work) => {
    locks.push(key);
    try {
      if (changeLane && locks.length === 3) w.journalLane().hash = '0'.repeat(64);
      return await work();
    }
    finally {
      locks.pop();
      if (!locks.length && stopOnUnlock) w.stopped = true;
    }
  };
  assert.equal(await w.resume(), 'readback_only');
  const saved = w.order(), events = w.ops.history(w.id), active = w.row();
  assert.equal(saved.state.protocol.stage, 'agreement-anchored');
  assert.equal(active.state, 'active');
  assert.equal(active.revision, before.revision + 1);
  assert.equal(w.stopped, true);
  stopOnUnlock = false;
  assert.equal(await w.resume(), 'readback_only');
  w.stopped = false;
  w.linked = false;
  assert.equal(await w.resume(), 'readback_only');
  w.linked = true;
  changeLane = true;
  assert.equal(await w.resume(), 'readback_only');
  assert.notEqual(w.journalLane().hash, lane.hash);
  w.journalLane().hash = lane.hash;
  changeLane = false;
  assert.equal(w.held.get(w.id), HELD);
  assert.deepEqual(releases, []);
  assert.equal(await w.resume(), 'verified');
  assert.equal(w.held.size, 0);
  assert.equal(releases.length, 1);
  assert.equal(releases[0].length, 3);
  assert.equal(releases[0][0], 'plugin/agreement/' + w.id);
  assert.match(releases[0][2], /^sr2\/wallet\//);
  // An unrelated hold must not reuse a completed release, even with the exact same active row.
  w.held.set(w.id, HELD);
  assert.equal(await w.resume(), 'readback_only');
  assert.equal(releases.length, 1);
  assert.deepEqual(w.row(), active);
  assert.deepEqual(w.order(), saved);
  assert.deepEqual(w.ops.history(w.id), events);
  assert.deepEqual(w.journalLane(), lane);
});

test('a server that ends right behind the save, or later, leaves an order that the next resume continues without saving it again', async t => {
  const w = await restartedOrder(t), remove = w.held.delete;
  w.held.delete = () => { throw new Error('TEST the process ends here'); };
  await w.resume();
  w.held.delete = remove;
  const saved = w.order(), events = w.ops.history(w.id);
  assert.equal(saved.state.protocol.stage, 'agreement-anchored');
  for (let i = 0; i < 2; i++) {
    await w.restart();
    assert.equal(await w.resume(), 'verified');
    assert.equal(w.held.size, 0);
    assert.deepEqual(w.order(), saved);
    assert.deepEqual(w.ops.history(w.id), events);
  }
});

for (const [name, change] of Object.entries({
  'another receipt': (w, p) => w.save({ ...p, agreement: { ...p.agreement, anchorReceipt: { ...p.agreement.anchorReceipt, nonce: '0' } } }),
  'a commitment that was already asked for': (w, p) => w.save({ ...p, delegatedCommandHandoffs: { asked: { route: DACS_SELLER_HTTP_PATHS.commitments } } }),
  'a wallet report': w => w.insert('purchase_wallet_reports', { operation_id: w.id, seq: 1, report_digest: '5'.repeat(64), wallet_error: 'e', recorded_at: 't' }),
  'a capability that could pay': w => w.insert('relay_capabilities', { capability_hash: 'other', account_id: 'acct', operation_id: w.id, wallet: w.order().terms.buyer.wallet, phases: '[]', expires_at: 't', created_at: 't' }),
  'a pause': w => w.insert('stop_suspensions', { operation_id: w.id, observed_at: 't', cause: 'stopped', route: 'r' }),
  'another wallet link': w => { w.linked = false; },
})) test(`a saved Agreement stays held beside ${name}`, async t => {
  const w = await restartedOrder(t);
  await w.resume();
  change(w, w.order().state.protocol);
  await w.restart();
  const before = w.order();
  await w.resume();
  assert.equal(w.held.get(w.id), HELD);
  assert.deepEqual(w.order(), before);
  assert.equal(w.row().state, 'recovered');
});
