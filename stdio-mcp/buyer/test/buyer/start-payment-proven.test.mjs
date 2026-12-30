// What a start does with a sent payment that the chain confirms: what it asks the seller, the wallet and the node for, how long it waits, and
// what the purchase shows afterwards. The whole server runs; the node, the seller and the Directory are doubles.
import assert from 'node:assert/strict';
import { rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, mock, test } from 'node:test';
import { atOnce, createPaymentWorld, holdTime, PAYMENTS, secondsUntil, settle } from '../helpers/start-payment-world.mjs';

const world = await createPaymentWorld({ after, mock }), { node, seller } = world;
const STATES = ['payment_handoff', 'broadcast_reported', 'payment_uncertain'];
const PAID = { mark: 'done', released: true, settlements: 1, isWhole: true };
const savedStatus = id => world.edit(db => db.prepare('SELECT status FROM operations WHERE id = ?').get(id).status);

/** One purchase whose payment is sent and in no block yet, kept once in each of its open states. */
const id = await world.pay(0, { mode: 'hidden', leaves: true });
world.keep('payment_handoff');
world.edit(db => db.prepare("UPDATE operations SET status = 'payment_uncertain' WHERE id = ?").run(id));
world.keep('payment_uncertain');
world.restore('payment_handoff');
// A start that finds no answer saves that the payment was sent.
const unanswered = world.start();
await unanswered.get();
await unanswered.close();
node.unseen = 0;
world.keep('broadcast_reported');

/**
 * The world of `state` with its payment in a block now. `isRegistered` also supplies an explicit wallet registration.
 * The seller drops the connection of each payment request.
 */
function confirmed(state, { isRegistered = false } = {}) {
  Object.assign(node, { silent: () => false, onRead: () => {}, lag: 0 });
  world.restore(state);
  node.include();
  assert.equal(savedStatus(id), state);
  if (isRegistered) world.register([id]);
}
/** Put a stop file into `folder` at read `number` of those that begin with the first question about the payment. Answers what that read was. */
function stopAtRead(folder, number) {
  let reads = 0, message = null;
  node.onRead = name => {
    if ((reads || name === 'getTransactionStatus') && ++reads === number) { message = name; writeFileSync(join(folder, 'STOP'), ''); }
  };
  return () => message;
}

test('a stop file that appears while the chain is read: the payment is saved as paid and nothing is asked, signed or sent, and the next start asks for the delivery', async t => {
  for (const [state, folder] of [...STATES.map(each => [each, 'stateDir']), ['broadcast_reported', 'keysDir']]) await t.test(`${state}, ${folder}`, async () => {
    confirmed(state, { isRegistered: true });
    const before = world.left(), stoppedAt = stopAtRead(world[folder], 1), start = world.start();
    const { readers } = await start.get(), { status, state: { protocol } } = readers.operation(id);
    assert.equal(stoppedAt(), 'getTransactionStatus');
    // The client saves the payment, sees the file and ends there.
    assert.deepEqual([status, protocol.stage, protocol.sellerSuspension.cause], ['settled_verified', 'seller-committed', 'writes_stopped']);
    assert.deepEqual([seller.asked, world.left()], [[], before]);
    await start.close();

    rmSync(join(world[folder], 'STOP'));
    node.onRead = () => {};
    const next = world.start(), opened = await next.get();
    assert.equal(opened.readers.operation(id).status, 'settled_verified');
    // The next start asks for the delivery that the stop held back, once. The payment is proven, so nothing else is asked, signed or sent.
    assert.deepEqual([world.payment(id), seller.asked, world.left()], [PAID, [PAYMENTS], before]);
    await next.close();
  });
});

test('a stop file at the last read before the payment request still stops the request', async () => {
  confirmed('broadcast_reported', { isRegistered: true });
  let reads = 0, last = 0;
  node.onRead = name => { if (reads || name === 'getTransactionStatus') { reads++; if (!seller.asked.length) last = reads; } };
  const whole = world.start();
  await whole.get();
  await whole.close();
  assert.deepEqual(seller.asked, [PAYMENTS]);
  assert.ok(last > 2 && last < reads, `${last} of ${reads} reads`);
  for (const [number, asked] of [[last, []], [last + 1, [PAYMENTS]]]) {
    confirmed('broadcast_reported', { isRegistered: true });
    const before = world.left(), stoppedAt = stopAtRead(world.stateDir, number), start = world.start();
    const { readers } = await start.get();
    assert.notEqual(stoppedAt(), null);
    assert.equal(readers.operation(id).status, 'settled_verified');
    assert.deepEqual([seller.asked, world.left()], [asked, before], `read ${number} of ${last}`);
    await start.close();
  }
});

test('a start with a stop file refuses before it reads anything, and the first start without it saves the payment as paid, once', async t => {
  for (const [state, folder] of [...STATES.map(each => [each, 'stateDir']), ['broadcast_reported', 'keysDir']]) await t.test(`${state}, ${folder}`, async () => {
    confirmed(state);
    const before = world.left(), held = world.payment(id), reads = [];
    node.onRead = name => reads.push(name);
    writeFileSync(join(world[folder], 'STOP'), '');
    const stopped = world.start();
    assert.equal((await settle(stopped.get())).code, 'writes_stopped');
    await stopped.close();
    assert.deepEqual([reads, seller.asked, world.left()], [[], [], before]);
    assert.deepEqual([savedStatus(id), world.payment(id), held.settlements], [state, held, 0]);

    rmSync(join(world[folder], 'STOP'));
    const start = world.start(), { readers } = await start.get();
    assert.equal(readers.operation(id).status, 'settled_verified');
    assert.deepEqual([world.payment(id), world.left()], [PAID, before]);
    await start.close();
  });
});

/** What the server says about a purchase that is paid and has no delivery yet. */
function assertPaid({ isError, structuredContent: view }) {
  assert.ok(!isError, JSON.stringify(view));
  assert.deepEqual([view.purchaseId, view.status, view.stage], [id, 'settled_verified', 'payment-observed']);
  assert.deepEqual(view.outcome, { class: 'unknown', code: 'settled_verified', retry: 'none', transportInvoked: null });
}

test('a start that confirms payment asks once and a due repeat uses the saved bytes without signing or paying again', async t => {
  for (const state of STATES) await t.test(state, async () => {
    confirmed(state);
    const before = world.left(), start = world.start(), { readers } = await start.get();
    assert.equal(readers.operation(id).state.protocol.sellerSuspension, undefined);
    assert.deepEqual([world.payment(id), seller.asked, world.left()], [PAID, [PAYMENTS], before]);
    const entries = Object.values(readers.operation(id).state.protocol.delegatedCommandHandoffs).filter(entry => entry.route === PAYMENTS);
    assert.equal(entries.length, 1);
    const saved = entries[0].bodyB64;
    assert.deepEqual(seller.bytes, [saved]);
    assert.equal(seller.sent[0].payload.txHash, node.blocks.at(-1).signed.hash);
    await start.close();

    const server = await world.server(), [{ listingId, version, seller: party }] = world.requests;
    assertPaid(await server.call('dacs_purchase_status', { purchaseId: id }));
    // The repeat opens the purchase part, so this is the second start.
    assertPaid(await server.call('dacs_buy', { listingId, version, seller: party }));
    assertPaid(await server.call('dacs_purchase_status', { purchaseId: id }));
    assert.deepEqual([world.payment(id), seller.asked, world.left()], [PAID, [PAYMENTS], before]);
    assert.deepEqual(seller.bytes, [saved]);

    world.advance(15_000);
    assertPaid(await server.call('dacs_buy', { listingId, version, seller: party }));
    assert.deepEqual([world.payment(id), seller.asked, world.left()], [PAID, [PAYMENTS, PAYMENTS], before]);
    await server.close();
    // The client can assign a new request ID. Each envelope is saved and carries the same payment command.
    const handoffs = world.edit(db => JSON.parse(db.prepare('SELECT state FROM operations WHERE id = ?').get(id).state).protocol.delegatedCommandHandoffs);
    const commands = seller.bytes.map(bytes => {
      const { requestId, body } = JSON.parse(Buffer.from(bytes, 'base64url'));
      assert.equal(bytes, handoffs[requestId].bodyB64);
      return JSON.stringify(body);
    });
    assert.deepEqual(commands, Array(2).fill(JSON.stringify(JSON.parse(Buffer.from(saved, 'base64url')).body)));
  });
});

test('with a registered wallet connection the start sends the seller one payment request and signs nothing, and a second start sends none', async () => {
  confirmed('broadcast_reported', { isRegistered: true });
  const before = world.left();
  for (let round = 1; round <= 2; round++) {
    const start = world.start(), { adapter } = await start.get();
    assertPaid({ structuredContent: await adapter.status(id) });
    assert.deepEqual([seller.asked, world.payment(id), world.left()], [[PAYMENTS], PAID, before], `start ${round}`);
    await start.close();
  }
  const [{ payload, ...command }] = seller.sent;
  assert.deepEqual(command, { route: PAYMENTS, jobId: payload.jobId });
  assert.deepEqual(Object.keys(payload).sort(), ['jobId', 'nativePaymentEvidence', 'payerPayingKey', 'txHash']);
  assert.equal(payload.txHash, node.blocks.at(-1).signed.hash);
});

const isPaymentRead = name => ['getTransactionStatus', 'getTxByHash'].includes(name);
/** Open a further factory while the test holds the time. Answers what it opened, or the code of its refusal, and the seconds it took. */
async function timedStart(t) {
  const start = world.start(), { seconds, answer } = await secondsUntil(t, world, start.get());
  return { seconds, code: answer.code, readers: answer.value?.readers, close: () => secondsUntil(t, world, start.close()) };
}
let others = null;
/** The world with three open payments that the node confirms. Answers the numbers of their purchases. */
async function severalOpen() {
  if (!others) {
    confirmed('broadcast_reported');
    const start = world.start();
    await start.get();
    await start.close();
    others = [await world.pay(1), await world.pay(2)];
    world.keep('several');
  }
  Object.assign(node, { silent: () => false, onRead: () => {}, lag: 0 });
  world.restore('several');
  const ids = [id, ...others];
  world.reopen(ids);
  for (const each of ids) assert.equal(savedStatus(each), 'broadcast_reported');
  return ids;
}

test('a seller that never answers, or answers byte by byte, holds no start up, also with three open payments', async t => {
  for (const mode of ['silent', 'slow']) await t.test(mode, async t => {
    const ids = await severalOpen(), before = world.left(), charges = ids.map(world.charge);
    seller.mode = mode;
    // Bytes that come slowly need an answer that they belong to.
    seller.refuse(PAYMENTS, mode === 'slow' ? { status: 409, error: 'payment_pending', message: 'The delivery is not ready yet. '.repeat(4) } : null);
    t.after(() => seller.refuse(PAYMENTS, null));
    holdTime(t);
    const start = await timedStart(t);
    assert.equal(start.code, null);
    assert.ok(start.seconds <= 10, `${start.seconds} s`);
    for (const each of ids) assert.equal(start.readers.operation(each).status, 'settled_verified');
    assert.deepEqual([ids.map(world.charge), world.left()], [charges, before]);
    await start.close();
  });
});

test('a node that leaves every read of a payment unanswered: the server opens within a minute, the payment stays unknown, and a later start confirms it', async t => {
  for (const state of STATES) await t.test(state, async t => {
    confirmed(state);
    const before = world.left(), held = world.payment(id);
    node.silent = isPaymentRead;
    holdTime(t);
    const start = await timedStart(t);
    assert.equal(start.code, null);
    assert.ok(start.seconds >= 10 && start.seconds <= 60, `${start.seconds} s`);
    // The wallet's own journal has the hash, so the client saves that the payment was sent.
    assert.equal(start.readers.operation(id).status, 'broadcast_reported');
    assert.deepEqual([world.payment(id), held.mark, held.released, seller.asked, world.left()], [held, 'issued', false, [], before]);
    await start.close();

    node.silent = () => false;
    const next = await timedStart(t);
    assert.equal(next.readers.operation(id).status, 'settled_verified');
    assert.deepEqual([world.payment(id), world.left()], [PAID, before]);
    await next.close();
  });
});

test('three open payments whose reads the node leaves unanswered: the server opens within a minute, and a later start confirms all three', async t => {
  const ids = await severalOpen(), before = world.left(), charges = ids.map(world.charge);
  node.silent = isPaymentRead;
  holdTime(t);
  for (const [status, from, to] of [['broadcast_reported', 20, 60], ['settled_verified', 0, 10]]) {
    const start = await timedStart(t);
    assert.ok(start.seconds >= from && start.seconds <= to, `${start.seconds} s`);
    for (const each of ids) assert.equal(start.readers.operation(each).status, status);
    assert.deepEqual([ids.map(world.charge), world.left()], [charges, before]);
    await start.close();
    node.silent = () => false;
  }
});

test('a node that answers nothing ends the start within a minute and changes nothing', async t => {
  confirmed('broadcast_reported');
  const before = world.left(), held = world.payment(id);
  node.silent = () => true;
  holdTime(t);
  const start = await timedStart(t);
  assert.equal(start.code, 'testnet_admission_refused');
  assert.ok(start.seconds <= 60, `${start.seconds} s`);
  await start.close();
  assert.deepEqual([savedStatus(id), world.payment(id), world.left()], ['broadcast_reported', held, before]);
});

test('a node that takes a second for each read: the start confirms the payment within a minute', async t => {
  confirmed('broadcast_reported');
  node.lag = 1000;
  holdTime(t);
  const start = await timedStart(t);
  assert.ok(start.seconds >= 10 && start.seconds <= 60, `${start.seconds} s`);
  assert.deepEqual([start.readers.operation(id).status, world.payment(id)], ['settled_verified', PAID]);
  await start.close();
});

test('the server, its tool list and its reading tools answer at once, before and while a purchase call opens the purchase part', async t => {
  const reading = ['dacs_search', 'dacs_purchase_status'], cases = [
    ['a silent seller', { isRegistered: true, mode: 'silent' }, [...reading, 'dacs_get_listing']],
    ['silent payment reads', { silent: isPaymentRead }, [...reading, 'dacs_get_listing']],
    ['a silent node', { silent: () => true }, reading],
  ];
  for (const [name, { isRegistered, mode = 'answer', silent = () => false }, tools] of cases) await t.test(name, async t => {
    confirmed('broadcast_reported', { isRegistered });
    const [{ listingId, version, seller: party }] = world.requests, listing = { listingId, version, seller: party };
    const inputs = { dacs_search: {}, dacs_purchase_status: { purchaseId: id }, dacs_get_listing: listing };
    seller.mode = mode;
    node.silent = silent;
    // No timer moves in here, so an answer that needs one never comes.
    holdTime(t);
    const opened = await atOnce(world.server());
    assert.ok(opened && !opened.code, 'the server starts at once');
    const server = opened.value, readAll = async (when, list = tools) => {
      for (const tool of list) {
        const answer = await atOnce(server.call(tool, inputs[tool]));
        assert.ok(answer && !answer.code && !answer.value.isError, `${tool} ${when} the opening`);
      }
    };
    assert.deepEqual((await atOnce(server.tools()))?.value, ['dacs_search', 'dacs_get_listing', 'dacs_buy', 'dacs_purchase_status']);
    // Since af0efb91 (BUYER.md), with purchases open, dacs_purchase_status on a PAYMENT_OUT purchase checks the chain before the opening.
    await readAll('before', tools.filter(tool => tool !== 'dacs_purchase_status'));
    const { held } = world, idle = held.size;
    let bought = null;
    settle(server.call('dacs_buy', listing)).then(answer => { bought = answer; });
    await secondsUntil(t, world, new Promise(resolve => { const look = () => { if (held.size > idle || bought) resolve(); else setImmediate(look); }; look(); }), 30);
    assert.deepEqual([bought, held.size, seller.asked], [null, idle + 1, mode === 'silent' ? [PAYMENTS] : []], 'the purchase call waits');
    await readAll('during');
    assert.equal(bought, null);
    node.silent = () => false;
    seller.mode = 'answer';
    await secondsUntil(t, world, server.close());
  });
});
