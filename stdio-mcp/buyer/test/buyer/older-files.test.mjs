// Reopen the buyer over each saved set of wallet files, with the same state folder and scripted chain.
import assert from 'node:assert/strict';
import { chmodSync, copyFileSync, cpSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import test from 'node:test';
import { createPayWorld } from '../helpers/pay-world.mjs';
import { newHome } from '../helpers/unsent-anchor.mjs';

const { recordWalletJournalIdentity } = await import('../../src/journal.mjs');
const stages = ['before order claim', 'before payment approval', 'before payment claim'];
async function open(t, home, options) {
  const world = await createPayWorld(t, { home, ports: () => ({ stateDir: join(home, 'state') }), ...options });
  // The runtime records the durable wallet journal identity when opening that journal.
  await world.journal.withLock(owner => recordWalletJournalIdentity(world.journal, owner, world.durableJournal.journalId));
  return world;
}

// Chain and seller data belong to the fixture. The wallet lock belongs to the running process.
function copyFiles(from, to) {
  const local = dir => readdirSync(dir).filter(name => !['node.json', 'agreements.json', 'state', 'wallet.purchase-lock'].includes(name));
  for (const name of local(to)) rmSync(join(to, name), { recursive: true, force: true });
  for (const name of local(from)) cpSync(join(from, name), join(to, name), { recursive: true });
  for (const item of readdirSync(to, { recursive: true, withFileTypes: true })) {
    if (item.isDirectory()) chmodSync(join(item.parentPath, item.name), 0o700);
  }
}

async function paidCopies(t, included) {
  const home = newHome(t), world = await open(t, home), copies = new Map();
  function save(key) {
    const folder = newHome(t);
    copyFiles(home, folder);
    copies.set(key, folder);
  }
  world.on('guard.claimPreparedWrite', (run, owner, input) => {
    save(input.kind === 'payment' ? stages[2] : stages[0]);
    return run();
  });
  world.on('guard.recordApproval2', run => { save(stages[1]); return run(); });
  const start = await world.startAnchored();
  assert.equal(start.startRes.code, null, start.startRes.message);
  if (!included) {
    world.node.onApplied = null;
    world.node.mode = 'lost';
  }
  const paid = await world.pay(start);
  assert.equal(world.node.broadcasts, 2, paid.message);
  assert.equal(world.node.included.length, included ? 2 : 1);
  if (included) assert.equal(paid.value?.status, 'settled_verified');
  assert.deepEqual([...copies.keys()], stages);
  await world.close();
  save('latest');
  for (const file of ['node.json', 'agreements.json']) copyFileSync(join(home, file), join(copies.get('latest'), file));
  return { home, copies, id: start.id, deadline: start.deadlineAt };
}

const label = result => result.code ?? result.value.status;
const noWrites = world => {
  const { keystoreEntries, messages, signatures, sends, confirms, broadcasts } = world.effects();
  assert.deepEqual({ keystoreEntries, messages, signatures, sends, confirms, broadcasts }, { keystoreEntries: 0, messages: 0, signatures: 0, sends: 0, confirms: 0, broadcasts: 0 });
};

for (const included of [true, false]) {
  test(`reopen purchase files with payment ${included ? 'in a block' : 'awaiting inclusion'}`, async t => {
    const { home, copies, id, deadline } = await paidCopies(t, included);
    const mark = markPath(home), current = readFileSync(mark);
    for (const stage of stages) await t.test(stage, async t => {
      for (const file of ['node.json', 'agreements.json']) copyFileSync(join(copies.get('latest'), file), join(home, file));
      copyFiles(copies.get(stage), home);
      const world = await open(t, home);
      assert.equal(world.node.included.length, included ? 2 : 1);
      const before = await world.saved(id);
      assert.deepEqual(before.held, ['anchor', 'payment']);
      if (stage === stages[0]) assert.equal(before.slots['1:anchor-create'].writeState, 'approved');
      if (stage === stages[1]) assert.equal(before.approval2, null);
      if (stage === stages[2]) assert.equal(before.slots['2:payment'].writeState, 'approved');
      const repeat = await world.buy();
      world.advance(deadline - world.clock.now() + 1000);
      const expiry = await world.buy();
      const next = await world.buy(undefined, { newPurchase: true });
      const after = await world.saved(id), { keystoreEntries, messages, signatures, sends, confirms, broadcasts } = world.effects();
      t.diagnostic(JSON.stringify({ stage, included, answers: [repeat, expiry, next].map(label), held: after.held, keystoreEntries, messages, signatures, sends, confirms, broadcasts }));
      assert.deepEqual(after.debits, before.debits);
      noWrites(world);
      assert.deepEqual(readFileSync(mark), current);
      for (const result of [repeat, expiry, next]) {
        assert.equal(result.code, 'purchase_files_older');
        assert.match(result.message, /older than the last ones used here/i);
        assert.match(result.message, /put back the latest copy/i);
      }
    });
    copyFiles(copies.get('latest'), home);
    const latest = await open(t, home);
    const repeat = await latest.buy();
    assert.equal(repeat.code, null, repeat.message);
    assert.equal(repeat.value.purchaseId, id);
    if (included) assert.equal(repeat.value.status, 'settled_verified');
    noWrites(latest);
  });
}

function markPath(home) {
  const dir = join(home, 'state');
  const files = readdirSync(dir).filter(name => /^purchase-claim-.*\.json$/.test(name));
  assert.equal(files.length, 1);
  const path = join(dir, files[0]);
  assert.equal(statSync(path).mode & 0o777, 0o600);
  return path;
}

test('the wallet checks its own claim and journal before continuing', async t => {
  const home = newHome(t), world = await open(t, home), start = await world.startAnchored();
  assert.equal(start.startRes.code, null);
  const mark = markPath(home), bytes = readFileSync(mark), original = JSON.parse(bytes);
  assert.equal(original.wallet, world.address);
  assert.equal(original.walletJournalId, world.durableJournal.journalId);
  assert.equal(original.purchaseId, start.id);
  assert.equal(original.stage, 'anchor');
  const before = await world.saved(start.id), counts = world.effects();
  for (const [name, content] of [
    ['missing', null], ['damaged', '{'], ['another journal', JSON.stringify({ ...original, walletJournalId: 'other' })],
    ['another wallet', JSON.stringify({ ...original, wallet: 'other' })],
    ['another write', JSON.stringify({ ...original, originalRequestHash: '0'.repeat(64) })],
  ]) await t.test(name, async () => {
    if (content === null) rmSync(mark);
    else writeFileSync(mark, content, { mode: 0o600 });
    const answer = await world.buy(undefined, { newPurchase: true });
    assert.equal(answer.code, 'purchase_files_older');
    assert.deepEqual(world.effects(), counts);
    assert.deepEqual((await world.saved(start.id)).debits, before.debits);
    if (content === null) assert.throws(() => statSync(mark), { code: 'ENOENT' });
    else assert.equal(readFileSync(mark, 'utf8'), content);
    writeFileSync(mark, bytes, { mode: 0o600 });
  });
  const result = await world.pay(start);
  assert.equal(result.value?.status, 'settled_verified', result.message);
  assert.equal(JSON.parse(readFileSync(mark)).stage, 'payment');
  assert.equal(world.node.broadcasts, 2);
});

for (const kind of ['anchor-create', 'payment']) test(`a ${kind} claim requires durable storage before its key call`, async t => {
  const home = newHome(t), world = await open(t, home), state = join(home, 'state');
  let atClaim;
  world.on('guard.claimPreparedWrite', async (run, owner, input) => {
    const saved = await run();
    if (input.kind === kind) {
      atClaim = world.effects();
      renameSync(state, join(home, 'aside'));
    }
    return saved;
  });
  const start = await world.startAnchored();
  const refusal = kind === 'payment' ? await world.pay(start) : start.startRes;
  assert.ok(atClaim);
  const after = world.effects();
  for (const key of ['signatures', 'sends', 'confirms', 'broadcasts']) assert.equal(after[key], atClaim[key], key);
  assert.equal(after.broadcasts, kind === 'payment' ? 1 : 0);
  assert.equal(refusal.code, 'purchase_claim_mark_failed');
  assert.match(refusal.message, /this write was not signed or sent/i);
  renameSync(join(home, 'aside'), state);
  const saved = await world.saved(start.id);
  assert.deepEqual(saved.held, ['anchor', 'payment']);
});

test('a journal with a newer payment claim keeps the claim on reopening', async t => {
  const home = newHome(t), world = await open(t, home), start = await world.startAnchored();
  const mark = markPath(home), order = readFileSync(mark), copy = newHome(t);
  world.on('guard.claimPreparedWrite', async run => {
    const saved = await run();
    copyFiles(home, copy);
    world.stop('kill');
    return saved;
  });
  await world.pay(start);
  assert.equal(world.node.broadcasts, 1);
  await world.close();
  copyFiles(copy, home);
  writeFileSync(mark, order);
  const reopened = await open(t, home);
  assert.equal((await reopened.saved(start.id)).slots['2:payment'].writeState, 'issued');
  const repeat = await reopened.buy();
  assert.equal(repeat.code, null, repeat.message);
  assert.equal(repeat.value.purchaseId, start.id);
  assert.deepEqual(readFileSync(mark), order);
  assert.deepEqual((await reopened.saved(start.id)).held, ['anchor', 'payment']);
  noWrites(reopened);
});

test('a second purchase checks the first payment in the sealed archive', async t => {
  const home = newHome(t), first = await open(t, home, { confirmOrderRead: true });
  const paid = await first.buy();
  assert.equal(paid.value?.status, 'settled_verified', paid.message);
  const id = paid.value.purchaseId;
  await first.close();
  const next = await open(t, home, { confirmOrderRead: true });
  assert.equal((await next.saved(id)).approval1, null);
  const archived = await next.journal.withLock(owner => next.journal.archivedApproval(owner, id));
  const mark = markPath(home);
  assert.equal(JSON.parse(readFileSync(mark)).originalRequestHash, archived.useIntents['2:payment'].originalRequestHash);
  const archive = next.keystorePath + '.purchase-approvals.json';
  renameSync(archive, archive + '.aside');
  assert.equal((await next.buy('second-report', { newPurchase: true })).code, 'purchase_files_older');
  noWrites(next);
  renameSync(archive + '.aside', archive);
  const result = await next.buy('second-report', { newPurchase: true });
  assert.equal(result.value?.status, 'settled_verified', result.message);
  assert.notEqual(result.value.purchaseId, id);
  assert.equal(JSON.parse(readFileSync(mark)).purchaseId, result.value.purchaseId);
  assert.equal(next.node.broadcasts, 2);
});

test('the payment waits for a successful read of the saved mark', async t => {
  const home = newHome(t), world = await open(t, home), start = await world.startAnchored();
  const path = markPath(home);
  let atClaim, changed = false;
  world.on('guard.claimPreparedWrite', async run => {
    const saved = await run();
    atClaim = world.effects();
    return saved;
  });
  world.on('journal.read', run => {
    if (atClaim && !changed && JSON.parse(readFileSync(path)).stage === 'payment') {
      changed = true;
      chmodSync(path, 0o644);
    }
    return run();
  });
  const result = await world.pay(start);
  assert.equal(changed, true);
  assert.equal(result.code, 'purchase_claim_mark_failed');
  assert.equal(world.effects().signatures, atClaim.signatures);
  assert.equal(world.effects().sends, atClaim.sends);
  assert.deepEqual((await world.saved(start.id)).held, ['anchor', 'payment']);
  assert.equal((await world.buy()).code, 'purchase_files_older');
});

test('the host example of the guide keeps the saved mark outside the keystore folder', () => {
  const guide = readFileSync(new URL('../../../BUYER.md', import.meta.url), 'utf8');
  const setting = name => guide.match(new RegExp(`"${name}": "([^"]+)"`))[1];
  const state = setting('DEMOS_STATE_DIR'), keys = dirname(setting('DEMOS_KEYSTORE'));
  assert.ok(relative(keys, state).startsWith('..'), `${state} is inside ${keys}`);
});
