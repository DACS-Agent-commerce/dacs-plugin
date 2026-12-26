// The shipped composition behind the purchase hold, which is lifted in this process: its own facade refuses the approval and the
// payment of a withdrawn purchase, and its own sessions decide how long a seller session may run.
import test from 'node:test';
import assert from 'node:assert/strict';
import './helpers/lift-purchase-hold.mjs';

const { contentHash } = await import('@kynesyslabs/dacs');
const installedClient = await import('@kynesyslabs/dacs-client');
const { LISTING, SELLER_ENDPOINT, admittedSessionWorld } = await import('./helpers/admitted-session.mjs');
const { postJson, purchaseArgs, recordingClient, saveRow } = await import('./helpers/switch-on-world.mjs');
const { createApprovalWithdrawal } = await import('../src/sdk/approval-withdrawal.mjs');
const { openDatabase } = await import('../src/store/database.mjs');

const post = ({ h }, { operationId, handoffToken }, route) => postJson(h, `/portal/api/purchase/${operationId}/${route}`, { token: handoffToken, challengeId: 'TEST-challenge', signature: 'TEST-signature' });
const stored = ({ h: { app: { db } } }, { operationId }) => ['SELECT * FROM operations WHERE id = ?', 'SELECT * FROM approvals WHERE operation_id = ?', 'SELECT * FROM write_coordinates WHERE operation_id = ?',
  'SELECT * FROM relay_capabilities WHERE operation_id = ?'].map((sql) => db.prepare(sql).all(operationId).map((row) => ({ ...row })));

test('the shipped facade refuses approval and payment of a withdrawn purchase', async (t) => {
  // The client's service, whose two payment steps lose to a withdrawal on another connection just before they write.
  let withdraw;
  const lost = [];
  const purchaseClientNamespace = { ...installedClient, createPurchaseService(options) {
    const service = installedClient.createPurchaseService(options), { db, store, coordinates } = options;
    if (options.passiveOnly === true) return service;
    const losing = (name, write) => async ({ operationId }) => {
      lost.push(name);
      withdraw(operationId);
      return store.transaction(db, () => write(operationId));
    };
    return { ...service,
      approve: losing('approve', (id) => {
        db.prepare("INSERT INTO challenges (id, nonce, purpose, binding, message, issued_at, expires_at) VALUES (?, ?, 'TEST', 'TEST', 'TEST', 'TEST', 'TEST')").run(`TEST-${id}`, `TEST-${id}`);
        db.prepare("INSERT INTO approvals (id, operation_id, challenge_id, signer_address, terms_hash, signature, approved_at) VALUES (?, ?, ?, 'TEST', 'TEST', 'TEST', 'TEST')").run(`TEST-${id}`, id, `TEST-${id}`);
      }),
      prepareHandoff: losing('prepareHandoff', (id) => coordinates.save({ operationId: id, kind: 'dem-transfer', network: 'demos-testnet', from: 'TEST', nonceFence: 1, expectedNonce: 2, target: 'TEST', amountOs: '1', payload: {} })),
    };
  } };
  const world = await admittedSessionWorld(t, { appOptions: { purchaseClientNamespace } }), buyer = await world.linkBuyer(), { accountId } = buyer;
  const elsewhere = openDatabase(world.h.config.databasePath), commit = createApprovalWithdrawal({ db: elsewhere, now: Date.now });
  t.after(() => { if (elsewhere.isOpen) elsewhere.close(); });
  withdraw = (id) => commit(id, accountId);
  const seed = async (status) => {
    const seeded = await world.seedPurchase({ ...buyer, status });
    saveRow(world.h, { operationId: seeded.operationId, accountId, wallet: buyer.wallet });
    // A purchase at these steps has a saved seller session. Its end is part of the time to pay, which is checked before both steps.
    const { db } = world.h.app, { state, expires_at: ends } = db.prepare('SELECT state, expires_at FROM operations WHERE id = ?').get(seeded.operationId), saved = JSON.parse(state);
    saved.protocol.sessionCommandCapability = { expiresAt: Date.parse(ends) };
    db.prepare('UPDATE operations SET state = ? WHERE id = ?').run(JSON.stringify(saved), seeded.operationId);
    return seeded;
  };

  await t.test('one withdrawn before the call is refused before a buyer session opens', async () => {
    const early = await seed('awaiting_approval');
    assert.deepEqual((await post(world, early, 'withdraw-approval')).body, { withdrawn: true });
    const before = stored(world, early);
    for (const route of ['approve', 'handoff']) {
      const { status, body } = await post(world, early, route);
      assert.deepEqual([status, body.error, body.payload], [409, 'approval_withdrawn', undefined], route);
    }
    assert.deepEqual([stored(world, early), world.captured.protocols.length, lost], [before, 0, []]);
  });

  for (const [route, status, name] of [['approve', 'awaiting_approval', 'approve'], ['handoff', 'approved', 'prepareHandoff']]) {
    await t.test(`one withdrawn during ${route} is refused the same way, with nothing saved`, async () => {
      const late = await seed(status), [[operation]] = stored(world, late);
      const answer = await post(world, late, route), [[row], ...written] = stored(world, late);
      assert.deepEqual([answer.status, answer.body.error, answer.body.payload], [409, 'approval_withdrawn', undefined]);
      assert.deepEqual([lost.pop(), row, written], [name, { ...operation, withdrawn_at: row.withdrawn_at }, [[], [], []]]);
      assert.equal(typeof row.withdrawn_at, 'string');
    });
  }
  assert.deepEqual([world.counters.walletRequests, world.counters.sellerRequests], [0, 0]);
});

test('a shipped buyer session takes a seller step only up to the deadline its purchase saved', async (t) => {
  const reached = [], client = recordingClient({ session: { protocolRecheck: async (_method, { operationId }) => { reached.push(operationId); throw new installedClient.OperationError('TEST_client_reached', 'TEST'); } } });
  let listingAnswer;
  const world = await admittedSessionWorld(t, { appOptions: { purchaseClientNamespace: client.purchaseClientNamespace, listingVerifierFactory: () => ({ verify: async () => listingAnswer }) } });
  const buyer = await world.linkBuyer(), { ops, purchases } = world.h.app.services;
  const orderOf = (key) => {
    const args = purchaseArgs(world.h, buyer.user, { key, jobId: `job-${key}` });
    args.state.protocol.listing = LISTING;
    args.terms.protocol.sellerAgent = SELLER_ENDPOINT;
    const { operation: { id, terms }, handoffToken: token } = ops.createIdempotent({ ...args, termsHash: contentHash(args.terms) });
    saveRow(world.h, { operationId: id, accountId: buyer.accountId, wallet: buyer.wallet });
    listingAnswer = { transactable: true, checks: [], ...terms.listing, seller: terms.seller.claim, listing: LISTING };
    return { operationId: id, token };
  };
  const setDeadline = ({ operationId }, at) => world.h.app.db.prepare('UPDATE operations SET expires_at = ? WHERE id = ?').run(new Date(at).toISOString(), operationId);

  const order = orderOf('consistent');
  await assert.rejects(purchases.protocolRecheck(order), { code: 'TEST_client_reached' });
  assert.deepEqual(reached, [order.operationId], 'inside the saved window the step reaches the client once');
  for (const [key, at, code] of [['later', Date.now() + 7_200_000, 'seller_session_policy_invalid'], ['past', Date.now() - 1, 'session_key_expired']]) {
    const changed = orderOf(key);
    setDeadline(changed, at);
    await assert.rejects(purchases.protocolRecheck(changed), { code }, key);
  }
  assert.equal(reached.length, 1);
});
