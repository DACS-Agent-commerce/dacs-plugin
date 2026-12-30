import './helpers/lift-purchase-hold.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { canonicalize } from '@kynesyslabs/dacs';

const { createAccountService } = await import('../src/accounts.mjs');
const { walletLane } = await import('../src/portal/agreement-create-lane.mjs');
const { createRecoveryReaders, createRecoveryRows, recoverAtStartup } = await import('../src/sdk/purchase-recovery.mjs');
const { createRestartCancel } = await import('../src/sdk/restart-readback.mjs');
const { createRepeatedCancel } = await import('../src/sdk/repeated-cancel.mjs');
const { installedStart } = await import('./helpers/installed-start-world.mjs');
const { buyerRequests, finish, lane } = await import('./helpers/signed-relay-world.mjs');
const { PUBLIC_ORIGIN } = await import('./helpers/relay-world.mjs');
const { databaseRows } = await import('./helpers/database-rows.mjs');

const currentBindingDigest = () => 'saved-binding';
const owner = w => ({ operationId: w.purchase.id, accountId: w.purchase.read().accountId, wallet: w.buyer.address });

function reserve(w) {
  const { db } = w.opened;
  const rows = createRecoveryRows({ db, now: w.clock.now });
  return { ...rows.create({ ...owner(w), accounts: createAccountService({ db }), currentBindingDigest }), followStart: rows.followStart };
}

async function recorded(t) {
  const w = await installedStart(t, { reserve });
  await w.clickStart();
  const fetched = await w.fetchRequest();
  assert.equal(fetched.http, 200);
  const requests = buyerRequests({ wallet: () => w.buyer, clock: w.clock, origin: () => w.origin, publicOrigin: PUBLIC_ORIGIN });
  const steps = lane({ ...requests, wallet: w.buyer }, fetched.relayAccess);
  w.signatures = 0;
  function sign({ address }, request, fee) {
    const content = structuredClone(request.transaction.content), { network, chainIdentity, nonce } = content;
    const op = content.data[1], chunks = Math.ceil(Buffer.byteLength(JSON.stringify(op.data)) / 10240);
    const edit = (type, operation, amount) => ({ type, operation, amount, account: address, isRollback: false, txhash: '' });
    const storage = { type: 'storageProgram', target: content.to, isRollback: false, txhash: '',
      context: { operation: op.operation, sender: address, data: { variables: op, metadata: op.metadata } } };
    Object.assign(content, { reference_block: 7, from_ed25519_address: address, amount: '0',
      transaction_fee: { network_fee: fee, rpc_fee: fee, additional_fee: '0', rpc_address: null },
      gcr_edits: [edit('balance', 'remove', String(chunks * 1e9)), storage, edit('balance', 'remove', '1000000000'), edit('nonce', 'add', 1)] });
    w.signatures++;
    const tx = requests.signTx(JSON.parse(canonicalize(content)));
    tx.signature.data = '0x' + tx.signature.data;
    return { lane: walletLane({ network, chainIdentity, address }), stage: 'broadcast-started', nonce,
      hash: tx.hash, signatureDomain: { activated: false, chainId: null }, signedTransaction: tx, approved: { ...request, nonce } };
  }
  await w.sendCreate(fetched.request, async (_transport, _buyer, tx) => {
    await finish({ steps, tx, leaseId: await steps.lease() });
    assert.ok(w.node.holds(tx));
  }, sign);
  const view = await w.recheck();
  assert.deepEqual([view.http, view.status], [200, 'awaiting_approval'], w.attempt());
  w.approvals = 0;
  const { signHex } = w.buyer;
  w.buyer.signHex = message => {
    if (message.includes('purpose: approve-purchase')) w.approvals++;
    return signHex(message);
  };
  w.slots = openSlots(w);
  assert.ok(w.slots.account > 0 && w.slots.wallet > 0);
  return w;
}

function openSlots(w) {
  const { accountId, wallet } = owner(w);
  return w.opened.db.prepare(`SELECT sum(account_id = ?) AS account, sum(json_extract(terms, '$.buyer.wallet') = ?) AS wallet
    FROM operations WHERE kind = 'purchase' AND status IN ('agreement_pending','awaiting_approval','approved','payment_handoff')
    AND NOT (status IN ('agreement_pending','awaiting_approval') AND expires_at <= ?)`).get(accountId, wallet, new Date(w.clock.now()).toISOString());
}

async function checkEffects(w, { closed, approvals, handed = false }) {
  const { db, coordinates, journal } = w.opened, { id } = w.purchase;
  assert.deepEqual([w.agreements.length, w.signatures, w.approvals, ...w.sent()], [1, 1, approvals, 1, 1]);
  const slots = openSlots(w);
  assert.deepEqual([slots.account, slots.wallet], [w.slots.account - Number(closed), w.slots.wallet - Number(closed)]);
  assert.equal(w.purchase.history('cancelled').length, Number(closed));
  assert.equal(Boolean(coordinates.get(id)), handed);
  assert.equal(db.prepare("SELECT count(*) AS n FROM signed_relay_grants WHERE operation_id = ? AND kind = 'pay'").get(id).n, Number(handed));
  const { value: hash } = w.purchase.read().state.protocol.agreement.anchorReceipt.transactionRef;
  const { signedTransaction: tx, stage } = await journal.get('devnet/native-transfer/' + hash);
  assert.equal(stage, 'observed');
  assert.ok(w.node.holds(tx));
  const { transaction_fee: fee, gcr_edits: edits, data } = tx.content;
  const storage = BigInt(Math.ceil(Buffer.byteLength(canonicalize(data[1].data)) / 10240)) * 1000000000n;
  const debit = BigInt(edits[0].amount) + BigInt(edits[2].amount) + BigInt(fee.network_fee) + BigInt(fee.rpc_fee) + BigInt(fee.additional_fee);
  assert.equal(debit, storage + 3000000000n);
}

async function recover(w) {
  const { db, ops, coordinates, signedLane, journal, world: { delivery } } = w.opened;
  const accounts = createAccountService({ db }), held = new Map(), now = w.clock.now;
  const descriptor = { ...createRecoveryReaders({ db, accounts }), currentBindingDigest };
  await recoverAtStartup({ descriptor, journal, db, held, logger: { info() {}, warn() {} }, now });
  assert.equal(held.get(w.purchase.id), 'recovery_readback_only');
  return { db, ops, accounts, coordinates, signedLane, delivery, held, now };
}

async function restarted(w, journalOf = () => w.opened.journal) {
  const { db, ops, accounts, coordinates, signedLane, delivery, held, now } = await recover(w);
  const cancel = createRestartCancel({ db, ops, accounts, coordinates, held, now, currentBindingDigest,
    journalOf, deliveryOf: () => delivery, signedLaneOf: () => signedLane, stopped: () => false });
  const repeated = createRepeatedCancel({ db, ops });
  return async () => w.purchase.status() === 'cancelled' ? repeated(owner(w)) : cancel(owner(w));
}

async function checkCancel(w, cancel, effects) {
  const attempt = async () => {
    if (effects.closed) assert.equal((await cancel()).cancelled, true);
    else await assert.rejects(cancel(), { code: 'recovery_held' });
  };
  const { db, journal } = w.opened, before = databaseRows(db), entries = await journal.entries();
  await attempt();
  const after = databaseRows(db);
  if (!effects.closed) assert.equal(after, before);
  await checkEffects(w, effects);
  await attempt();
  assert.equal(databaseRows(db), after);
  assert.deepEqual(await journal.entries(), entries);
  await checkEffects(w, effects);
}

test('restart closes the recorded order once after a fee read fails following approval', async t => {
  const w = await recorded(t);
  let atFees;
  w.fees.once.push({ then(_resolve, reject) {
    atFees = [w.purchase.status(), w.db.prepare('SELECT count(*) AS n FROM approvals WHERE operation_id = ?').get(w.purchase.id).n];
    reject(new Error('fee unavailable'));
  } });
  await assert.rejects(w.purchase.approve(), { code: 'write-fee-cap' });
  assert.deepEqual(atFees, ['approved', 1]);
  assert.equal(w.purchase.status(), 'approved');
  await checkEffects(w, { closed: false, approvals: 1 });
  w.reopen();
  await checkCancel(w, await restarted(w), { closed: true, approvals: 1 });
});

for (const history of ['a middle event missing', 'only settled_verified added']) {
  test(`restart keeps the recorded order with ${history}`, async t => {
    const w = await recorded(t), { id } = w.purchase;
    const events = w.ops.history(id);
    assert.ok(events.length > 2);
    assert.equal(w.opened.signedLane({ operationId: id, kind: 'pay' }), 'unsigned');
    if (history === 'a middle event missing') {
      const middle = Math.floor(events.length / 2) + 1;
      assert.equal(w.db.prepare('DELETE FROM operation_events WHERE operation_id = ? AND seq = ?').run(id, middle).changes, 1);
    } else {
      w.ops.record(id, 'settled_verified', {});
      assert.deepEqual(w.ops.history(id).map(event => event.type), [...events.map(event => event.type), 'settled_verified']);
    }
    w.reopen();
    const cancel = await restarted(w);
    if (history === 'a middle event missing') assert.equal(w.opened.signedLane({ operationId: id, kind: 'pay' }), 'unknown');
    await checkCancel(w, cancel, { closed: false, approvals: 0 });
    assert.equal(w.purchase.status(), 'awaiting_approval');
  });
}

function barrier() {
  const arrived = Promise.withResolvers(), resume = Promise.withResolvers();
  return {
    stop() { arrived.resolve(); return resume.promise; },
    reached: task => Promise.race([arrived.promise, task.then(() => assert.fail('request ended before the barrier'))]),
    release: resume.resolve,
  };
}

for (const winner of ['cancellation', 'handout']) {
  test(`${winner} finishes first with the payment request marked and restart cancellation in progress`, async t => {
    const w = await recorded(t), { service, journal, db } = w.opened;
    const mark = barrier(), closing = barrier(), closes = winner === 'cancellation';
    // The page has a signature and a grant proof. Both still have to pass the client's approval step.
    w.opened.service = { ...service, async approve(args) {
      await mark.stop();
      return service.approve(args);
    } };
    const handout = w.purchase.approve();
    let cancellation;
    try {
      await mark.reached(handout);
      assert.equal(w.purchase.history('payment_handout_marked').length, 1);
      const cancel = await restarted(w, () => ({
        async entries() {
          const entries = await journal.entries();
          if (!closes) await closing.stop();
          return entries;
        },
        withWalletLock: (key, work) => journal.withWalletLock(key, async token => {
          const result = await work(token);
          if (closes && !key.startsWith('plugin/agreement/')) await closing.stop();
          return result;
        }),
      }));
      cancellation = cancel();
      await closing.reached(cancellation);
      assert.equal(w.purchase.status(), closes ? 'cancelled' : 'awaiting_approval');
      mark.release();
      if (closes) {
        await assert.rejects(handout, { code: 'invalid_state' });
        assert.equal(w.purchase.history('payment_handout_closed').length, 1);
      } else {
        const answer = await handout;
        assert.ok(answer.payload && answer.relay);
        assert.equal(w.purchase.status(), 'payment_handoff');
      }
      const before = databaseRows(db), entries = await journal.entries();
      closing.release();
      if (closes) assert.equal((await cancellation).cancelled, true);
      else await assert.rejects(cancellation, { code: 'recovery_held' });
      const effects = { approvals: 1, closed: closes, handed: !closes };
      await checkEffects(w, effects);
      if (closes) assert.equal((await cancel()).cancelled, true);
      else await assert.rejects(cancel(), { code: 'recovery_held' });
      assert.equal(databaseRows(db), before);
      assert.deepEqual(await journal.entries(), entries);
      await checkEffects(w, effects);
    } finally {
      mark.release();
      closing.release();
      await Promise.allSettled([handout, cancellation]);
    }
  });
}

for (const point of ['transition', 'commit']) {
  test(`reopen after the process ends at the recorded cancellation ${point}`, async t => {
    const w = await recorded(t), { id } = w.purchase;
    const { db, held } = await recover(w), { journal } = w.opened;
    const before = databaseRows(db), entries = await journal.entries();
    const child = fileURLToPath(new URL('./helpers/restart-recorded-order-close-child.mjs', import.meta.url));
    const input = { path: db.location(), journalPath: journal.path, owner: owner(w), binding: currentBindingDigest(),
      cause: held.get(id), at: w.clock.now(), point };
    const result = spawnSync(process.execPath, [child, JSON.stringify(input)], { encoding: 'utf8', timeout: 30000, killSignal: 'SIGKILL' });
    assert.ifError(result.error);
    assert.deepEqual([result.stdout, result.signal], [point, 'SIGKILL'], result.stderr);
    w.reopen();
    assert.deepEqual(await w.opened.journal.entries(), entries);
    if (point === 'transition') {
      assert.equal(databaseRows(w.opened.db), before);
      await checkEffects(w, { closed: false, approvals: 0 });
      await checkCancel(w, await restarted(w), { closed: true, approvals: 0 });
    } else {
      const after = databaseRows(w.opened.db);
      const repeated = createRepeatedCancel(w.opened);
      assert.equal(repeated(owner(w)).cancelled, true);
      assert.equal(databaseRows(w.opened.db), after);
      await checkEffects(w, { closed: true, approvals: 0 });
    }
  });
}
