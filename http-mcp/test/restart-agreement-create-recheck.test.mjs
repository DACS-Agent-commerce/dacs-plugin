// After a restart: a claimed Agreement CREATE write that may be out gets one read-only recheck that reads the CREATE
// back from the chain and finishes the wallet journal record (`broadcast-accepted`, `anchorReceipt`, `native-read-visible`),
// without signing, sending, asking a wallet, or starting a purchase step. When the CREATE is not found or has no signed
// copy, nothing changes and the purchase stays held.
import test from 'node:test';
import assert from 'node:assert/strict';
import { unlinkSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { join } from 'node:path';
import { json } from 'node:stream/consumers';
import './helpers/lift-purchase-hold.mjs';

const { canonicalize, contentHash } = await import('@kynesyslabs/dacs');
const { createPurchaseWalletBridge } = await import('@kynesyslabs/dacs-client/purchase/wallet-bridge');
const { nativeWalletLaneKey } = await import('@kynesyslabs/dacs-client/wallet/effect-history');
const { TP1_APPROVED_IDENTITY_RECORD } = await import('@kynesyslabs/dacs/wire');
const { createLaneView, walletLane } = await import('../src/portal/agreement-create-lane.mjs');
const { RELAY_PHASES } = await import('../src/wallet/relay-access.mjs');
const { withWithdrawalGuard } = await import('../src/sdk/approval-withdrawal.mjs');
const { RECHECK_BOUNDS, createRestartCheck } = await import('../src/sdk/restart-readback.mjs');
const { SELLER, admittedSessionWorld } = await import('./helpers/admitted-session.mjs');
const { signedAgreement, signedCreateRecord } = await import('./helpers/create-evidence-world.mjs');
const { postJson, routedFetch, tp1Node } = await import('./helpers/switch-on-world.mjs');
const { createStorageNode } = await import('./helpers/storage-node.mjs');
const { testClock } = await import('./helpers/relay-world.mjs');
const { until } = await import('./helpers/paid-readback-world.mjs');

const { chainIdentity: CHAIN, network: NETWORK } = TP1_APPROVED_IDENTITY_RECORD;
const HELD = 'recovery_readback_only';
const ON_HOLD = 'This purchase is on hold after a restart. A wallet fetched the Agreement request. No payment was handed out. Do not start or pay it a second time.';
// A server with SDK purchases on has these two settings; the page's sign and recheck then ask the saved delivery first.
const SERVED = { intentApproval: 'on', portalAutoAdvance: 'off' };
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
async function claimedCreateWorld(t, { withLane = true, olderLane = false, withdraw = false, settings = {} } = {}) {
  const clock = testClock(Math.ceil(Date.now() / 1000) * 1000);
  const node = createNode(clock);
  const w = await admittedSessionWorld(t, { settings, appOptions: { fetchImpl: routedFetch(node) } });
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

  // From a wallet's second purchase on, its lane record is older than the purchase's plan and stands before it in the journal.
  if (olderLane) await journal.put(`sr2/wallet/${walletLane({ network: NETWORK, chainIdentity: CHAIN, address: wallet })}`, { stage: 'broadcast-accepted', nonce: 0, hash: 'e'.repeat(64),
    observation: 'native-read-visible', anchorReceipt: { transactionRef: { value: 'e'.repeat(64) } }, approved: { logicalAddress: 'dacs3:agreement:earlier-job' } });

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

  const { starts, delivery, relayAccess, routeInputs } = services().switchOn;
  const start = starts.issue(services().ops.get(accountId, operationId), wallet);
  assert.equal(delivery.bindStart({ operationId, start }), true);
  const claimed = delivery.claim({ operationId, start, consume() {}, mintRelay() {
    const relay = relayAccess.mint({ operationId, phases: RELAY_PHASES, expiresAt: start.expiresAt });
    routeInputs.portal.signedAdmission.grantCreate({ operationId, relay, issuer: 'claim' });
    return relay;
  } });
  assert.equal(claimed.delivery.state, 'claimed');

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

  if (withdraw) {
    // Use a dedicated connection for this request after the journal writes.
    const body = canonicalize({ token: services().ops.handoffTokenFor(operationId) });
    const response = await new Promise((resolve, reject) => {
      request(`${w.h.origin}/portal/api/purchase/${operationId}/withdraw-approval`, { method: 'POST', agent: false,
        headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) } }, resolve).on('error', reject).end(body);
    });
    const answer = await json(response);
    assert.equal(response.statusCode, 200);
    assert.equal(answer.withdrawn, true);
  }
  await w.restart();
  const token = services().ops.handoffTokenFor(operationId);
  return { w, node, clock, buyer, accountId, wallet, operationId, token, lane, logicalAddress, agreementHash, signedCreate, signedRecord: baseRecord, services };
}

test('a changed node proves its chain before a claimed Agreement CREATE is read back', async (t) => {
  const c = await claimedCreateWorld(t);
  c.node.storage.include(c.signedCreate);
  for (const proof of ['paused', 'stopped on resume', 'a stop', 'other chain', 'no answer', 'same chain']) await t.test(proof, async (t) => {
    const base = c.services().switchOn.restartParts, calls = [];
    const pins = { network: NETWORK, chainIdentity: CHAIN };
    const observed = { ...pins, chainIdentity: proof === 'other chain' ? 'f'.repeat(64) : CHAIN };
    const parts = { ...base,
      openSource: async () => ({ pins, close() {}, async observeBinding() {
        calls.push('proof');
        if (proof === 'no answer') throw new Error('offline');
        if (proof === 'a stop') { stop = true; throw new Error('writes are stopped'); }
        return observed;
      } }),
      openCreateSource: async (copy) => { calls.push('CREATE'); return base.openCreateSource(copy); },
    };
    const writes = [];
    let stop = false;
    const resume = proof === 'stopped on resume';
    const { rc, holds, real, op, walletKey } = checkOver(t, c, { parts, paused: () => proof === 'paused', stopped: () => resume || stop, journal: {
      put(key, value) { writes.push(key); return c.services().clientJournal.put(key, value); },
    } });
    holds.set(op.id, 'recovery_binding_changed');
    const before = await real.entries();
    const result = await rc.recheck(op, { resume });
    if (proof === 'paused' || resume) {
      assert.equal(result.outcome, 'readback_only');
      assert.deepEqual(calls, []);
      assert.deepEqual(writes, []);
      assert.deepEqual(await real.entries(), before);
    } else if (proof === 'same chain') {
      assert.equal(result.outcome, 'verified');
      assert.deepEqual(calls, ['proof', 'CREATE']);
      assert.equal((await real.get(walletKey)).observation, 'native-read-visible');

      assert.equal(writes.at(-1), walletKey);
      const finished = await real.entries(), written = writes.length;
      observed.chainIdentity = 'e'.repeat(64);
      assert.equal((await rc.recheck(op)).outcome, 'chain_unproven');
      assert.deepEqual(calls, ['proof', 'CREATE', 'proof']);
      assert.equal(writes.length, written);
      assert.deepEqual(await real.entries(), finished);
    } else {
      assert.equal(result.outcome, proof === 'a stop' ? 'readback_only' : 'chain_unproven');
      assert.deepEqual(calls, ['proof']);
      assert.deepEqual(writes, []);
      assert.deepEqual(await real.entries(), before);
    }
    assert.equal(rc.isHeld(op.id), true);
  });
});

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
  // The client saves this mark and event together when it claims the CREATE, so every real order has them.
  const { ops } = c.services(), { status, state } = ops.get(c.accountId, c.operationId);
  const { request_hash: requestHash } = c.w.h.app.db.prepare('SELECT request_hash FROM agreement_create_deliveries WHERE operation_id=?').get(c.operationId);
  ops.transition(c.operationId, status, status, { state: { protocol: { ...state.protocol, walletAnchorClaimed: true } }, event: 'protocol_wallet_anchor_claimed', data: { requestHash } });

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

  // There is nothing to read back, so each click gets the refusal of the hold.
  for (const click of [{}, {}, { resume: true }]) {
    const res = await postJson(c.w.h, `/portal/api/purchase/${c.operationId}/protocol/recheck`, { token: c.token, ...click });
    assert.deepEqual([res.status, res.body.error, res.body.message], [409, 'recovery_held', ON_HOLD]);
  }
  assert.equal(c.services().ops.get(c.accountId, c.operationId).status, 'agreement_pending');
  assert.equal(c.node.storageReads, readsBefore);
  assert.deepEqual(await c.services().clientJournal.entries(), journalBefore);
  assert.equal((await c.services().purchases.status(c.accountId, c.operationId)).recoveryHeld, true);
});

test('a CREATE check whose signal ends during its read writes nothing, and the next check finishes the record', async (t) => {
  const c = await claimedCreateWorld(t), { db, services } = c.w.h.app, control = new AbortController();
  c.node.storage.include(c.signedCreate);
  let clock = 1_000_000;
  const rc = createRestartCheck({ parts: services.switchOn.restartParts, db, ops: services.ops, coordinates: services.coordinates, journal: services.clientJournal,
    held: new Map([[c.operationId, HELD]]), deliver: async () => {}, now: () => clock, paused: () => false, stopped: () => false });
  t.after(() => rc.close());
  const operation = services.ops.get(c.accountId, c.operationId), before = await services.clientJournal.entries(), stage = async () => (await createLaneView({ journal: services.clientJournal }).get(c.lane)).stage;
  c.node.during = () => control.abort();
  assert.equal((await rc.recheck(operation, { signal: control.signal })).outcome, 'stopped');
  assert.ok(control.signal.aborted && c.node.storageReads > 0, 'the signal ended while the CREATE was read');
  assert.deepEqual(await services.clientJournal.entries(), before);
  assert.notEqual(await stage(), 'broadcast-accepted');

  c.node.during = null;
  clock += RECHECK_BOUNDS.maxPauseMs;
  assert.equal((await rc.recheck(operation)).outcome, 'verified');
  assert.equal(await stage(), 'broadcast-accepted');
  assert.deepEqual(c.node.sent, []);
});

test('a fetched request that no signed copy proves keeps the refusal of the hold, also past the time to approve, and nothing ends the purchase', async (t) => {
  const c = await claimedCreateWorld(t, { withLane: false, settings: SERVED }), { db } = c.w.h.app;
  const post = (route, body = {}) => postJson(c.w.h, `/portal/api/purchase/${c.operationId}/${route}`, { token: c.token, ...body });
  const state = () => [c.services().ops.get(c.accountId, c.operationId).status, db.prepare('SELECT state FROM agreement_create_deliveries WHERE operation_id = ?').get(c.operationId).state];
  const journalBefore = await c.services().clientJournal.entries();
  for (const over of [false, true]) {
    if (over) db.prepare('UPDATE operations SET expires_at = ? WHERE id = ?').run(new Date(Date.now() - 1000).toISOString(), c.operationId);
    for (const [route, body] of [['agreement/sign'], ['protocol/recheck'], ['protocol/recheck', { resume: true }]]) {
      const answer = await post(route, body);
      assert.deepEqual([answer.status, answer.body.error, answer.body.message], [409, 'recovery_held', ON_HOLD], `${route} over=${over}`);
    }
    assert.equal((await post('view')).status, 200);
    assert.deepEqual(state(), ['agreement_pending', 'claimed'], `over=${over}`);
  }
  assert.deepEqual([await c.services().clientJournal.entries(), c.node.storageReads, c.node.sent], [journalBefore, 0, []]);

  // None of these clicks is a try: once a signed record is stored, the next check has the first and shortest pause.
  const { rc, op, real } = checkOver(t, c);
  for (let click = 0; click <= RECHECK_BOUNDS.limit; click++) assert.deepEqual(await rc.recheck(op), { outcome: 'no_signed_copy', retryAfterMs: null, nothingToRead: true });
  await createLaneView({ journal: real }).put(c.lane, c.signedRecord);
  const { outcome, retryAfterMs, nothingToRead } = await rc.recheck(op);
  assert.deepEqual([retryAfterMs, nothingToRead], [RECHECK_BOUNDS.basePauseMs, undefined], outcome);
});

test('a purchase whose approval was withdrawn before the restart has its included CREATE read back, and stays withdrawn and held', async (t) => {
  const c = await claimedCreateWorld(t, { withdraw: true, settings: SERVED });
  c.node.storage.include(c.signedCreate);
  const post = (route, body = {}) => postJson(c.w.h, `/portal/api/purchase/${c.operationId}/${route}`, { token: c.token, ...body });
  const row = () => ({ ...c.w.h.app.db.prepare('SELECT status, withdrawn_at FROM operations WHERE id = ?').get(c.operationId) }), saved = row();
  assert.deepEqual([saved.status, typeof saved.withdrawn_at], ['agreement_pending', 'string']);
  const refusals = async () => {
    const answers = [];
    for (const [route, body] of [['withdraw-approval'], ['approve', { challengeId: 'TEST', signature: 'TEST' }], ['handoff'], ['agreement/sign']]) {
      const answer = await post(route, body);
      answers.push([route, answer.status, answer.body.error]);
    }
    // Each step gets the refusal of the hold, which comes first; the withdrawal refuses the same steps by itself.
    assert.deepEqual(answers, [['withdraw-approval', 409, 'approval_withdrawn'], ...['approve', 'handoff', 'agreement/sign'].map((route) => [route, 409, 'recovery_held'])]);
    assert.deepEqual(c.services().switchOn.delivery.effectAuthority(c.operationId), { ok: false, reason: 'recovery_held' });
    await assert.rejects(withWithdrawalGuard({ db: c.w.h.app.db, accountId: c.accountId, operationId: c.operationId, invoke: () => assert.fail('the step ran') }), { code: 'approval_withdrawn' });
    assert.equal((await c.services().purchases.status(c.accountId, c.operationId)).recoveryHeld, true);
    assert.deepEqual(row(), saved);
  };
  await refusals();

  const checked = await post('protocol/recheck');
  assert.deepEqual([checked.status, checked.body.status, checked.body.verification?.outcome], [200, 'agreement_pending', 'verified']);
  const laneRow = await createLaneView({ journal: c.services().clientJournal }).get(c.lane);
  assert.deepEqual([laneRow.observation, laneRow.anchorReceipt?.transactionRef?.value], ['native-read-visible', c.signedCreate.hash]);
  await refusals();
  await c.w.restart();
  await refusals();
  assert.deepEqual(c.node.sent, []);
});

test('two simultaneous recheck clicks on an included Agreement CREATE finish the journal record with one check', async (t) => {
  const c = await claimedCreateWorld(t);
  c.node.storage.include(c.signedCreate);
  const { db, services } = c.w.h.app;
  const holds = new Map([[c.operationId, HELD]]);
  const rc = createRestartCheck({ parts: services.switchOn.restartParts, db, ops: services.ops, coordinates: services.coordinates,
    journal: services.clientJournal, held: holds, deliver: async () => {}, now: c.clock.now, paused: () => false, stopped: () => false });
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

test('a CREATE found on the first read finishes the real journal without a second node read even if the node later answers not found or fails', async (t) => {
  for (const mode of ['not_found', 'fail']) {
    await t.test(mode, async (t) => {
      const c = await claimedCreateWorld(t);
      c.node.storage.include(c.signedCreate);
      const { db, services } = c.w.h.app;
      let resumeCalls = 0, afterFirstPass = false, readsAfterFirstPass = 0;
      const origFetch = c.node.fetch;
      c.node.fetch = async (input, init = {}) => {
        if (afterFirstPass) {
          readsAfterFirstPass += 1;
          if (mode === 'fail') throw new TypeError('TEST second pass node failure');
          return Response.json({ result: 200, response: { state: 'not_found' } });
        }
        return origFetch(input, init);
      };
      const baseParts = services.switchOn.restartParts;
      const rc = createRestartCheck({
        parts: {
          ...baseParts,
          createPurchaseWalletBridge(options) {
            const bridge = baseParts.createPurchaseWalletBridge(options);
            return {
              ...bridge,
              async resume(input) {
                resumeCalls += 1;
                const out = await bridge.resume(input);
                if (resumeCalls === 1 && out.status === 'native-read-visible') afterFirstPass = true;
                return out;
              },
            };
          },
        },
        db, ops: services.ops, coordinates: services.coordinates, journal: services.clientJournal,
        held: new Map([[c.operationId, HELD]]), deliver: async () => {}, now: c.clock.now, paused: () => false, stopped: () => false,
      });
      t.after(() => rc.close());

      const op = services.ops.get(c.accountId, c.operationId);
      const res = await rc.recheck(op);
      assert.equal(res.outcome, 'verified');
      assert.deepEqual([resumeCalls, readsAfterFirstPass], [1, 0], 'no second pass or second node read after the copy probe');
      const laneRow = await createLaneView({ journal: services.clientJournal }).get(c.lane);
      assert.equal(laneRow.stage, 'broadcast-accepted');
      assert.equal(laneRow.observation, 'native-read-visible');
      assert.equal(laneRow.anchorReceipt?.transactionRef?.value, c.signedCreate.hash);
      assert.deepEqual(c.node.sent, []);
    });
  }

  // If the real journal changed while the copy probe was reading the node, the real journal is left untouched.
  const c = await claimedCreateWorld(t);
  c.node.storage.include(c.signedCreate);
  const { db, services } = c.w.h.app;
  const laneView = createLaneView({ journal: services.clientJournal });
  const original = await laneView.get(c.lane);
  const concurrent = { ...structuredClone(original), observation: 'concurrent-write' };
  let mutated = false;
  c.node.during = async (target) => {
    if (!mutated && target.startsWith('/storage-program/')) {
      mutated = true;
      await services.clientJournal.put(`sr2/wallet/${c.lane}`, concurrent);
    }
  };
  const rc = createRestartCheck({
    parts: services.switchOn.restartParts, db, ops: services.ops, coordinates: services.coordinates,
    journal: services.clientJournal, held: new Map([[c.operationId, HELD]]), deliver: async () => {}, now: c.clock.now, paused: () => false, stopped: () => false,
  });
  t.after(() => rc.close());
  const out = await rc.recheck(services.ops.get(c.accountId, c.operationId));
  assert.equal(out.outcome, 'journal_changed');
  assert.deepEqual(await services.clientJournal.get(`sr2/wallet/${c.lane}`), concurrent, 'concurrent real journal record is preserved');
});

test('an explicit resume of the CREATE check still stops and saves a pause when KILL appears while reading the node', async (t) => {
  const c = await claimedCreateWorld(t);
  c.node.storage.include(c.signedCreate);
  const kill = join(c.w.h.config.dataDir, 'KILL');
  const journalBefore = await c.services().clientJournal.entries();
  const paused = () => c.w.h.app.db.prepare('SELECT 1 FROM stop_suspensions WHERE operation_id = ?').get(c.operationId) !== undefined;

  let wroteKill = false;
  c.node.during = (target) => {
    if (!wroteKill && target.startsWith('/storage-program/')) {
      wroteKill = true;
      writeFileSync(kill, '');
    }
  };
  const res = await postJson(c.w.h, `/portal/api/purchase/${c.operationId}/protocol/recheck`, { token: c.token, resume: true });
  assert.equal(res.status, 200);
  assert.equal(res.body.verification?.outcome, 'readback_only');
  assert.deepEqual(await c.services().clientJournal.entries(), journalBefore, 'real journal is untouched when KILL appears during read');
  assert.equal(paused(), true, 'live stop is recorded as a pause');
  assert.deepEqual(c.node.sent, []);
  unlinkSync(kill);

  // Also prove the live stop check runs outside any SQLite transaction.
  const { db, services } = c.w.h.app;
  const holds = new Map([[c.operationId, HELD]]);
  let stopChecks = 0;
  const rc = createRestartCheck({
    parts: services.switchOn.restartParts, db, ops: services.ops, coordinates: services.coordinates,
    journal: services.clientJournal, held: holds, deliver: async () => {}, now: c.clock.now, paused: () => false,
    stopped: () => {
      db.exec('BEGIN IMMEDIATE');
      db.exec('COMMIT');
      stopChecks += 1;
      return stopChecks >= 2;
    },
  });
  t.after(() => rc.close());
  c.node.during = null;
  const op = services.ops.get(c.accountId, c.operationId);
  const direct = await rc.recheck(op, { resume: true });
  assert.equal(direct.outcome, 'readback_only');
  assert.equal(stopChecks, 2);
  assert.deepEqual(await c.services().clientJournal.entries(), journalBefore);
});

test('a pause before opening the CREATE source or between the node read and real journal write leaves the journal untouched', async (t) => {
  const c = await claimedCreateWorld(t);
  c.node.storage.include(c.signedCreate);
  const { db, services } = c.w.h.app;
  const journalBefore = await services.clientJournal.entries();
  const op = services.ops.get(c.accountId, c.operationId);

  // Pause before openCreateSource: source is never opened.
  let opens = 0;
  const rcBefore = createRestartCheck({
    parts: { ...services.switchOn.restartParts, openCreateSource: async (...args) => { opens += 1; return services.switchOn.restartParts.openCreateSource(...args); } },
    db, ops: services.ops, coordinates: services.coordinates, journal: services.clientJournal,
    held: new Map([[c.operationId, HELD]]), deliver: async () => {}, now: c.clock.now, paused: () => true, stopped: () => false,
  });
  t.after(() => rcBefore.close());
  assert.equal((await rcBefore.recheck(op)).outcome, 'readback_only');
  assert.equal(opens, 0);
  assert.deepEqual(await services.clientJournal.entries(), journalBefore);

  // Pause appearing while the node is read (with resume: false): journal is untouched.
  let pausedNow = false;
  c.node.during = (target) => { if (target.startsWith('/storage-program/')) pausedNow = true; };
  const rcBetween = createRestartCheck({
    parts: services.switchOn.restartParts, db, ops: services.ops, coordinates: services.coordinates,
    journal: services.clientJournal, held: new Map([[c.operationId, HELD]]), deliver: async () => {},
    now: c.clock.now, paused: () => pausedNow, stopped: () => false,
  });
  t.after(() => rcBetween.close());
  assert.equal((await rcBetween.recheck(op)).outcome, 'readback_only');
  assert.equal(pausedNow, true);
  assert.deepEqual(await services.clientJournal.entries(), journalBefore);
});

test('a finished lane record of an earlier purchase of the same wallet, or any lane record mismatch, returns no_signed_copy without reading the node', async (t) => {
  const c = await claimedCreateWorld(t);
  c.node.storage.include(c.signedCreate);
  const laneView = createLaneView({ journal: c.services().clientJournal });
  const original = await laneView.get(c.lane);

  // Finished record of an earlier purchase of the same wallet.
  const earlierFinished = {
    ...structuredClone(original),
    stage: 'broadcast-accepted',
    observation: 'native-read-visible',
    anchorReceipt: { transactionRef: { value: 'e'.repeat(64) }, logicalAddress: 'dacs3:agreement:earlier-job', contentHash: 'f'.repeat(64) },
    approved: { ...original.approved, logicalAddress: 'dacs3:agreement:earlier-job' },
  };
  await c.services().clientJournal.put(`sr2/wallet/${c.lane}`, earlierFinished);
  assert.equal((await c.services().clientJournal.get(`sr2/wallet/${c.lane}`)).stage, 'broadcast-accepted');
  const readsBefore = c.node.storageReads;
  const res = await postJson(c.w.h, `/portal/api/purchase/${c.operationId}/protocol/recheck`, { token: c.token });
  assert.deepEqual([res.status, res.body.error], [409, 'recovery_held']);
  const earlier = checkOver(t, c);
  assert.deepEqual(await Promise.all([earlier.rc.recheck(earlier.op), earlier.rc.recheck(earlier.op)]), Array(2).fill({ outcome: 'no_signed_copy', retryAfterMs: null, nothingToRead: true }));
  assert.equal(c.node.storageReads, readsBefore, 'earlier finished lane record triggers no node read');
  assert.equal((await c.services().purchases.status(c.accountId, c.operationId)).recoveryHeld, true);

  // Unfinished lane record with each compared field mismatched one at a time.
  const mismatches = [
    ['logicalAddress', (r) => { r.approved.logicalAddress = 'dacs3:agreement:other'; }],
    ['contentHash', (r) => { r.approved.contentHash = '1'.repeat(64); }],
    ['envelopeHash', (r) => { r.approved.envelopeHash = '2'.repeat(64); }],
    ['nonce', (r) => { r.nonce += 1; }],
    ['hash', (r) => { r.hash = '3'.repeat(64); }],
  ];
  const { db, services } = c.w.h.app;
  const op = services.ops.get(c.accountId, c.operationId);
  for (const [label, mutate] of mismatches) {
    const mutated = structuredClone(original);
    mutate(mutated);
    await laneView.put(c.lane, mutated);
    const rc = createRestartCheck({
      parts: services.switchOn.restartParts, db, ops: services.ops, coordinates: services.coordinates,
      journal: services.clientJournal, held: new Map([[c.operationId, HELD]]), deliver: async () => {}, now: c.clock.now, paused: () => false, stopped: () => false,
    });
    const out = await rc.recheck(op);
    await rc.close();
    assert.equal(out.outcome, 'no_signed_copy', `mismatch on ${label}`);
    assert.equal(c.node.storageReads, readsBefore, `no node read on ${label} mismatch`);
  }
});

test('a failure opening the CREATE source returns chain_unavailable instead of throwing and still counts toward the pause', async (t) => {
  const c = await claimedCreateWorld(t);
  const { db, services } = c.w.h.app;
  let opens = 0, clock = 1_000_000;
  const rc = createRestartCheck({
    parts: { ...services.switchOn.restartParts, openCreateSource: async () => { opens += 1; throw new Error('TEST create source refused'); } },
    db, ops: services.ops, coordinates: services.coordinates, journal: services.clientJournal,
    held: new Map([[c.operationId, HELD]]), deliver: async () => {}, now: () => clock, paused: () => false, stopped: () => false,
  });
  t.after(() => rc.close());
  const op = services.ops.get(c.accountId, c.operationId);
  const first = await rc.recheck(op);
  assert.equal(first.outcome, 'chain_unavailable');
  assert.ok(Number.isInteger(first.retryAfterMs) && first.retryAfterMs > 0);
  const second = await rc.recheck(op);
  assert.equal(second.outcome, 'recheck_paused');
  assert.equal(opens, 1, 'second click during pause does not reopen the source');
});

/** The included CREATE's check over this world's own journal. `journal` replaces journal calls, `resumed(copy)` runs on the copy after the read. */
function checkOver(t, c, { journal = {}, resumed, ...options } = {}) {
  const { db, services } = c.w.h.app, holds = new Map([[c.operationId, HELD]]), base = services.switchOn.restartParts;
  const bridgeOver = (given) => {
    const bridge = base.createPurchaseWalletBridge(given);
    return { ...bridge, async resume(input) { const out = await bridge.resume(input); await resumed(given.walletFactory().journal); return out; } };
  };
  const rc = createRestartCheck({ parts: { ...base, ...(resumed ? { createPurchaseWalletBridge: bridgeOver } : {}) }, db, ops: services.ops, coordinates: services.coordinates,
    journal: { ...services.clientJournal, ...journal }, held: holds, deliver: async () => {}, now: c.clock.now, paused: () => false, stopped: () => false, ...options });
  t.after(() => rc.close());
  return { rc, holds, real: services.clientJournal, walletKey: `sr2/wallet/${c.lane}`, op: services.ops.get(c.accountId, c.operationId) };
}
/** Runs `work` while another holder has the journal lock `key`, and frees the lock however `work` ends. */
async function whileTaken(journal, key, work) {
  let free;
  const holder = journal.withWalletLock(key, () => new Promise((resolve) => { free = resolve; }));
  await until(() => free);
  try { return await work(); } finally { free(); await holder; }
}
const planOf = (entries) => entries.find(([key]) => key.startsWith('sr2/adapter/'))?.[1];

test('the lane record is written last, also when it is older than the plan, and a check that ends after its first write is finished by the next click', async (t) => {
  const c = await claimedCreateWorld(t, { olderLane: true });
  c.node.storage.include(c.signedCreate);
  const { clientJournal } = c.services(), keys = (await clientJournal.entries()).map(([key]) => key);
  assert.ok(keys.indexOf(`sr2/wallet/${c.lane}`) < keys.findIndex((key) => key.startsWith('sr2/adapter/')), 'the lane record is the older one');

  const put = [];
  const ended = checkOver(t, c, { journal: { async put(key, value) {
    if (put.length === 1) throw new Error('TEST the process ends here');
    put.push(key);
    return clientJournal.put(key, value);
  } } });
  assert.notEqual((await ended.rc.recheck(ended.op)).outcome, 'verified');
  assert.equal(put.length, 1);
  assert.notEqual(put[0], ended.walletKey);
  assert.equal((await clientJournal.get(ended.walletKey)).anchorReceipt, undefined, 'the lane record still says that the check is open');

  const next = checkOver(t, c);
  assert.equal((await next.rc.recheck(next.op)).outcome, 'verified');
  assert.equal(planOf(await clientJournal.entries()).stage, 'verified');
  assert.equal((await clientJournal.get(next.walletKey)).anchorReceipt.transactionRef.value, c.signedCreate.hash);
  assert.deepEqual(c.node.sent, []);
});

test('a stop that comes while the check waits for the wallet lock writes no record and is saved as a pause, also after an explicit click', async (t) => {
  for (const resume of [false, true]) {
    const c = await claimedCreateWorld(t);
    c.node.storage.include(c.signedCreate);
    const { clientJournal } = c.services(), before = await clientJournal.entries();
    let stop = false;
    const saved = [];
    const { rc, op, holds, walletKey } = checkOver(t, c, {
      journal: { withWalletLock: (key, work) => { if (key === walletKey) stop = true; return clientJournal.withWalletLock(key, work); } },
      stopped: (id) => { if (stop) saved.push(id); return stop; },
    });
    const { outcome, retryAfterMs } = await rc.recheck(op, { resume });
    assert.deepEqual([outcome, retryAfterMs], ['readback_only', RECHECK_BOUNDS.basePauseMs], `resume: ${resume}`);
    assert.deepEqual(saved, [c.operationId]);
    assert.deepEqual(await clientJournal.entries(), before);
    assert.equal(holds.get(c.operationId), HELD);
  }
});

test('a wallet that is linked again during the read, or while the check waits for the wallet lock, gets no record of the CREATE written', async (t) => {
  for (const moment of ['read', 'lock']) for (const resume of [false, true]) {
    const c = await claimedCreateWorld(t), locks = [];
    c.node.storage.include(c.signedCreate);
    const { clientJournal } = c.services(), before = await clientJournal.entries();
    let current = true;
    const { rc, op, holds, walletKey } = checkOver(t, c, {
      journal: { withWalletLock: (key, work) => { locks.push(key); if (moment === 'lock') current = false; return clientJournal.withWalletLock(key, work); } },
      resumed: async () => { if (moment === 'read') current = false; },
      linkCurrent: () => current,
    });
    assert.equal((await rc.recheck(op, { resume })).outcome, 'link_changed', `${moment}, resume: ${resume}`);
    assert.deepEqual(locks.includes(walletKey), moment === 'lock', 'a change during the read is seen before the lock is taken');
    assert.deepEqual(await clientJournal.entries(), before);
    assert.equal(holds.get(c.operationId), HELD);
  }
});

test('the check waits for the wallet lock and for the native lane lock, and writes only once both are free', async (t) => {
  const c = await claimedCreateWorld(t);
  c.node.storage.include(c.signedCreate);
  const nativeLane = nativeWalletLaneKey({ network: NETWORK, chainIdentity: CHAIN }, c.wallet);
  // The copy also changes the native lane record, as a check that finishes it does.
  const resumed = async (copy) => copy.put(nativeLane, { ...await copy.get(nativeLane), observation: 'native-read-visible' });
  const { rc, op, real, walletKey } = checkOver(t, c, { resumed });
  const before = await real.entries();
  for (const key of [walletKey, nativeLane]) {
    await whileTaken(real, key, async () => {
      const { outcome, retryAfterMs } = await checkOver(t, c, { resumed }).rc.recheck(op);
      assert.deepEqual([outcome, retryAfterMs], ['journal_unavailable', RECHECK_BOUNDS.basePauseMs], key);
      assert.deepEqual(await real.entries(), before, `nothing is written while ${key} is taken`);
    });
  }
  assert.equal((await rc.recheck(op)).outcome, 'verified');
  assert.equal((await real.get(nativeLane)).observation, 'native-read-visible');
  assert.equal((await real.get(walletKey)).anchorReceipt.transactionRef.value, c.signedCreate.hash);
});

test('a record that appears in the journal during the read keeps its value, and nothing else is written', async (t) => {
  const c = await claimedCreateWorld(t);
  c.node.storage.include(c.signedCreate);
  const added = 'sr2/adapter/TEST-added', { clientJournal } = c.services(), before = await clientJournal.entries();
  const { rc, op, holds } = checkOver(t, c, { async resumed(copy) {
    await copy.put(added, { from: 'the copy' });
    await clientJournal.put(added, { from: 'another writer' });
  } });
  assert.equal((await rc.recheck(op)).outcome, 'journal_changed');
  assert.deepEqual(await clientJournal.entries(), [...before, [added, { from: 'another writer' }]]);
  assert.equal(holds.get(c.operationId), HELD);
});

test('a journal error or a record that reads back differently ends the check with a wait time, keeps the hold and writes nothing further', async (t) => {
  const c = await claimedCreateWorld(t);
  c.node.storage.include(c.signedCreate);
  const { clientJournal } = c.services(), before = await clientJournal.entries();
  for (const code of ['journal-busy', 'journal-fenced', 'journal-capacity']) {
    const refused = async () => { throw Object.assign(new Error(`TEST ${code}`), { code }); };
    const { rc, op, holds } = checkOver(t, c, { journal: code === 'journal-busy' ? { withWalletLock: refused } : { put: refused } });
    assert.deepEqual(await rc.recheck(op), { outcome: 'journal_unavailable', retryAfterMs: RECHECK_BOUNDS.basePauseMs }, code);
    assert.equal((await rc.recheck(op)).outcome, 'recheck_paused', code);
    assert.equal(holds.get(c.operationId), HELD, code);
  }
  // The journal takes the first record but keeps the older one: the second record is not written.
  const asked = [];
  const { rc, op } = checkOver(t, c, { journal: { put: async (key) => { asked.push(key); } } });
  assert.equal((await rc.recheck(op)).outcome, 'journal_unavailable');
  assert.equal(asked.length, 1);
  assert.deepEqual(await clientJournal.entries(), before);

  // On the page's route the same error is an answer with the time of the next check.
  const click = () => postJson(c.w.h, `/portal/api/purchase/${c.operationId}/protocol/recheck`, { token: c.token });
  await whileTaken(clientJournal, `sr2/wallet/${c.lane}`, async () => {
    let answer = await click();
    while (answer.body.poll?.pending) answer = await click();
    assert.deepEqual([answer.status, answer.body.verification?.outcome], [200, 'journal_unavailable']);
    assert.ok(answer.body.verification.retryAfterMs > 0);
  });
});

test('two explicit clicks consume one saved receipt and leave another hold alone, even if an old pending snapshot reappears', async t => {
  const { pendingAfterJournal } = await import('./helpers/mounted-start.mjs');
  const { w, effects, current, receipt } = await pendingAfterJournal(t);
  const { db, services } = w.app, op = current(), id = op.id;
  const { ops, clientJournal: journal, coordinates, switchOn } = services;
  const held = new Map([[id, HELD], ['another', HELD]]), parts = switchOn.restartParts;
  const recovery = () => db.prepare('SELECT revision, state FROM purchase_session_recovery WHERE operation_id=?').get(id);
  const before = recovery();
  let reads = 0;
  const check = () => {
    const rc = createRestartCheck({ db, ops, coordinates, journal, held,
      parts: { ...parts, readCreateSession(operation, exact, signal) {
        reads++;
        assert.deepEqual(exact, receipt);
        return parts.readCreateSession(operation, exact, signal);
      } },
      deliver: assert.fail, now: Date.now, paused: () => false, stopped: () => false, linkCurrent: () => true });
    t.after(() => rc.close());
    return () => rc.recheck(current(), { resume: true });
  };
  const resume = check();
  const answers = await Promise.all([resume(), resume()]);
  assert.deepEqual(answers.map(answer => answer.outcome), ['verified', 'verified']);
  assert.equal(reads, 1);
  assert.equal(current().status, 'agreement_pending');
  assert.equal(recovery().revision, before.revision + 1);
  assert.equal(recovery().state, 'active');
  assert.deepEqual([...held], [['another', HELD]]);
  const history = ops.history(id);
  assert.equal(history.filter(e => e.type === 'protocol_agreement' && e.data.outcome === 'anchored').length, 1);

  // The committed events survive. A conflicting snapshot is not a second receipt.
  db.prepare("UPDATE operations SET status='agreement_pending',state=? WHERE id=?").run(JSON.stringify(op.state), id);
  db.prepare("UPDATE purchase_session_recovery SET revision=revision+1,state='recovered' WHERE operation_id=?").run(id);
  held.set(id, HELD);
  assert.equal((await check()()).outcome, 'readback_only');
  assert.equal(reads, 1);
  assert.equal(held.get(id), HELD);
  assert.deepEqual(ops.history(id), history);
  assert.deepEqual(w.effects(), effects);
});
