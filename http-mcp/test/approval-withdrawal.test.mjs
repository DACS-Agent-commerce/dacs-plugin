// A buyer takes back a purchase approval: what the page route saves, and which later step that refuses. The app, its route,
// database, sessions and client are the real ones; the node and the seller are scripted, and nothing reaches a network.
import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { copyFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { MINUTE, START, iso, sellerComposition, sellerSessionInputs } from './helpers/seller-composition-world.mjs';

const { default: express } = await import('express');
const { createPortalRouter } = await import('../src/portal/routes.mjs');
const { createApprovalWithdrawal, withWithdrawalGuard } = await import('../src/sdk/approval-withdrawal.mjs');
const { openDatabase } = await import('../src/store/database.mjs');

const WITHDRAW = 'withdraw-approval', COMMANDS = '/dacs/v1/sessions/commands', PAYMENTS = '/dacs/v1/payments';
const WITHDRAWN = { code: 'approval_withdrawn' }, CLOSED = { current: false, ...WITHDRAWN };
const NOTHING = { entered: [], sent: [], forbidden: [] };
const base64url = (value) => Buffer.from(value).toString('base64url');

const withdrawnAt = (db, { id }) => db.prepare('SELECT withdrawn_at FROM operations WHERE id = ?').get(id).withdrawn_at;
/** Everything stored for the order that a refused step could have changed. */
const stored = ({ db }, { id }) => ({ operation: { ...db.prepare('SELECT * FROM operations WHERE id = ?').get(id) }, approvals: db.prepare('SELECT * FROM approvals WHERE operation_id = ?').all(id),
  coordinates: db.prepare('SELECT * FROM write_coordinates WHERE operation_id = ?').all(id), consumed: db.prepare('SELECT * FROM challenges WHERE consumed_by = ?').all(id),
  relays: db.prepare('SELECT * FROM relay_capabilities WHERE operation_id = ?').all(id) });
const NOT_PAID = { coordinates: [], relays: [] };
const answerOf = ({ status, body }) => [status, body.error ?? body];
const refusal = (code, status = 409) => [status, code];

/** The page's routes over the world's own inputs with `changed` ones, on a server of its own; `before` runs ahead of each route. */
async function portalWith(t, world, changed, before = (_req, _res, next) => next()) {
  const server = express().use(before, createPortalRouter({ ...world.portalInputs, ...changed })).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.close(); server.closeAllConnections(); });
  return async (order, route) => {
    const response = await fetch(`http://127.0.0.1:${server.address().port}/portal/api/purchase/${order.id}/${route}`, { method: 'POST', headers: { 'content-type': 'application/json', connection: 'close' },
      body: JSON.stringify({ token: order.args.token }) });
    return { status: response.status, body: await response.json() };
  };
}

/** The page's challenge for the order's payment approval, signed by its wallet. */
async function signedApproval(world, order) {
  const { wallet } = order.buyer, { challengeId, message } = await world.facade.issueApprovalChallenge({ ...order.args, address: wallet.address });
  return { challengeId, signature: wallet.signHex(message) };
}

/** Takes the order to a committed approval whose payment handoff could not read the network fee. */
async function approved(world, order) {
  await world.committed(order);
  const signed = await signedApproval(world, order);
  world.atFees = () => { throw new Error('TEST-no-fee'); };
  try { await assert.rejects(world.facade.approve({ ...order.args, ...signed }), /write-fee-cap/); } finally { world.atFees = null; }
  assert.deepEqual([world.row(order).status, world.coordinates.get(order.id)], ['approved', null]);
}

test('withdrawal commits before buyer acknowledgement and survives restart', async (t) => {
  const world = await sellerComposition(t);
  const buyer = await world.buyer(), order = await world.order(buyer);
  await world.agreed(order);
  assert.ok(world.clock > Date.now() + 365 * 24 * 60 * MINUTE, 'the clock of this app runs far ahead of the wall clock');

  await t.test('a clock that reads no time, or a transaction that fails, withdraws nothing and acknowledges nothing', async (t) => {
    const before = stored(world, order);
    for (const tick of [NaN, undefined, 1.5, iso(START), Number.MAX_SAFE_INTEGER]) {
      let reads = 0;
      const post = await portalWith(t, world, { now: () => (reads++, tick) });
      assert.deepEqual([answerOf(await post(order, WITHDRAW)), stored(world, order)], [refusal('not_found', 404), before], `a clock that reads ${tick}: no link is open`);
      assert.ok(reads > 0);
    }
    // The first trigger fails the write itself, the second one the commit after it.
    const { db } = world;
    db.exec('CREATE TABLE test_dangling (account TEXT REFERENCES accounts(id) DEFERRABLE INITIALLY DEFERRED)');
    for (const [fault, body] of [['the write', "SELECT RAISE(ABORT, 'TEST-write-refused')"], ['the commit', "INSERT INTO test_dangling VALUES ('TEST-no-account')"]]) {
      db.exec(`CREATE TRIGGER test_fault AFTER UPDATE OF withdrawn_at ON operations BEGIN ${body}; END`);
      const { status, body: answer } = await world.post(order, WITHDRAW);
      assert.deepEqual([status, answer.withdrawn, stored(world, order)], [500, undefined, before], fault);
      db.exec('DROP TRIGGER test_fault');
    }
    db.exec('DROP TABLE test_dangling');
    for (const missing of [{}, { db }, { now: Date.now }, { db: {}, now: Date.now }, { db, now: START }, { db, now: async () => START }]) assert.throws(() => createApprovalWithdrawal(missing), TypeError);
  });

  await t.test('a process that ends after the commit and before the answer has withdrawn the approval', async (t) => {
    world.clock = START + 7 * MINUTE + 1;
    const { config: { databasePath }, dataDir } = world.h, images = [];
    /** Copies the database files as they are at this moment, as a process that ends here leaves them. */
    const image = (name) => {
      const path = join(dataDir, `TEST-${name}.sqlite`);
      for (const suffix of ['', '-wal']) if (existsSync(`${databasePath}${suffix}`)) copyFileSync(`${databasePath}${suffix}`, `${path}${suffix}`);
      return path;
    };
    const stopped = await portalWith(t, world, {}, (_req, res, next) => {
      res.json = () => { images.push(image('stopped')); res.destroy(); };
      next();
    });
    const standing = image('standing');
    await assert.rejects(stopped(order, WITHDRAW), TypeError, 'the buyer gets no answer');
    assert.equal(images.length, 1);
    const { after: session } = await world.reopen(buyer), operation = world.row(order);
    const read = (path) => {
      const db = openDatabase(path);
      try {
        const { approvalReaderFor } = sellerSessionInputs({ db, accountId: buyer.accountId, wallet: buyer.wallet.address, admission: session.admission, now: () => world.clock, readVerifiedSeller: () => null });
        const reader = approvalReaderFor(operation);
        return [withdrawnAt(db, order), reader.readBeginState(order.id), reader.read(order.id)];
      } finally { db.close(); }
    };
    const [none, begin, approval] = read(standing);
    assert.deepEqual([none, begin, approval.current], [null, { current: true }, true], 'before the withdrawal both answers are open');
    assert.deepEqual(read(images[0]), [iso(START + 7 * MINUTE + 1), CLOSED, CLOSED]);
    assert.deepEqual([withdrawnAt(world.db, order), answerOf(await world.post(order, WITHDRAW))], [iso(START + 7 * MINUTE + 1), refusal('approval_withdrawn')], 'a repeat after the lost answer says so');
  });
});

test('withdrawn approval cannot become current again', async (t) => {
  const world = await sellerComposition(t), { db, h: { config: { databasePath } } } = world;
  // Another process's connection to the same file.
  const elsewhere = openDatabase(databasePath);
  t.after(() => { if (elsewhere.isOpen) elsewhere.close(); });
  const withdrawElsewhere = createApprovalWithdrawal({ db: elsewhere, now: () => world.clock });
  const withdrawNow = (order) => withdrawElsewhere(order.id, order.buyer.accountId);
  const STAGES = { agreement_pending: world.begun, awaiting_approval: world.committed, approved: (order) => approved(world, order), payment_handoff: world.handedOff };
  const orderAt = async (status) => {
    const order = await world.order(await world.buyer());
    await STAGES[status](order);
    assert.deepEqual([world.row(order).status, withdrawnAt(db, order)], [status, null]);
    world.forget();
    return order;
  };

  for (const status of ['agreement_pending', 'awaiting_approval', 'approved']) {
    await t.test(`of two withdrawals of a purchase that is ${status}, one commits, and the other and a repeat are refused`, async () => {
      const order = await orderAt(status), before = stored(world, order);
      const answers = await Promise.all([world.post(order, WITHDRAW), world.post(order, WITHDRAW)]);
      assert.deepEqual(answers.map(answerOf).sort(([a], [b]) => a - b), [[200, { withdrawn: true }], refusal('approval_withdrawn')]);
      const after = stored(world, order);
      assert.deepEqual(after, { ...before, operation: { ...before.operation, withdrawn_at: iso(world.clock) } }, 'one column changes');
      world.clock += 1;
      assert.deepEqual(answerOf(await world.post(order, WITHDRAW)), refusal('approval_withdrawn'));
      assert.throws(() => withdrawNow(order), WITHDRAWN);
      assert.deepEqual([stored(world, order), world.effects()], [after, NOTHING], 'nothing is signed, sent or paid by a withdrawal');
      world.clock = START;
      // Closed afterwards, it still counts as withdrawn.
      db.prepare("UPDATE operations SET status = 'cancelled' WHERE id = ?").run(order.id);
      assert.deepEqual(answerOf(await world.post(order, WITHDRAW)), refusal('approval_withdrawn'));
    });
  }

  await t.test('a wrong link, another account or an unknown purchase withdraws nothing', async () => {
    const order = await orderAt('awaiting_approval'), other = await orderAt('awaiting_approval'), before = [stored(world, order), stored(world, other)];
    for (const wrong of [{ ...order, args: other.args }, { ...order, id: 'pur_TEST-unknown' }, { ...order, args: {} }]) assert.deepEqual(answerOf(await world.post(wrong, WITHDRAW)), refusal('not_found', 404));
    assert.throws(() => withdrawElsewhere(order.id, other.buyer.accountId), { code: 'not_found' });
    db.prepare("UPDATE operations SET kind = 'identity' WHERE id = ?").run(other.id);
    assert.throws(() => withdrawNow(other), { code: 'not_found' }, 'not a purchase');
    db.prepare("UPDATE operations SET kind = 'purchase' WHERE id = ?").run(other.id);
    assert.deepEqual([stored(world, order), stored(world, other)], before);
  });

  await t.test('a withdrawn purchase is neither approved nor handed to the wallet, also in a new session', async () => {
    const order = await orderAt('awaiting_approval'), signed = await signedApproval(world, order);
    assert.deepEqual(answerOf(await world.post(order, WITHDRAW)), [200, { withdrawn: true }]);
    const after = stored(world, order);
    assert.deepEqual([after.approvals, after.consumed, after.coordinates, after.relays], [[], [], [], []]);
    world.forget();
    for (const session of ['the same session', 'a new session']) {
      for (const [route, body] of [['approve', signed], ['handoff', {}]]) {
        const answer = await world.post(order, route, body);
        assert.deepEqual([answerOf(answer), answer.body.payload, answer.body.relayAccess], [refusal('approval_withdrawn'), undefined, undefined], `${route} in ${session}`);
      }
      assert.deepEqual([stored(world, order), world.effects()], [after, NOTHING], session);
      await world.reopen(order.buyer);
    }
  });

  await t.test('once the payment is with the wallet a withdrawal is refused, and its report still reaches the seller', async () => {
    const order = await orderAt('payment_handoff'), before = stored(world, order);
    assert.equal(before.coordinates.length, 1);
    assert.deepEqual([answerOf(await world.post(order, WITHDRAW)), stored(world, order)], [refusal('invalid_state'), before]);
    const reported = async (paid) => {
      const hash = await world.pay(paid, 'included');
      world.forget();
      const answer = await world.post(paid, 'report', { txHash: hash });
      return [answer.status, world.sends.map(({ path, parsed }) => [path, parsed.body.route])];
    };
    assert.deepEqual(await reported(order), [200, [[COMMANDS, PAYMENTS]]]);
    // The reason for that rule: a paid purchase marked withdrawn could no longer be reported.
    const marked = await orderAt('payment_handoff');
    db.prepare('UPDATE operations SET withdrawn_at = ? WHERE id = ?').run(iso(START), marked.id);
    assert.deepEqual((await reported(marked))[1], []);
    assert.deepEqual(world.sessionOf(marked.buyer).approvalReaderFor(world.row(marked)).read(marked.id), CLOSED);
  });

  await t.test('a record that does not say clearly that no payment was handed out is refused', async () => {
    for (const [fault, status, spoil] of [['coordinates beside an approved purchase', 'approved', ({ id, buyer: { wallet } }) => world.coordinates.save({ operationId: id, kind: 'dem-transfer', network: 'demos-testnet', from: wallet.address, nonceFence: 1,
      expectedNonce: 2, target: world.seller.address, amountOs: '1', payload: {} })],
    ...['payment_uncertain', 'cancelled', 'TEST-unknown'].map((next) => [`${next} without coordinates`, 'awaiting_approval', ({ id }) => db.prepare('UPDATE operations SET status = ? WHERE id = ?').run(next, id)])]) {
      const order = await orderAt(status);
      spoil(order);
      const before = stored(world, order);
      assert.throws(() => withdrawNow(order), { code: 'invalid_state' }, fault);
      assert.deepEqual([(await world.post(order, WITHDRAW)).status, stored(world, order)], [409, before], fault);
    }
  });

  /** Withdraws on the other connection after the facade's own check, as the client's `approve` starts. */
  const raceApproval = async (order) => {
    const signed = await signedApproval(world, order), before = stored(world, order);
    world.forget();
    world.atEntry = () => { world.atEntry = null; withdrawNow(order); };
    const answer = await world.post(order, 'approve', signed);
    assert.deepEqual([world.atEntry, world.effects()], [null, { ...NOTHING, entered: ['approve'] }]);
    return { answer, before, after: stored(world, order) };
  };
  /** Withdraws on the other connection while the handoff that follows a committed approval, or an explicit one, reads the network fee. */
  const raceHandoff = async (order, route) => {
    const body = route === 'approve' ? await signedApproval(world, order) : {};
    world.forget();
    world.atFees = () => { world.atFees = null; withdrawNow(order); };
    const answer = await world.post(order, route, body);
    assert.equal(world.atFees, null);
    return { answer, after: stored(world, order) };
  };
  const refusedUnpaid = ({ answer, after }) => {
    assert.deepEqual([answerOf(answer), answer.body.payload, answer.body.relayAccess], [refusal('approval_withdrawn'), undefined, undefined]);
    assert.deepEqual([after.operation.withdrawn_at, { coordinates: after.coordinates, relays: after.relays }], [iso(world.clock), NOT_PAID]);
  };

  await t.test('a withdrawal that commits before the approval rolls that approval back whole', async () => {
    const order = await orderAt('awaiting_approval'), { answer, before, after } = await raceApproval(order);
    refusedUnpaid({ answer, after });
    assert.deepEqual(after, { ...before, operation: { ...before.operation, withdrawn_at: iso(world.clock) } }, 'no approval, no used challenge and no new status');
  });

  for (const [when, status, route] of [['between an approval and its own handoff', 'awaiting_approval', 'approve'], ['during an explicit handoff', 'approved', 'handoff']]) {
    await t.test(`a withdrawal that commits ${when} hands no payment out and keeps the approval as history`, async () => {
      const order = await orderAt(status), { answer, after } = await raceHandoff(order, route);
      refusedUnpaid({ answer, after });
      assert.deepEqual([after.operation.status, after.approvals.length, after.consumed.length], ['approved', 1, 1]);
    });
  }

  await t.test('a handoff that commits first keeps its payment, and the withdrawal is refused', async () => {
    const order = await orderAt('awaiting_approval'), signed = await signedApproval(world, order);
    const [handed, withdrawal] = [await world.post(order, 'approve', signed), await world.post(order, WITHDRAW)], after = stored(world, order);
    assert.deepEqual([handed.status, handed.body.status, answerOf(withdrawal)], [200, 'payment_handoff', refusal('invalid_state')]);
    assert.deepEqual([after.operation.withdrawn_at, after.coordinates.length, typeof handed.body.payload], [null, 1, 'object']);
  });

  await t.test('a failure that is not the withdrawal guard\'s own is passed on as it is', async () => {
    const order = await orderAt('awaiting_approval'), guarded = (invoke) => withWithdrawalGuard({ db, accountId: order.buyer.accountId, operationId: order.id, invoke });
    const own = { code: 'ERR_SQLITE_ERROR', errcode: 1811, message: 'dacs_approval_withdrawn' };
    for (const other of [{ code: 'TEST_other' }, { errcode: 1555 }, { message: 'TEST-other-trigger' }]) {
      const { message, ...rest } = { ...own, ...other }, error = Object.assign(new Error(message), rest);
      await assert.rejects(guarded(() => { throw error; }), (thrown) => thrown === error);
    }
    const cause = Object.assign(new Error(own.message), { code: own.code, errcode: own.errcode });
    await assert.rejects(guarded(async () => { throw cause; }), (thrown) => thrown.code === 'approval_withdrawn' && thrown.cause === cause);
    let calls = 0;
    assert.equal(await guarded(async () => ++calls), 1, 'the step runs once and its answer is passed on');
    await assert.rejects(withWithdrawalGuard({ db, accountId: 'TEST-other', operationId: order.id, invoke: () => ++calls }), { code: 'not_found' });
    withdrawNow(order);
    await assert.rejects(guarded(() => ++calls), WITHDRAWN);
    assert.equal(calls, 1);
  });

  await t.test('without its trigger each of these races ends in an approval or a payment', async () => {
    db.exec('DROP TRIGGER withdrawn_before_approval');
    assert.throws(() => openDatabase(databasePath), { code: 'purchase_state_schema_mismatch' }, 'the app does not start on a file without it');
    const first = await raceApproval(await orderAt('awaiting_approval'));
    assert.deepEqual([first.after.approvals.length, first.after.consumed.length, first.after.operation.status, first.after.coordinates], [1, 1, 'approved', []]);
    const next = await orderAt('approved');
    db.exec('DROP TRIGGER withdrawn_before_handoff');
    const second = await raceHandoff(next, 'handoff');
    assert.deepEqual([second.answer.status, second.after.coordinates.length, second.after.operation.status], [200, 1, 'payment_handoff']);
  });
});

test('a buyer session reads the approval of its own account, purchase and live binding', async (t) => {
  const world = await sellerComposition(t);
  const first = await world.buyer(), second = await world.buyer(), session = world.sessionOf(first);
  const order = await world.order(first), next = await world.order(first), other = await world.order(second);
  for (const each of [order, next, other]) await world.agreed(each);
  const readerOf = (reading, of) => reading.approvalReaderFor(world.row(of));
  const MISSING = { current: false, code: 'approval_missing' };
  for (const of of [order, next, other]) {
    const reading = world.sessionOf(of.buyer), answer = readerOf(reading, of).read(of.id), { sessionBegin } = world.row(of).state.protocol;
    assert.deepEqual([answer.current, answer.purchaseId, answer.buyer, answer.binding === reading.admission.binding], [true, of.id, sessionBegin.scope.buyer, true]);
    assert.deepEqual(readerOf(reading, of).readBeginState(of.id), { current: true });
    assert.notEqual(readerOf(reading, of), readerOf(reading, of), 'made anew at each lookup');
  }
  for (const [why, reader, id] of [["the other buyer's purchase", readerOf(session, other), other.id], ["the same buyer's next purchase", readerOf(session, order), next.id]]) {
    assert.deepEqual([reader.read(id), reader.readBeginState(id)], [MISSING, MISSING], why);
  }
  const { before, after } = await world.reopen(first), { binding } = readerOf(after, order).read(order.id);
  assert.deepEqual([binding === after.admission.binding, binding === before.admission.binding], [true, false], 'the live session, not the one it replaced');

  assert.deepEqual(answerOf(await world.post(order, WITHDRAW)), [200, { withdrawn: true }]);
  world.forget();
  world.jobOf(order).committable = false;
  await world.facade.agreementSubmit(order.args);
  assert.deepEqual([world.effects(), world.lookups.length > 0], [{ ...NOTHING, entered: ['agreementSubmit'] }, true], 'refused before its first byte');
  const asked = world.row(order).state.protocol.attempts.find(({ step }) => step === 'commit-request');
  assert.deepEqual([asked.outcome, asked.reason, readerOf(after, order).read(order.id)], ['unavailable', 'the current purchase approval does not authorize this seller request', CLOSED]);
  world.forget();
  await world.facade.agreementSubmit(next.args);
  assert.deepEqual(world.sends.map(({ path }) => path), [COMMANDS], "the buyer's other purchase goes on");
});

test('a withdrawal and a begin at the same moment end in one order', async (t) => {
  const world = await sellerComposition(t), elsewhere = openDatabase(world.h.config.databasePath);
  t.after(() => { if (elsewhere.isOpen) elsewhere.close(); });
  const withdraw = createApprovalWithdrawal({ db: elsewhere, now: () => world.clock });
  const signed = async () => {
    const order = await world.order(await world.buyer()), { wallet, accountId } = order.buyer;
    const { message } = await world.begin('agreementBeginRequest', { ...order.args, address: wallet.address });
    world.forget();
    return { order, withdrawNow: () => withdraw(order.id, accountId), accept: () => world.begin('agreementBeginAccept', { ...order.args, buyerProofSignature: base64url(wallet.signBytes(message)) }) };
  };
  const protocolOf = (order) => world.row(order).state.protocol;

  // The two reads of the approval: as the request is saved, and at the seller connection just before its first byte.
  for (const [when, hook, attempts] of [['before the begin is saved', 'atEntry', 0], ['before the first byte of a saved begin', 'connecting', 1]]) {
    const { order, withdrawNow, accept } = await signed();
    world[hook] = () => { world[hook] = null; assert.equal(withdrawNow(), true); };
    await assert.rejects(accept(), WITHDRAWN, when);
    const { sessionBegin, sellerRequests = {} } = protocolOf(order);
    assert.deepEqual([world[hook], world.sends, sessionBegin.claim, Object.keys(sellerRequests).length], [null, [], undefined, attempts], when);
    await assert.rejects(accept(), WITHDRAWN, 'and so is a repeat');
    assert.deepEqual(world.sends, []);
  }

  const { order, withdrawNow, accept } = await signed(), { send } = world;
  world.send = async (request) => {
    const answer = await send(request);
    withdrawNow();
    return answer;
  };
  await accept().catch(() => null);
  world.send = send;
  assert.deepEqual([world.sends.length, withdrawnAt(world.db, order)], [1, iso(world.clock)], 'a begin already sent is not called back, and the withdrawal stands');
  await assert.rejects(accept(), WITHDRAWN);
  assert.equal(world.sends.length, 1, 'nothing more is sent');
});
