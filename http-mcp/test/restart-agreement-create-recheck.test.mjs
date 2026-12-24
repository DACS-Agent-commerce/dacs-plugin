// After a restart: a claimed Agreement CREATE write that may be out gets one read-only recheck that reads the CREATE
// back from the chain and finishes the wallet journal record (`broadcast-accepted`, `anchorReceipt`, `native-read-visible`),
// without signing, sending, asking a wallet, or starting a purchase step. When the CREATE is not found or has no signed
// copy, nothing changes and the purchase stays held.
import test from 'node:test';
import assert from 'node:assert/strict';
import { unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import './helpers/lift-purchase-hold.mjs';

const { contentHash } = await import('@kynesyslabs/dacs');
const { createPurchaseWalletBridge } = await import('@kynesyslabs/dacs-client/purchase/wallet-bridge');
const { nativeWalletLaneKey } = await import('@kynesyslabs/dacs-client/wallet/effect-history');
const { TP1_APPROVED_IDENTITY_RECORD } = await import('@kynesyslabs/dacs/wire');
const { createLaneView } = await import('../src/portal/agreement-create-lane.mjs');
const { createRestartCheck } = await import('../src/sdk/restart-readback.mjs');
const { SELLER, admittedSessionWorld } = await import('./helpers/admitted-session.mjs');
const { signedAgreement, signedCreateRecord } = await import('./helpers/create-evidence-world.mjs');
const { postJson, routedFetch, tp1Node } = await import('./helpers/switch-on-world.mjs');
const { createStorageNode } = await import('./helpers/storage-node.mjs');
const { testClock } = await import('./helpers/relay-world.mjs');
const { until } = await import('./helpers/paid-readback-world.mjs');

const { chainIdentity: CHAIN, network: NETWORK } = TP1_APPROVED_IDENTITY_RECORD;
const HELD = 'recovery_readback_only';
const asSigner = (role, wallet) => ({ role, address: wallet.address, primaryClaim: wallet.claim, signBytes: wallet.signBytes });

function createNode(clock) {
  const storage = createStorageNode(clock), base = tp1Node();
  const node = Object.assign(base, { storage, sent: [], storageReads: 0, during: null });
  const orig = base.fetch;
  node.fetch = async (input, init = {}) => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
    const call = init.body ? JSON.parse(init.body).params?.[0] ?? {} : {};
    if (call.extra !== undefined) {
      node.sent.push(call.extra);
      throw new Error(`node was asked for ${call.extra}`);
    }
    if (url.pathname.startsWith('/storage-program/')) {
      node.storageReads += 1;
      await node.during?.(url.pathname, init.signal);
      return Response.json(storage.readNode(url, call));
    }
    if (['getNetworkInfo', 'getTransactionStatus', 'getTxByHash', 'getBlockByNumber', 'searchStoragePrograms', 'getAddressNonce'].includes(call.message)) {
      const answer = storage.readNode(url, call);
      if (answer) {
        await node.during?.(call.message, init.signal);
        return Response.json(answer);
      }
    }
    return orig(input, init);
  };
  return node;
}

/** Prepares an Agreement purchase, issues and claims its CREATE request, writes the signed lane record, and restarts. */
async function claimedCreateWorld(t, { withLane = true } = {}) {
  const clock = testClock(Math.ceil(Date.now() / 1000) * 1000);
  const node = createNode(clock);
  const w = await admittedSessionWorld(t, { appOptions: { fetchImpl: routedFetch(node) } });
  const buyer = await w.linkBuyer();
  const { prepared, journal, sourceCapability } = await w.openSession(buyer);
  const { accountId, wallet } = buyer, operationId = prepared.id;
  const { db } = w.h.app, services = () => w.h.app.services;
  const writer = `did:demos:agent:${wallet.slice(2)}`;
  const artifact = signedAgreement(asSigner('buyer', buyer.user.wallet), asSigner('seller', SELLER), prepared.terms.protocol.jobId, 2048, '"');
  const agreementHash = contentHash(artifact);
  const logicalAddress = `dacs3:agreement:${prepared.terms.protocol.jobId}`;

  // Move operation to agreement-signing so delivery.walletFactoryFor accepts the CREATE request.
  const opState = { ...services().ops.get(accountId, operationId).state };
  opState.protocol = { ...opState.protocol, stage: 'agreement-signing' };
  db.prepare('UPDATE operations SET state = ? WHERE id = ?').run(JSON.stringify(opState), operationId);
  services().switchOn.reserveEffectIds({ operationId, accountId, wallet, effect: 'agreementSubmit' });

  // Capture the CREATE request through the real wallet bridge and delivery store.
  const deliveryWallet = services().switchOn.delivery.walletFactoryFor(operationId)();
  let capturedRequest = null;
  const bridge = createPurchaseWalletBridge({
    walletFactory: () => ({
      rpcUrl: sourceCapability.pins.endpoint,
      network: sourceCapability.pins.network,
      journal,
      sourceCapability,
      requestWallet: () => ({
        enforcesFeeCeiling: true,
        getPublicAccount: () => ({ address: wallet }),
        getWriteProfile: () => deliveryWallet.getWriteProfile(),
        request: async (req, opts) => {
          capturedRequest = req.params[0];
          return deliveryWallet.request(req, opts);
        },
      }),
    }),
  });
  const anchored = await bridge.anchor({ logicalAddress, artifact, writer, artifactKind: 'Agreement', receiptContentHash: agreementHash }, '1000000000000000000');
  assert.equal(anchored.status, 'indeterminate');
  assert.ok(capturedRequest, 'CREATE request saved to delivery store');

  // Mark the delivery as claimed (as after the wallet claimed it) and write the signed lane record into the wallet journal.
  db.prepare("UPDATE agreement_create_deliveries SET state = 'claimed', claimed_at = ? WHERE operation_id = ?")
    .run(new Date(clock.now()).toISOString(), operationId);

  const buyerSigner = asSigner('buyer', buyer.user.wallet);
  const baseRecord = await signedCreateRecord(buyerSigner, capturedRequest, '1000000000');
  const signedCreate = baseRecord.signedTransaction, lane = baseRecord.lane;
  const networkBinding = await sourceCapability.observeBinding();
  if (withLane) {
    await createLaneView({ journal }).put(lane, baseRecord);
    const nativeLane = nativeWalletLaneKey({ network: NETWORK, chainIdentity: CHAIN }, wallet);
    const nativeRow = { hash: signedCreate.hash, nonce: signedCreate.content.nonce, stage: 'broadcast-accepted', signedTransaction: signedCreate, networkBinding };
    await journal.put(nativeLane, nativeRow);
    await journal.put(`devnet/native-transfer/${signedCreate.hash}`, nativeRow);
  }

  await w.restart();
  const token = services().ops.handoffTokenFor(operationId);
  return { w, node, clock, buyer, accountId, wallet, operationId, token, lane, logicalAddress, agreementHash, signedCreate, services };
}

test('a claimed Agreement CREATE not found on chain leaves the journal and purchase untouched and stays held', async (t) => {
  const c = await claimedCreateWorld(t);
  const journalBefore = await c.services().clientJournal.entries();
  const opBefore = c.services().ops.get(c.accountId, c.operationId);

  const res = await postJson(c.w.h, `/portal/api/purchase/${c.operationId}/protocol/recheck`, { token: c.token });
  assert.equal(res.status, 200);
  assert.equal((await c.services().purchases.status(c.accountId, c.operationId)).recoveryHeld, true);
  assert.deepEqual(await c.services().clientJournal.entries(), journalBefore, 'journal is byte-for-byte unchanged when CREATE is not found');
  assert.deepEqual(c.services().ops.get(c.accountId, c.operationId), opBefore);
  assert.deepEqual(c.node.sent, []);
});

test('an included Agreement CREATE is read back once and finishes the wallet journal record without signing, sending or advancing the purchase', async (t) => {
  const c = await claimedCreateWorld(t);
  c.node.storage.include(c.signedCreate);

  // Under the stop file, nothing finishes the journal record; once removed, automatic recheck refuses writes_suspended.
  const kill = join(c.w.h.config.dataDir, 'KILL');
  const journalBefore = await c.services().clientJournal.entries();
  writeFileSync(kill, '');
  assert.equal((await postJson(c.w.h, `/portal/api/purchase/${c.operationId}/protocol/recheck`, { token: c.token })).body.error, 'writes_stopped');
  assert.deepEqual(await c.services().clientJournal.entries(), journalBefore);
  unlinkSync(kill);
  assert.equal((await postJson(c.w.h, `/portal/api/purchase/${c.operationId}/protocol/recheck`, { token: c.token })).body.error, 'writes_suspended');
  assert.deepEqual(await c.services().clientJournal.entries(), journalBefore);

  // Explicit resume reads the CREATE back and finishes the journal record.
  const res = await postJson(c.w.h, `/portal/api/purchase/${c.operationId}/protocol/recheck`, { token: c.token, resume: true });
  assert.deepEqual([res.status, res.body.status], [200, 'agreement_pending']);

  const laneRow = await createLaneView({ journal: c.services().clientJournal }).get(c.lane);
  assert.equal(laneRow.stage, 'broadcast-accepted');
  assert.equal(laneRow.observation, 'native-read-visible');
  assert.equal(laneRow.anchorReceipt?.transactionRef?.value, c.signedCreate.hash);
  assert.equal(laneRow.anchorReceipt?.logicalAddress, c.logicalAddress);
  assert.equal(laneRow.anchorReceipt?.contentHash, c.agreementHash);

  const entries = await c.services().clientJournal.entries();
  const plan = entries.find(([key]) => key.startsWith('sr2/adapter/'))?.[1];
  assert.equal(plan?.stage, 'verified');
  assert.equal(plan?.transactionHash, c.signedCreate.hash);

  // Purchase stays held and no step was started or sent.
  assert.equal((await c.services().purchases.status(c.accountId, c.operationId)).recoveryHeld, true);
  assert.deepEqual(c.node.sent, []);

  // Repeating the recheck after the journal record is finished reads nothing more from the node.
  const readsAfter = c.node.storageReads;
  const journalFinished = await c.services().clientJournal.entries();
  const again = await postJson(c.w.h, `/portal/api/purchase/${c.operationId}/protocol/recheck`, { token: c.token, resume: true });
  assert.equal(again.status, 200);
  assert.equal(c.node.storageReads, readsAfter);
  assert.deepEqual(await c.services().clientJournal.entries(), journalFinished);
});

test('a claimed Agreement CREATE with no signed lane record is not read from the node and stays held', async (t) => {
  const c = await claimedCreateWorld(t, { withLane: false });
  c.node.storage.include(c.signedCreate);
  const readsBefore = c.node.storageReads, journalBefore = await c.services().clientJournal.entries();

  const res = await postJson(c.w.h, `/portal/api/purchase/${c.operationId}/protocol/recheck`, { token: c.token });
  assert.deepEqual([res.status, res.body.status], [200, 'agreement_pending']);
  assert.equal(c.node.storageReads, readsBefore);
  assert.deepEqual(await c.services().clientJournal.entries(), journalBefore);
  assert.equal((await c.services().purchases.status(c.accountId, c.operationId)).recoveryHeld, true);
});

test('two simultaneous recheck clicks on an included Agreement CREATE finish the journal record with one check', async (t) => {
  const c = await claimedCreateWorld(t);
  c.node.storage.include(c.signedCreate);
  const { db, services } = c.w.h.app;
  const holds = new Map([[c.operationId, HELD]]);
  const rc = createRestartCheck({ parts: services.switchOn.restartParts, db, ops: services.ops, coordinates: services.coordinates,
    journal: services.clientJournal, held: holds, deliver: async () => {}, now: c.clock.now });
  t.after(() => rc.close());

  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  c.node.during = (target) => (target.startsWith('/storage-program/') ? gate : undefined);
  const op = services.ops.get(c.accountId, c.operationId);
  const clicks = Promise.all([rc.recheck(op), rc.recheck(op)]);
  await until(() => c.node.storageReads > 0);
  release();
  const [a, b] = await clicks;
  assert.deepEqual([a.outcome, b.outcome], ['verified', 'verified']);
  const laneRow = await createLaneView({ journal: services.clientJournal }).get(c.lane);
  assert.equal(laneRow.stage, 'broadcast-accepted');
  assert.equal(laneRow.observation, 'native-read-visible');
  assert.deepEqual(c.node.sent, []);
});
