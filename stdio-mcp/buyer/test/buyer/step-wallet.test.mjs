// The wallet of one approved step: what is checked before the keystore is read, what a pass may do, and how the wallet closes.
// The opener, frame functions, guard, lane, journal and installed client are the real ones; the node is scripted.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { test } from 'node:test';
import { PAID_WRITE_FEE_CEILING_OS } from '@kynesyslabs/dacs-client';
import { createApprovalGuard } from '../../src/approval-guard.mjs';
import { createCloser, trackPageApprovals } from '../../src/composition-close.mjs';
import { createPurchaseJournal } from '../../src/journal.mjs';
import { consumeApprovedSelection, createPageApproval } from '../../src/page.mjs';
import { createReservationLane } from '../../src/reservation-lane.mjs';
import { createWalletFor } from '../../src/wallet-for.mjs';
import { createProductionOpenerWorld, entry, STEP_MS, stepWallet } from '../helpers/production-opener-world.mjs';
import { OTHER_PURCHASE, PURCHASE, START } from '../helpers/wallet-for-world.mjs';
import { blockAt } from './fixture-node.mjs';

const { createStepBoundaryRouter, createStepSessionOpener, PURCHASE_PASS_WINDOW_MS } = stepWallet;
const INVALID = 'purchase_composition_invalid', CLOSED = { code: 'purchase_composition_closed', message: 'purchase_composition_closed' }, UNBOUND = 'purchase_reservation_unbound';
const NOTHING_SENT = { confirms: 0, broadcasts: 0 };
/** The read of the chain's own identity, which every check of the authority begins with. */
const isAuthorityRead = ({ message }) => message === 'getBlockByNumber';
const over = limit => String(BigInt(limit) + 1n);
const refusal = code => Object.assign(new Error(code), { code });
/** Requires the refusal that names this input, and its cause when one is given. */
const names = (field, cause) => error => {
  assert.deepEqual([error.code, error.message, error.details], [INVALID, INVALID, { field }], error.stack);
  if (cause) assert.equal(error.cause, cause);
  return true;
};
/** A copy of `value` in which the member at this path is gone or replaced. */
function changed(value, [name, ...rest], next) {
  const copy = { ...value };
  if (rest.length) copy[name] = changed(value[name], rest, next); else if (next === undefined) delete copy[name]; else copy[name] = next;
  return copy;
}
/** Requires an answer within two seconds. What waits for a fence that is never given back has none. */
async function inTime(answer, message) {
  let timer;
  const late = new Promise((_, reject) => { timer = setTimeout(() => reject(new assert.AssertionError({ message })), 2_000); });
  try { return await Promise.race([answer, late]); } finally { clearTimeout(timer); }
}
const nextPass = async wallet => assert.equal(await inTime(wallet.runStep(async () => 'next'), 'the next pass gets its fence'), 'next');

test('the opener refuses a missing binding input, a missing fee ceiling source or a malformed step before the keystore entry is called', async t => {
  const world = await createProductionOpenerWorld(t), { inputs, step } = world, owner = {};
  const refuses = async (field, given, lockOwner, asked) => {
    const error = await createStepSessionOpener(given)(lockOwner, asked).then(() => undefined, caught => caught);
    assert.equal(entry.calls.length, 0, `${field}: the keystore entry is not called`);
    assert.ok(error && names(field)(error), field);
  };
  for (const path of ['owner', 'durableJournal', 'keystore.path', 'keystore.passphrase', 'keystore.address', 'chain.identityRecord', 'chain.listings', 'chain.purchases', 'chain.participantImplementations',
    'stopped', 'clock', 'closer.trackStep', 'closer.enterPass', 'closer.closing', 'closer.trackRenewal', 'router.withSession', 'router.signerFor', 'stepFeeCeilings', 'readOperation'])
    await refuses(path, changed(inputs, path.split('.')), owner, step());
  for (const [field, path, value] of [['owner', 'owner.acquireConnectionFence', 7], ['durableJournal', 'durableJournal.withWalletLock', null], ['keystore.path', 'keystore', undefined], ['keystore.path', 'keystore.path', 'wallet'],
    ['keystore.passphrase', 'keystore.passphrase', 'TEST'], ['keystore.address', 'keystore.address', '0x12'], ['chain.identityRecord', 'chain', undefined], ['chain.listings', 'chain.listings', {}],
    ['clock', 'clock', {}], ['closer.trackStep', 'closer', undefined], ['router.signerFor', 'router', undefined]]) await refuses(field, changed(inputs, path.split('.'), value), owner, step());

  const holed = Array(1), bad = {
    lockOwner: [undefined, null, 'owner'], purchaseId: ['', undefined, 7], operationId: ['', undefined, 7],
    stages: [undefined, 'anchor', ['refund'], holed, ['anchor', 'anchor']], approval: [0, 3, '1', 'r', undefined], deadlineAt: [undefined, NaN, 0, 1.5],
    approve: [undefined, true], startSending: [undefined, true], synchronousChecks: [undefined, [() => {}], [() => {}, () => {}, () => {}], [() => {}, undefined], Array(2)],
  };
  for (const [field, values] of Object.entries(bad)) for (const value of values)
    await (field === 'lockOwner' ? refuses(field, inputs, value, step()) : refuses(field, inputs, owner, step({ [field]: value })));
  for (const priceOs of [undefined, 0n, -1n, 1, '1']) await refuses('priceOs', inputs, owner, step({ stages: ['payment'], approval: 2, priceOs }));
  await refuses('priceOs', inputs, owner, step({ priceOs: 1 }));
  await refuses('purchaseId', inputs, owner, undefined);

  // The controls: each valid step enters once, with what it was given when it was called.
  const stages = ['anchor'], opening = world.open(owner, step({ stages }));
  stages.push('payment');
  await (await opening).close();
  assert.deepEqual(world.fees.calls.at(-1), { stages: ['anchor'], priceOs: world.priceOs, operation: undefined });
  for (const more of [{ stages: ['payment'], approval: 2 }, { stages: [], approval: 'R' }, { stages: [], approval: 'R', priceOs: undefined }]) await (await world.open(owner, step(more))).close();
  assert.equal(entry.calls.length, 4);
  const { owner: used, journal, clock, stopped, approve, keystorePath, passphrase, expectedAddress } = entry.calls[0], { path, address } = inputs.keystore;
  assert.ok(used === inputs.owner && journal === inputs.durableJournal && clock === inputs.clock && stopped === inputs.stopped && approve === world.guard.approve);
  assert.deepEqual([keystorePath, passphrase, expectedAddress], [path, inputs.keystore.passphrase(), address]);
});

test('the password is asked for once for each wallet that opens, after every other check, and what its source refuses passes unchanged', async t => {
  const world = await createProductionOpenerWorld(t), owner = {}, { inputs, step } = world, asked = [];
  const passphrase = () => { asked.push(entry.calls.length); return inputs.keystore.passphrase(); };
  const opener = more => createStepSessionOpener({ ...inputs, keystore: { ...inputs.keystore, passphrase }, ...more });
  await assert.rejects(opener()(owner, step({ purchaseId: '' })), names('purchaseId'));
  await assert.rejects(opener({ stepFeeCeilings: () => ({ sessionCeilingOs: '0', passCeilingOs: '1' }) })(owner, step()), names('sessionCeilingOs'));
  await assert.rejects(opener({ closer: { ...inputs.closer, closing: () => true } })(owner, step()), CLOSED);
  assert.deepEqual(asked, [], 'a refused step asks for no password');
  const open = opener();
  for (let count = 0; count < 2; count++) await (await open(owner, step())).close();
  assert.deepEqual(asked, [0, 1], 'each wallet of one opener asks again, right before its keystore is read');

  const failure = refusal('keystore_passphrase_unavailable');
  await assert.rejects(opener({ keystore: { ...inputs.keystore, passphrase() { throw failure; } } })(owner, step()), error => error === failure);
  assert.equal(entry.calls.length, 2, 'without a password the keystore is not read');
});

test('a payment step reads the saved purchase once and refuses a missing purchase or a limit outside the fee limit before the keystore is read', async t => {
  const world = await createProductionOpenerWorld(t), owner = {}, saved = world.readOperation(PURCHASE), paying = world.step({ stages: ['payment'], approval: 2 });
  /** Open one step with these two functions, which `calls` counts. Only a step that `opens` may reach the keystore. */
  const attempt = async (step, { opens = false, read = () => saved, limits = () => ({ sessionCeilingOs: '5', passCeilingOs: '4' }) } = {}) => {
    const calls = { read: 0, limits: [] }, opened = entry.calls.length;
    const open = createStepSessionOpener({ ...world.inputs, readOperation(id) { calls.read++; assert.equal(id, PURCHASE); return read(); }, stepFeeCeilings(asked) { calls.limits.push(asked); return limits(asked); } });
    let wallet, error;
    try { wallet = await open(owner, step); } catch (caught) { error = caught; }
    assert.equal(entry.calls.length - opened, Number(opens), 'the keystore entry is called for a valid step only');
    return { ...calls, wallet, error };
  };
  const failure = refusal('purchase_not_found'), reads = { null: () => null, undefined: () => undefined, 'a promise': async () => saved, 'a rejected promise': () => Promise.reject(failure),
    'another purchase': () => world.readOperation(OTHER_PURCHASE), throws: () => { throw failure; } };
  for (const [name, read] of Object.entries(reads)) {
    const { error, limits } = await attempt(paying, { read });
    assert.ok(names('readOperation', name === 'throws' && failure)(error), name);
    assert.equal(limits.length, 0, `${name}: no limit is asked for`);
  }
  for (const [stages, approval, count] of [[['payment'], 2, 1], [['anchor'], 1, 0], [[], 'R', 0]]) {
    const { read, limits, wallet } = await attempt(world.step({ stages, approval }), { opens: true });
    assert.deepEqual([read, limits.length, limits[0].operation], [count, 1, count ? saved : undefined]);
    assert.ok(!count || limits[0].operation === saved);
    await wallet.close();
  }

  for (const field of ['sessionCeilingOs', 'passCeilingOs']) for (const value of [undefined, '', '0', '01', '1.5', 4, 4n, over(PAID_WRITE_FEE_CEILING_OS)])
    assert.ok(names(field)((await attempt(paying, { limits: () => ({ sessionCeilingOs: '5', passCeilingOs: '5', [field]: value }) })).error), `${field} ${value}`);
  assert.ok(names('sessionCeilingOs')((await attempt(paying, { limits: async () => ({ sessionCeilingOs: '5', passCeilingOs: '5' }) })).error));
  assert.ok(names('sessionCeilingOs')((await attempt(paying, { limits: () => Promise.reject(failure) })).error));
  await new Promise(setImmediate);
  const coded = refusal('write-fee-cap'), plain = new Error('no code');
  assert.equal((await attempt(paying, { limits() { throw coded; } })).error, coded);
  assert.ok(names('stepFeeCeilings', plain)((await attempt(paying, { limits() { throw plain; } })).error));

  // The controls: the installed limit itself passes, and two different limits go to the session and to the pass.
  await (await attempt(paying, { opens: true, limits: () => ({ sessionCeilingOs: PAID_WRITE_FEE_CEILING_OS, passCeilingOs: PAID_WRITE_FEE_CEILING_OS }) })).wallet.close();
  const { wallet } = await attempt(paying, { opens: true });
  await wallet.runStep(async () => {});
  assert.deepEqual([entry.calls.at(-1).feeCeilingOs, entry.passes.at(-1).feeCeilingOs], ['5', '4']);
});

test('an installed fee limit that is not a plain amount refuses every step before the keystore is read', async () => {
  const hook = new URL('../helpers/fee-ceiling-hook.mjs', import.meta.url), program = `
    import {TP1_APPROVED_IDENTITY_RECORD as identityRecord} from '@kynesyslabs/dacs/wire';
    const {createStepSessionOpener} = await import(process.env.STEP_WALLET), f = () => false, all = names => Object.fromEntries(names.split(' ').map(name => [name, f]));
    const open = createStepSessionOpener({owner: all('acquireConnectionFence currentLocal getContext'), durableJournal: all('get put entries withWalletLock appendUnderLock withOwnedOrAcquiredLane putPaymentPair'),
      keystore: {path: '/there/is/no/keystore', passphrase: () => 'TEST', address: '0x' + '1'.repeat(64)}, chain: {identityRecord, listings: all('isRegistered'), purchases: all('findByJobId'), participantImplementations: all('entriesFor')},
      stopped: f, clock: all('now'), closer: all('trackStep enterPass closing trackRenewal'), router: all('signerFor withSession'), readOperation: f, stepFeeCeilings: () => ({sessionCeilingOs: '1', passCeilingOs: '1'})});
    const step = {purchaseId: 'p', operationId: 'p', stages: ['anchor'], deadlineAt: 1, approval: 1, approve: f, startSending: f, synchronousChecks: [f, f]};
    console.log(JSON.stringify(await open({}, step).catch(({code, details}) => [code, details?.field])));`;
  const run = async limit => {
    const child = spawn(process.execPath, ['--import', hook.href, '--input-type=module', '-e', program], { cwd: new URL('../../', import.meta.url), timeout: 60_000, stdio: ['ignore', 'pipe', 'inherit'],
      env: { PATH: process.env.PATH, NODE_ENV: 'test', STEP_WALLET: new URL('../../src/step-wallet.mjs', import.meta.url).href, ...(limit !== undefined && { DACS_TEST_FEE_CEILING_OS: limit }) } });
    return JSON.parse((await child.stdout.toArray()).join(''));
  };
  const [missing, zero, broken, control] = await Promise.all([undefined, '0', '18.5', '1'].map(run));
  for (const answer of [missing, zero, broken]) assert.deepEqual(answer, [INVALID, 'sessionCeilingOs']);
  assert.equal(control[0], 'keystore_unreadable', 'the control: a plain amount goes on to the keystore');
});

test("the step wallet is the keystore view with exactly five members, three of them the SDK's own functions", async t => {
  const world = await createProductionOpenerWorld(t);
  await world.runLocked(async owner => {
    const { wallet } = await world.openStep(owner), [{ wallet: view }] = entry.compositions;
    assert.deepEqual(Object.keys(wallet).sort(), ['authorizePaidWrite', 'close', 'preparePaidWrite', 'request', 'runStep']);
    assert.ok(Object.isFrozen(wallet));
    for (const name of ['request', 'preparePaidWrite', 'authorizePaidWrite']) assert.equal(wallet[name], view[name], name);
    const kept = Object.values(entry.compositions[0]).filter(value => typeof value === 'object');
    for (const value of Object.values(wallet)) assert.ok(!kept.includes(value));
  });
});

test('an opened wallet that lacks request is refused and its session is closed', async t => {
  const world = await createProductionOpenerWorld(t);
  entry.wallet = wallet => changed(wallet, ['request'], undefined);
  await world.runLocked(async owner => {
    await assert.rejects(world.openStep(owner), names('wallet'));
    assert.deepEqual([entry.calls.length, entry.closed.length], [1, 1], 'the opened session is closed');
    await world.inputs.closer.close();
    assert.equal(entry.closed.length, 1, 'the refused session is not left tracked');
  });
});

test('a spending request without a permit is refused as paid approval required with zero signatures and zero transport calls', async t => {
  const world = await createProductionOpenerWorld(t);
  await world.runLocked(async owner => {
    const paid = await world.payStep(owner), before = world.node.calls.length;
    const answer = await paid.wallet.runStep(() => paid.wallet.request(paid.originalRequest));
    assert.deepEqual([answer.success, answer.error.code], [false, 'paid_approval_required']);
    assert.deepEqual([world.node.calls.slice(before).filter(call => !isAuthorityRead(call)), world.counts()], [[], { opened: 1, signatures: 0, ...NOTHING_SENT }], 'the node is asked only which chain it is');
    assert.equal((await paid.send()).success, true, 'the control: the same request with its permit');
    assert.deepEqual(world.counts(), { opened: 1, signatures: 1, confirms: 1, broadcasts: 1 });
  });
});

test('a payment goes through prepare, authorize and a permit inside runStep with one signature, one confirm and one broadcast', async t => {
  const world = await createProductionOpenerWorld(t);
  await world.runLocked(async owner => {
    const paid = await world.payStep(owner), [{ stages, priceOs, operation }] = world.fees.calls;
    assert.deepEqual([stages, priceOs, operation, world.reads], [['payment'], world.priceOs, world.readOperation(PURCHASE), [PURCHASE]]);
    let claimed;
    const answer = await paid.wallet.runStep(async () => {
      const { revision } = await paid.claim(), { active } = await world.journal.read();
      claimed = [world.slot(owner), active, world.counts().signatures];
      assert.deepEqual(claimed, [{ write: 'issued', entry: 'issued', revision }, PURCHASE, 0], 'both marks are saved in one revision before the signature');
      paid.check();
      return paid.request();
    });
    assert.equal(answer.success, true, JSON.stringify(answer.error));
    assert.deepEqual(world.counts(), { opened: 1, signatures: 1, confirms: 1, broadcasts: 1 });
    assert.deepEqual([entry.calls[0].feeCeilingOs, entry.passes[0].feeCeilingOs], [world.LIMIT, world.LIMIT]);
    const again = await paid.wallet.runStep(() => paid.request());
    assert.deepEqual([again.error.code, world.counts().signatures], ['paid_approval_used', 1], 'a permit serves once');
  });
  for (const [options, sent, code] of [[{}, { claim: false }, 'approval_write_unclaimed'], [{ stepLimitOs: over(world.LIMIT) }, {}, 'paid_approval_mismatch']]) {
    const fresh = await createProductionOpenerWorld(t);
    await fresh.runLocked(async owner => {
      const answer = await (await fresh.payStep(owner, options)).send(sent);
      assert.equal(answer.success, false);
      assert.ok(fresh.reasons(answer).includes(code), `${code}: ${fresh.reasons(answer)}`);
      assert.deepEqual(fresh.counts(), { opened: 1, signatures: 0, ...NOTHING_SENT });
    });
  }
});

test('a request outside runStep is refused as effect pass required with zero signatures and zero transport calls', async t => {
  for (const isInside of [false, true]) {
    const world = await createProductionOpenerWorld(t);
    await world.runLocked(async owner => {
      const paid = await world.payStep(owner);
      if (isInside) assert.equal((await paid.send()).success, true, 'the control: the same request inside a pass');
      else {
        await paid.claim();
        paid.check();
        const answer = await paid.request();
        assert.ok(world.reasons(answer).includes('effect_pass_required'), String(world.reasons(answer)));
      }
      assert.deepEqual(world.counts(), { opened: 1, signatures: Number(isInside), confirms: Number(isInside), broadcasts: Number(isInside) });
    });
  }
});

test("the pass runs exactly the guard's final check and the reservation check after the guard's save, and no option removes one of them", async t => {
  // Each check alone stops a claimed payment after its signature, while the other one still passes.
  for (const [name, code, change] of [['guard', 'approval_expired', fresh => fresh.advance(5_001)], ['reservation', UNBOUND, fresh => fresh.unbind()]]) {
    const fresh = await createProductionOpenerWorld(t);
    // The approval ends 5 seconds into the step, well before the pass does.
    fresh.advance(55_000);
    await fresh.runLocked(async owner => {
      const paid = await fresh.payStep(owner);
      fresh.signatures.after = () => change(fresh);
      const answer = await paid.send();
      assert.deepEqual(fresh.counts(), { opened: 1, signatures: 1, ...NOTHING_SENT }, `${name}: nothing leaves`);
      assert.equal(answer.success, false);
      assert.ok(fresh.reasons(answer).includes(code), `${name}: ${fresh.reasons(answer)}`);
      assert.deepEqual([fresh.slot(owner).write, fresh.slot(owner).entry], ['issued', 'issued']);
    });
  }
  const world = await createProductionOpenerWorld(t);
  await world.runLocked(async owner => {
    await world.pay(owner);
    assert.deepEqual(world.trace, ['save:sign', 'guard:sign', 'save:confirmTx', 'guard:confirmTx', 'reservation', 'save:broadcastTx', 'guard:broadcastTx', 'reservation']);
    const pair = [() => {}, () => {}], wallet = await world.open(owner, world.step({ synchronousChecks: pair }));
    const [first, second] = pair.splice(0);
    await wallet.runStep(async () => {}, { feeCeilingOs: '1', synchronousChecks: [] });
    const { synchronousChecks } = entry.passes.at(-1);
    assert.ok(synchronousChecks.length === 2 && synchronousChecks[0] === first && synchronousChecks[1] === second, 'the pass has the two checks the step was opened with');
  });
});

test('a pass whose save before the first request does not go through sends nothing', async t => {
  const world = await createProductionOpenerWorld(t), failure = Object.assign(new Error('the journal refused'), { code: 'purchase_journal_conflict' });
  await world.runLocked(async owner => {
    const paid = await world.payStep(owner);
    // The wallet of this step waits for this save instead of the guard's own.
    const wallet = await world.open(owner, world.step({ stages: ['payment'], approval: 2, startSending: async ({ phase }) => { if (phase === 'confirmTx') throw failure; } }));
    const { content, prepared } = await wallet.preparePaidWrite(paid.originalRequest, { feeCeilingOs: world.fees.limitOs }), permit = await wallet.authorizePaidWrite(prepared, content);
    const answer = await wallet.runStep(async () => { await paid.claim(); return wallet.request(paid.originalRequest, { paidApproval: permit }); });
    assert.equal(answer.success, false);
    assert.deepEqual([world.counts().signatures, world.counts().confirms, world.counts().broadcasts], [1, 0, 0]);
    assert.ok(world.reasons(answer).includes(failure.code), String(world.reasons(answer)));
    await wallet.close();
  });
});

test("a keystore written in the plugin's own format opens through the real SDK entry inside a registered step with an open approval", async t => {
  const world = await createProductionOpenerWorld(t), { keystore } = world.inputs;
  assert.deepEqual(Object.keys(JSON.parse(readFileSync(keystore.path, 'utf8'))).filter(name => ['version', 'kdf', 'cipher', 'ciphertext'].includes(name)).sort(), ['cipher', 'ciphertext', 'kdf', 'version']);
  await world.runLocked(async owner => {
    const { wallet, stillCovers } = await world.openStep(owner);
    assert.equal(entry.compositions[0].wallet.getPublicAccount().address, keystore.address);
    await wallet.close();
    for (const [change, code] of [[{ passphrase: () => 'another passphrase' }, 'keystore_unlock_failed'], [{ address: '0x' + '1'.repeat(64) }, 'keystore_address_mismatch']]) {
      const openStepSession = createStepSessionOpener({ ...world.inputs, keystore: { ...keystore, ...change } }), opened = entry.calls.length;
      await assert.rejects(createWalletFor({ lane: world.lane, guard: world.guard, openStepSession })(owner, world.step({ stillCovers })), { code });
      assert.equal(entry.calls.length, opened + 1, 'a refused keystore is not tried again');
    }
  });
  const source = new URL('../../src/', import.meta.url);
  for (const name of readdirSync(source)) assert.doesNotMatch(readFileSync(new URL(name, source), 'utf8'), /createDecipheriv|decryptMnemonic|scryptSync|dist\/keystore/, name);
});

test('walletFor refuses an unregistered step and a step without an open approval before the keystore is read', async t => {
  const world = await createProductionOpenerWorld(t);
  await world.runLocked(async owner => {
    await world.openApproval1(owner, world.binding1(PURCHASE));
    const { registration, stillCovers } = world.register(owner, { stages: ['anchor'] }), ask = () => world.walletFor(owner, world.step({ stillCovers }));
    await (await ask()).close();
    assert.equal(entry.calls.length, 1, 'the control: a registered step with its open approval');
    registration.release();
    await assert.rejects(ask(), { code: 'purchase_reservation_invalid' });
    const again = world.register(owner, { stages: ['anchor'] });
    await world.guard.closeBinding(owner, { purchaseId: PURCHASE, approval: 1 });
    await assert.rejects(world.walletFor(owner, world.step({ stillCovers: again.stillCovers })), { code: 'approval_binding_closed' });
    assert.equal(entry.calls.length, 1);
  });
});

test('a registered but unbound payment stage opens the wallet and the in-pass send is refused as unbound with zero bytes sent', async t => {
  const world = await createProductionOpenerWorld(t);
  await world.runLocked(async owner => {
    const paid = await world.payStep(owner, { bind: false, last: 'open' });
    await assert.rejects(paid.record(), { code: UNBOUND });
    assert.deepEqual([world.slot(owner).write, paid.permit, world.counts()], [undefined, undefined, { opened: 1, signatures: 0, ...NOTHING_SENT }]);
    await world.bindPayment(owner);
    await paid.record();
    assert.equal((await paid.send()).success, true, 'the same step pays once its stage is bound');
    assert.deepEqual(world.counts(), { opened: 1, signatures: 1, confirms: 1, broadcasts: 1 });
  });
  const fresh = await createProductionOpenerWorld(t);
  await fresh.runLocked(async owner => {
    const paid = await fresh.payStep(owner), reserved = () => JSON.stringify(fresh.journal.liveView().reservations), before = reserved();
    const answer = await paid.wallet.runStep(async () => { await paid.claim(); fresh.unbind(); paid.check(); return paid.request(); });
    assert.deepEqual([fresh.counts().confirms, fresh.counts().broadcasts], [0, 0]);
    assert.ok(fresh.reasons(answer).includes(UNBOUND), String(fresh.reasons(answer)));
    assert.deepEqual([fresh.slot(owner).write, fresh.slot(owner).entry, reserved()], ['issued', 'issued', before]);
  });
});

test('after a restart with a re-approval open, walletFor with approval R opens the step wallet and approval 1 refuses before the keystore is read', async t => {
  const world = await createProductionOpenerWorld(t);
  await world.runLocked(async owner => {
    await world.openReapproval(owner, (await world.renewal(PURCHASE)).input);
    await world.guard.closeBinding(owner, { purchaseId: PURCHASE, approval: 1 });
  });
  world.guard.close();
  const journal = createPurchaseJournal({ keystorePath: world.inputs.keystore.path }), unused = () => assert.fail('a renewal step signs nothing here');
  await journal.open();
  const lane = createReservationLane({ ledger: world.ledger, journal, clock: () => new Date(world.clock.now()) });
  const guard = createApprovalGuard({ journal, lane, guards: world.guards, admission: { bind: unused, fences: { beforeSignature: unused } }, clock: world.clock, monotonic: () => world.clock.now(),
    binding: world.binding, currentLocal: world.currentLocal, isSimulated: () => false, readOperation: world.readOperation, consumeApprovedSelection: unused, assertPayeeAllowed() {} });
  const walletFor = createWalletFor({ lane, guard, openStepSession: world.open });
  await journal.withLock(async owner => {
    guard.beginStep(owner, { purchaseId: PURCHASE, operationId: PURCHASE, deadlineAt: world.clock.now() + STEP_MS, approval: 'R' });
    const { stillCovers } = lane.registerStep(owner, { operationId: PURCHASE, purchaseId: PURCHASE, stages: ['anchor'] });
    await assert.rejects(walletFor(owner, world.step({ stillCovers })), { code: 'approval_binding_closed' });
    assert.equal(entry.calls.length, 0);
    const wallet = await walletFor(owner, world.step({ stages: [], approval: 'R', approve: guard.approve }));
    assert.deepEqual([entry.calls.length, world.counts().signatures], [1, 0]);
    await wallet.close();
  });
  guard.close();
});

test('runStep holds the connection fence for exactly its pass, opens it with a ten second deadline on the composition clock and frees it on every path', async t => {
  assert.equal(PURCHASE_PASS_WINDOW_MS, 10_000);
  const router = createStepBoundaryRouter(), sessions = [], fences = { taken: 0 };
  const world = await createProductionOpenerWorld(t, { inputs: { router: { ...router, withSession(...given) { sessions.push(given); return router.withSession(...given); } } } });
  const { inputs: { owner: transport }, clock } = world, signer = { claim: 'did:demos:agent:' + '7'.repeat(64), signed: 0, async sign() { this.signed++; return new Uint8Array(64).fill(7); } };
  const wire = { operationId: 'fixture-wire', lane: 'fixture-wire', kind: 'wire', paidWrite: false, pinVersion: world.binding.profile.pinVersion };
  const sign = given => router.signerFor(wire, given, { transient: true }).sign(new Uint8Array([1]));
  await world.runLocked(async owner => {
    const { wallet } = await world.openStep(owner), [composition] = entry.compositions;
    // The deadline is counted from the moment the fence is granted, not from the call.
    const held = await transport.acquireConnectionFence(), waiting = wallet.runStep(async () => { fences.taken++; return sign(signer); });
    world.advance(3_000);
    assert.equal(fences.taken, 0, 'a pass waits for the fence');
    held.release();
    assert.deepEqual([...await waiting], Array(64).fill(7));
    assert.deepEqual([entry.passes[0].deadline, Math.abs(clock.now() - Date.now()) > 86_400_000], [START + 3_000 + PURCHASE_PASS_WINDOW_MS, true]);
    assert.equal(sessions[0][0], composition.effectBoundary);
    assert.deepEqual([sessions.length, signer.signed], [1, 1]);

    // Outside a pass, and in work that outlives its pass, the signer is never asked.
    assert.throws(() => sign(signer), names('signerFor'));
    let later;
    await wallet.runStep(async () => { later = new Promise(resolve => setTimeout(resolve, 5)).then(() => sign(signer)); });
    await assert.rejects(later, names('signerFor'));
    assert.equal(signer.signed, 1);
    await nextPass(wallet);

    await wallet.runStep(async () => { world.advance(PURCHASE_PASS_WINDOW_MS + 1); });
    await nextPass(wallet);
    const failure = new Error('the work failed');
    for (const work of [async () => { throw failure; }, () => { throw failure; }]) {
      await assert.rejects(wallet.runStep(work), error => error === failure);
      await nextPass(wallet);
    }
    world.stop(true);
    await assert.rejects(wallet.runStep(async () => entry.passes.at(-1).finalStop()), { code: 'writes_stopped' });
    world.stop(false);
    await nextPass(wallet);
    await assert.rejects(wallet.runStep(() => wallet.runStep(() => assert.fail('a pass inside a pass runs nothing'))), { code: 'effect_pass_invalid' });
    await nextPass(wallet);
    await assert.rejects(wallet.runStep('work'), names('work'));

    for (const [answer, code] of [[() => { throw failure; }, 'stop_check_failed'], [() => undefined, 'stop_check_invalid'], [async () => { throw failure; }, 'stop_check_invalid']]) {
      const stop = { answer: () => false }, own = await createStepSessionOpener({ ...world.inputs, stopped: () => stop.answer() })(owner, world.step());
      stop.answer = answer;
      await assert.rejects(own.runStep(async () => entry.passes.at(-1).finalStop()), { code });
    }
    transport.close();
    await assert.rejects(wallet.runStep(() => assert.fail('a closed connection runs nothing')), error => { assert.equal(error.cause.code, 'transport_closed'); return error.code === CLOSED.code; });
  });
});

test("a pass of the step wallet runs at the step's limit or a lower one and refuses any other limit before the connection fence", async t => {
  const world = await createProductionOpenerWorld(t, { inputs: { stepFeeCeilings: () => ({ sessionCeilingOs: '900', passCeilingOs: '500' }) } });
  await world.runLocked(async owner => {
    const { wallet } = await world.openStep(owner), held = await world.inputs.owner.acquireConnectionFence();
    // The fence is taken, so a pass that waited for it would give no answer.
    for (const feeCeilingOs of ['', '0', '01', '1.5', null, 400, 400n, '501'])
      await assert.rejects(inTime(wallet.runStep(() => assert.fail('a refused limit runs nothing'), { feeCeilingOs }), `${feeCeilingOs} is refused before the fence`), names('feeCeilingOs'), String(feeCeilingOs));
    assert.equal(entry.passes.length, 0);
    held.release();
    for (const limit of [undefined, '499', undefined, '500']) await wallet.runStep(async () => {}, { feeCeilingOs: limit });
    await wallet.runStep(async () => {});
    assert.deepEqual(entry.passes.map(({ feeCeilingOs }) => feeCeilingOs), ['500', '499', '500', '500', '500']);
  });
});

test('the keystore session is the only buyer session and only the step wallet names the keystore entry', () => {
  const source = new URL('../../src/', import.meta.url), text = Object.fromEntries(readdirSync(source).map(name => [name, readFileSync(new URL(name, source), 'utf8')]));
  const naming = pattern => Object.keys(text).filter(name => pattern.test(text[name]));
  assert.deepEqual(naming(/openKeystoreWalletSession/), ['step-wallet.mjs']);
  assert.deepEqual(naming(/composeNodeWalletSession|createNodeWalletSession|createNodeSellerComposition|sessionSignerFor|createSellerSessionKeys/), []);
  assert.match(text['step-wallet.mjs'], /import \{openKeystoreWalletSession\} from '@kynesyslabs\/dacs-client\/node-wallet';/);
  assert.doesNotMatch(text['step-wallet.mjs'], /\b18_?000_?000_?000\b|Date\.now|console\./);
  for (const name of ['createStepSessionOpener', 'createStepBoundaryRouter']) assert.equal(typeof stepWallet[name], 'function', name);
});

test('every walletFor opens its own session and closing the wallet ends that session', async t => {
  const world = await createProductionOpenerWorld(t);
  await world.runLocked(async owner => {
    const paid = await world.payStep(owner), other = await world.walletFor(owner, world.step({ stages: ['payment'], approval: 2, stillCovers: paid.stillCovers }));
    assert.deepEqual([entry.calls.length, new Set(entry.compositions).size], [2, 2]);
    const answer = await paid.wallet.runStep(async () => { await paid.claim(); paid.check(); await paid.wallet.close(); return paid.request(); });
    assert.equal(answer.success, false);
    assert.deepEqual(world.counts(), { opened: 2, signatures: 0, ...NOTHING_SENT }, 'a closed wallet signs nothing, also with a claimed write and its permit');
    assert.equal(entry.closed.length, 1);
    await assert.rejects(paid.wallet.runStep(() => assert.fail('a closed wallet runs nothing')), CLOSED);
    await nextPass(other);
  });
});

test('a close that starts while a step wallet is opening closes that wallet and publishes nothing', async t => {
  const failure = new Error('the session did not close');
  for (const fails of [false, true]) {
    const world = await createProductionOpenerWorld(t), entered = Promise.withResolvers(), held = Promise.withResolvers();
    entry.opened = () => { entered.resolve(); return held.promise; };
    if (fails) entry.closing = () => { throw failure; };
    await world.runLocked(async owner => {
      const opening = world.openStep(owner), refused = assert.rejects(opening, error => { assert.equal(error.cause, fails ? failure : undefined); return error.code === CLOSED.code; });
      await entered.promise;
      await world.inputs.closer.close();
      held.resolve();
      await refused;
      assert.equal(entry.closed.length, fails ? 0 : 1, 'the late session is closed');
      await assert.rejects(world.open(owner, world.step()), CLOSED);
      assert.equal(entry.calls.length, 1, 'no keystore is read once the close has begun');
    });
  }
});

test('the authority check runs fresh before each signature and a changed chain authority refuses before any send', async t => {
  const PHASES = ['sign', 'confirmTx', 'broadcastTx'], sent = phase => ({ opened: 1, signatures: Number(phase > 0), confirms: Number(phase > 1), broadcasts: Number(phase > 2) });
  const world = await createProductionOpenerWorld(t), asked = [];
  await world.runLocked(async owner => {
    const paid = await world.payStep(owner);
    entry.asking = phase => { asked.push(phase); };
    assert.equal((await paid.send()).success, true, 'the control: nothing changes');
    assert.deepEqual([asked, world.counts()], [PHASES, sent(3)]);
  });
  const otherChain = fresh => { fresh.node.intercept = call => isAuthorityRead(call) ? blockAt(call.data.blockNumber, 'f'.repeat(64)) : undefined; };
  const cases = [...PHASES.map(phase => ['another chain', 'identity_mismatch', phase, otherChain]), ['a closed connection', 'transport_closed', 'confirmTx', fresh => fresh.owner.close()],
    ['no time left', 'tp1_authority_timeout', 'confirmTx', fresh => fresh.advance(PURCHASE_PASS_WINDOW_MS + 1)]];
  for (const [name, code, at, change] of cases) {
    const fresh = await createProductionOpenerWorld(t), reached = PHASES.indexOf(at);
    await fresh.runLocked(async owner => {
      const paid = await fresh.payStep(owner);
      entry.asking = phase => { if (phase === at) change(fresh); };
      const answer = await paid.send();
      assert.deepEqual(fresh.counts(), sent(reached), `${name} at ${at}: nothing more leaves`);
      assert.deepEqual([answer.success, fresh.trace.filter(check => check.startsWith('guard:'))], [false, PHASES.slice(0, reached).map(phase => `guard:${phase}`)], 'refused before the step is asked');
      assert.equal(fresh.reasons(answer).at(-1), code);
      assert.deepEqual([fresh.slot(owner).write, fresh.slot(owner).entry], ['issued', 'issued'], name);
      fresh.node.intercept = null;
      if (name !== 'a closed connection') await nextPass(paid.wallet);
    });
  }
});

test('a session stays registered until it has closed, also when its close fails', async t => {
  const failure = new Error('the session did not close');
  for (const fails of [false, true]) {
    const real = createCloser({ exit: () => assert.fail('unexpected exit') }), order = [], closer = { ...real, trackStep(handle) { const release = real.trackStep(handle); return () => { order.push('let go'); release(); }; } };
    const world = await createProductionOpenerWorld(t, { inputs: { closer } });
    entry.closing = async () => { await null; order.push('closing'); if (fails) throw failure; };
    await world.runLocked(async owner => {
      const { wallet } = await world.openStep(owner), closing = wallet.close();
      assert.equal(wallet.close(), closing);
      if (fails) await assert.rejects(closing, error => error === failure); else await closing;
      assert.deepEqual(order, ['closing', 'let go']);
      await assert.rejects(wallet.runStep(() => assert.fail('a closing wallet runs nothing')), CLOSED);
    });
    entry.closing = null;
    if (fails) await entry.compositions[0].close();
  }
});

test('a running pass holds the close of the purchase until it ends, and no new pass starts while it closes', async t => {
  const timers = [], delay = (ms, signal) => new Promise(resolve => { timers.push(ms); signal.addEventListener('abort', resolve); });
  const world = await createProductionOpenerWorld(t, { inputs: { closer: createCloser({ delay, exit: () => assert.fail('unexpected exit') }) } }), { closer } = world.inputs;
  await world.runLocked(async owner => {
    const { wallet } = await world.openStep(owner), going = Promise.withResolvers(), started = Promise.withResolvers();
    const running = wallet.runStep(async () => { started.resolve(); await going.promise; return entry.closed.length; });
    await started.promise;
    const closing = closer.close();
    await assert.rejects(inTime(wallet.runStep(() => assert.fail('no pass starts now')), 'a new pass is refused at once'), CLOSED);
    await new Promise(setImmediate);
    assert.deepEqual([timers.length, entry.closed.length], [1, 0], 'the session waits for the pass');
    going.resolve();
    assert.equal(await running, 0);
    await closing;
    assert.equal(entry.closed.length, 1);
  });
  for (const closeBy of ['wallet', 'closer']) {
    const fresh = await createProductionOpenerWorld(t);
    await fresh.runLocked(async owner => {
      const { wallet } = await fresh.openStep(owner), held = await fresh.owner.acquireConnectionFence();
      const waiting = wallet.runStep(() => assert.fail(`a pass waiting on the fence runs nothing after ${closeBy} closes`));
      const holdClose = closeBy === 'wallet' ? Promise.withResolvers() : null;
      if (holdClose) entry.closing = () => holdClose.promise;
      const closing = closeBy === 'wallet' ? wallet.close() : fresh.inputs.closer.close();
      held.release();
      await assert.rejects(inTime(waiting, `${closeBy} close stops a waiting pass`), CLOSED);
      holdClose?.resolve();
      await closing;
      entry.closing = null;
      assert.equal(entry.passes.length, 0);
    });
  }
});

/** A world with one renewal that the buyer approved on the real page. `cancels` counts how often that page's own link was cancelled. */
async function renewedWorld(t, inputs) {
  const world = await createProductionOpenerWorld(t, { inputs }), raw = createPageApproval({ now: world.clock.now }), cancels = { [PURCHASE]: 0, [OTHER_PURCHASE]: 0 };
  t.after(() => raw.close());
  const page = trackPageApprovals({ prepare: input => raw.prepare(input), async prepareReapproval(input) {
    const handle = await raw.prepareReapproval(input);
    return { ...handle, cancel() { cancels[input.operationId]++; handle.cancel(); } };
  } }, world.inputs.closer);
  async function approve(id) {
    const { input } = await world.renewal(id), link = await page.prepareReapproval({ ...input, stopped: () => false });
    link.activate();
    assert.equal((await fetch(`${link.url}/approve`, { method: 'POST' })).status, 200);
    assert.equal(await link.decision, 'approved');
    return { link, input };
  }
  /** Open the step of the renewal, after its selection is used and saved. */
  async function open(owner, { link, input }, more) {
    const { payload, message, purchaseId, operationId, expiresAt } = input;
    consumeApprovedSelection(link.takeSelection(), { payload, message, purchaseId, operationId, expiresAt, sessionPublicKey: payload.sessionPublicKey });
    await world.openReapproval(owner, input);
    return world.walletFor(owner, world.step({ stages: [], approval: 'R', ...more }));
  }
  return { ...world, cancels, approve, openRenewal: open };
}

test('an approved renewal is let go when the wallet that used it closes, and a renewal of another purchase is kept', async t => {
  const world = await renewedWorld(t), renewed = await world.approve(PURCHASE);
  await world.approve(OTHER_PURCHASE);
  await world.runLocked(async owner => {
    const wallet = await world.openRenewal(owner, renewed);
    await wallet.runStep(async () => {});
    assert.deepEqual(world.cancels, { [PURCHASE]: 0, [OTHER_PURCHASE]: 0 });
    await wallet.close();
    assert.deepEqual(world.cancels, { [PURCHASE]: 1, [OTHER_PURCHASE]: 0 }, 'let go with the wallet');
  });
  await world.inputs.closer.close();
  assert.deepEqual(world.cancels, { [PURCHASE]: 1, [OTHER_PURCHASE]: 1 }, 'the close revokes only what is still held');
});

test('an approved renewal is let go when its step is refused before the keystore is read', async t => {
  const world = await renewedWorld(t);
  await world.approve(PURCHASE);
  await assert.rejects(world.open({}, world.step({ deadlineAt: NaN })), names('deadlineAt'));
  assert.equal(world.cancels[PURCHASE], 0, 'the control: a step under another approval leaves it alone');
  await assert.rejects(world.open({}, world.step({ stages: [], approval: 'R', deadlineAt: NaN })), names('deadlineAt'));
  assert.deepEqual([world.cancels[PURCHASE], entry.calls.length], [1, 0]);
});

test('an approved renewal is let go when the keystore does not open and when the work of its step throws', async t => {
  const failure = new Error('the keystore did not open'), world = await renewedWorld(t), renewed = await world.approve(PURCHASE);
  await world.runLocked(async owner => {
    entry.opened = () => { throw failure; };
    await assert.rejects(world.openRenewal(owner, renewed), error => error === failure);
    assert.deepEqual([world.cancels[PURCHASE], entry.calls.length], [1, 1]);
    await entry.compositions[0].close();
  });
  const thrown = await renewedWorld(t), second = await thrown.approve(PURCHASE);
  await thrown.runLocked(async owner => {
    const wallet = await thrown.openRenewal(owner, second);
    await assert.rejects(wallet.runStep(async () => { throw failure; }), error => error === failure);
    await wallet.close();
    assert.equal(thrown.cancels[PURCHASE], 1);
  });
  const closeFailed = await renewedWorld(t), third = await closeFailed.approve(PURCHASE);
  await closeFailed.runLocked(async owner => {
    const wallet = await closeFailed.openRenewal(owner, third);
    entry.closing = async () => { throw failure; };
    await assert.rejects(wallet.close(), error => error === failure);
    assert.equal(closeFailed.cancels[PURCHASE], 1, 'let go even when the session close fails');
    entry.closing = null;
    await entry.compositions[0].close();
  });
});

test('an approved renewal is let go once when the purchase closes while its step is opening or open', async t => {
  for (const isOpen of [false, true]) {
    const world = await renewedWorld(t), renewed = await world.approve(PURCHASE), { closer } = world.inputs;
    await world.runLocked(async owner => {
      if (!isOpen) entry.opened = () => closer.close();
      const opening = world.openRenewal(owner, renewed);
      if (isOpen) { const wallet = await opening; await closer.close(); await wallet.close(); } else await assert.rejects(opening, CLOSED);
      assert.deepEqual([world.cancels[PURCHASE], entry.closed.length > 0], [1, true]);
    });
  }
});
