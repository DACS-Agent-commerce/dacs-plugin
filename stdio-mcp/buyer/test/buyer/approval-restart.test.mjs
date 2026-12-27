// A payment that the buyer approved before the server was started again. Every phase below runs in a process of its own, over the files that
// the process before it left, with the real transport owner, journal, lane, guard and installed wallet. So every phase has a new connection.
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {once} from 'node:events';
import * as fs from 'node:fs';
import {join} from 'node:path';
import {after, before, test} from 'node:test';
import {setTimeout as wait} from 'node:timers/promises';
import {createTestnetReader} from '../../src/admission.mjs';
import {paymentWriteCard, renewedApprovalCard} from '../../src/page.mjs';
import {CREATE_COST, createWorld, DEM, makePurchase, MINUTE, NOW, refuses, startFixture, stopsAt} from './signer-world.mjs';

const SPENT = 'approval_write_spent', CHANGED = 'approval_binding_changed', LOCKED = 'journal_locked';
const OTHER = '0x' + '7'.repeat(64);
/** The approval ends before the day does, so that a test about its end meets nothing else first. */
const purchase = makePurchase({id: 'pur_ABCDEFGHIJKLMNOP', expiresAt: NOW + 4 * MINUTE});
const PAYMENT = {purchaseId: purchase.id, approval: 2, kind: 'payment'}, SLOT = '2:payment';
/** The name of the slot of the nth renewed payment approval. */
const renewedSlot = n => SLOT + '#' + n;

const ownConnection = w => w.owner.currentLocal().connectionId;
const savedSlots = w => JSON.parse(fs.readFileSync(w.journalFile, 'utf8')).useIntents[purchase.id];
/** The state of each saved form of the payment: the open one and its archived previews. */
const paymentStates = slots => Object.fromEntries(Object.entries(slots).filter(([name]) => name.startsWith(SLOT)).map(([name, slot]) => [name, slot.writeState]));
/** Open the payment step of the saved purchase and run `work` there with the unsigned request. */
const pay = (w, work) => w.journal.withLock(owner => w.step(owner, purchase, 2, async () => work(owner, await w.paidInput(owner, purchase, 'payment'))));

/** Change a copy of a previewed payment. `change` gets the copy, its details, its summary and its transaction. */
function altered(shown, change) {
  const copy = structuredClone(shown);
  change({copy, details: copy.content.content, summary: copy.material.transactionSummary, transaction: copy.originalRequest.params[0].content});
  return copy;
}
/** Set members of the network declaration wherever the payment names it. */
const declared = members => ({details, summary}) => { for (const place of [details, summary]) Object.assign(place.networkBinding, members); };
/** Raise one part of the shown debit by one DEM, with its total and its text. */
const dearer = part => ({copy: {content}, details: {debit}}) => {
  const {totalDem} = debit, total = String(Number(totalDem) + 1);
  Object.assign(debit, {[part]: String(Number(debit[part]) + 1), totalDem: total, totalOs: String(BigInt(total) * DEM)});
  content.purpose = content.purpose.replace(`Total debit ${totalDem} DEM`, `Total debit ${total} DEM`);
};
/** One change of every field that the buyer approved with the payment. */
const APPROVED_FIELDS = {
  payee: ({details, summary, transaction}) => { details.to = summary.to = transaction.to = transaction.data[1].args[0] = OTHER; },
  amount: ({details, summary, transaction}) => { details.amountOs = summary.amountOs = transaction.amount = transaction.data[1].args[1] = '2'; },
  wallet: ({copy, details, summary, transaction}) => { copy.content.address = details.from = summary.from = transaction.from = OTHER; },
  gas: dearer('sdkGasDem'), 'RPC fee': dearer('rpcFeeDem'), 'additional fee': dearer('additionalFeeDem'),
  'fee limit': ({copy, details}) => { details.feeCeilingOs = copy.material.feeCeilingOs = String(14n * DEM); },
  network: place => { declared({network: 'other'})(place); place.details.network = place.summary.network = 'other'; },
  'chain identity': declared({chainIdentity: 'a'.repeat(64)}), 'pin version': declared({pinVersion: 'other'}),
  endpoint: declared({endpoint: 'https://other.example.invalid/'}), 'transport authority': declared({transportAuthority: 'other'}),
  nonce: ({details, transaction}) => { details.nonce = details.observedNonce = transaction.nonce = 2; },
  'time of the transaction': ({transaction}) => { transaction.timestamp++; },
};
const cardOf = ({content}) => paymentWriteCard({purchaseId: purchase.id, operationId: purchase.id, content, feeCeilingOs: content.content.feeCeilingOs, chargedOs: String(CREATE_COST)});

/** Read the kept payment back, get a fresh preview of it at this block height and save that one instead. */
async function refreshed(w, owner, input, height) {
  const kept = await w.guard.retained(input);
  w.node({height});
  const view = await w.preview({...input, originalRequest: kept.originalRequest}), shown = w.decide(view);
  await w.refresh(owner, shown);
  return {kept, view, shown};
}
async function claimed(w, owner, {view, shown}) {
  const permit = await w.permit(view);
  await w.claim(owner, shown);
  return {shown, permit};
}
// This process has no start time and this fixture has no wallet rows to prove a withdrawal.
async function heldClaim(w, owner, sent) {
  await stopsAt(w, sent, 'sign', 'unavailable', () => {});
  await refuses(w, 'approval_write_unproven', () => w.guard.withdrawPreparedWrite(owner, {
    ...PAYMENT, operationId: purchase.id, refusal: 'unavailable',
  }));
  assert.equal((await w.guard.retained(PAYMENT)).writeState, 'issued');
}
/** Require the guard to refuse an issued payment again, also with a preview of this process. The wallet prepares none, so it is made here. */
async function refusesAgain(w) {
  const {content, writeState} = await w.guard.retained(PAYMENT);
  assert.equal(writeState, 'issued');
  await pay(w, async (owner, input) => {
    const fresh = altered({...input, content}, declared({connectionId: ownConnection(w)}));
    for (const call of [w.refresh, w.claim, w.record]) await refuses(w, SPENT, () => call(owner, fresh));
  });
}
async function fileAppears(path, signal) {
  while (!fs.existsSync(path)) await wait(20, undefined, {signal});
}

/** What one process does. The answer goes back to the parent as JSON. `stop(answer)` ends the process right there, with its lock still held. */
const PHASES = {
  async proofClock(w) {
    await w.journal.withLock(owner => w.preparePaid(owner, purchase, 'payment'));
    await pay(w, async owner => {
      const input = await w.input(purchase, 'approval-proof');
      w.onFence = () => { w.uptime = 9500; };
      await refuses(w, 'approval_expired', () => w.sign(owner, input), {journal: false});
    });
  },
  async approve(w) {
    await w.journal.withLock(owner => w.preparePaid(owner, purchase, 'payment'));
    return pay(w, async (owner, input) => {
      await w.sign(owner, await w.input(purchase, 'approval-proof'));
      return (await w.runPaid(owner, input, 'record')).shown;
    });
  },
  /** Go on with the kept payment. `stopAfter` names the save after which this process ends. */
  async pay(w, {height = 2, stopAfter, stop}) {
    return pay(w, async (owner, input) => {
      const kept = await w.guard.retained(input), {connectionId} = kept.content.content.networkBinding;
      const old = altered({...input, content: kept.content}, declared({connectionId}));
      assert.equal(kept.writeState, 'approved');
      assert.notEqual(connectionId, ownConnection(w));
      // The kept preview belongs to a connection that is gone, so no way leads from it to a claim.
      for (const call of [w.claim, w.refresh]) await refuses(w, SPENT, () => call(owner, old));
      const run = await refreshed(w, owner, input, height);
      assert.match(renewedApprovalCard(cardOf(run.kept), cardOf(run.shown)).headline, /^New approval needed: PAY 1 DEM/);
      assert.equal(run.shown.content.content.networkBinding.connectionId, ownConnection(w));
      if (stopAfter === 'refresh') await stop(savedSlots(w));
      const sent = await claimed(w, owner, run);
      if (stopAfter === 'claim') await stop(run.shown);
      await heldClaim(w, owner, sent);
      return {shown: run.shown, slots: savedSlots(w), claims: w.trace.filter(step => step === 'claim').length, decisions: w.decisions};
    });
  },
  /** A write that may be out is only read back. */
  async readBack(w, {shown}) {
    const {operationId, content, originalRequest} = shown;
    assert.deepEqual(await w.guard.retained(PAYMENT), {operationId, content, originalRequest, writeState: 'issued'});
    await refusesAgain(w);
    return {claims: w.trace.filter(step => step === 'claim').length};
  },
  /** Refuse every other payment than the approved one, on the page too, and then take the approved one. */
  async compare(w) {
    await pay(w, async (owner, input) => {
      await refuses(w, 'unavailable', () => w.guard.startPaymentClock(owner, purchase.id));
      w.node({height: 2});
      const kept = await w.guard.retained(input), fresh = w.decide(await w.preview(input)), renewed = shown => renewedApprovalCard(cardOf(kept), cardOf(shown));
      const {connectionId: reader} = await createTestnetReader({rpcUrl: w.owner.currentLocal().endpoint, fetchImpl: fetch}).getContext();
      for (const [name, change] of Object.entries(APPROVED_FIELDS)) {
        const other = altered(fresh, change);
        await refuses(w, SPENT, () => w.refresh(owner, other)).catch(error => { throw new Error(name, {cause: error}); });
        if (name !== 'time of the transaction') assert.throws(() => renewed(other), {code: 'approval_card_invalid'}, name);
      }
      for (const connectionId of [randomUUID(), reader, kept.content.content.networkBinding.connectionId, '', null])
        await refuses(w, SPENT, () => w.refresh(owner, altered(fresh, declared({connectionId}))));
      for (const member of ['purchaseId', 'operationId']) await refuses(w, 'approval_binding_invalid', () => w.refresh(owner, {...fresh, [member]: 'pur_ZYXWVUTSRQPONMLK'}));
      const {approval2} = purchase, {challenge, expiresAt} = approval2;
      for (const change of [{challenge: {...challenge, nonce: 'other'}}, {expiresAt: expiresAt + 1}])
        await refuses(w, CHANGED, () => w.guard.recordApproval2(owner, {...approval2, ...change}));
      w.operations.set(purchase.id, {...purchase.operation, termsHash: 'a'.repeat(64)});
      await refuses(w, 'approval_intent_invalid', () => w.refresh(owner, fresh));
      w.add(purchase);
      assert.match(renewed(fresh).headline, /^New approval needed: PAY 1 DEM/);
      await w.refresh(owner, fresh);
    });
    return paymentStates(savedSlots(w));
  },
  async expired(w) {
    w.now = purchase.approval2.expiresAt;
    await refuses(w, 'approval_expired', () => pay(w, () => assert.fail('the step opened')));
    w.now--;
    await pay(w, () => {});
    return paymentStates(savedSlots(w));
  },
  /** Hold the payment step between the refresh and the claim until the other server was refused. */
  async first(w, {at}) {
    await pay(w, async (owner, input) => {
      const run = await refreshed(w, owner, input, 2);
      fs.writeFileSync(at('holding'), '');
      await fileAppears(at('refused'));
      await heldClaim(w, owner, await claimed(w, owner, run));
    });
    fs.writeFileSync(at('claimed'), '');
  },
  async second(w, {at}) {
    fs.writeFileSync(at('ready'), '');
    await fileAppears(at('holding'));
    await refuses(w, LOCKED, () => pay(w, () => assert.fail('the step opened')));
    fs.writeFileSync(at('refused'), '');
    await fileAppears(at('claimed'));
    await refusesAgain(w);
  },
  /** Two client sessions in one process: the second must take a fresh preview as well, and from then on the first can do nothing. */
  async sessions(w, {open}) {
    const run = await pay(w, (owner, input) => refreshed(w, owner, input, 2)), next = await open();
    assert.notEqual(ownConnection(next), ownConnection(w));
    await pay(next, async (owner, input) => {
      for (const call of [next.claim, next.refresh]) await refuses(next, SPENT, () => call(owner, run.shown));
      await heldClaim(next, owner, await claimed(next, owner, await refreshed(next, owner, input, 3)));
    });
    await pay(w, async owner => { for (const call of [w.claim, w.refresh]) await refuses(w, SPENT, () => call(owner, run.shown)); });
    return paymentStates(savedSlots(w));
  },
  /** A step that has already tried to claim its write refuses refresh even if the saved slot carries another connection. */
  async claimTried(w) {
    const earlierSlot = savedSlots(w)[SLOT];
    await pay(w, async (owner, input) => {
      const run = await refreshed(w, owner, input, 2);
      w.onFence = () => { throw Object.assign(new Error('fence_failed'), {code: 'fence_failed'}); };
      await refuses(w, 'fence_failed', () => w.claim(owner, run.shown));
      w.onFence = null;
      w.node({height: 3});
      const fresh = w.decide(await w.preview({...input, originalRequest: run.kept.originalRequest}));
      w.onView = section => {
        const copy = structuredClone(section);
        copy.useIntents[purchase.id][SLOT] = earlierSlot;
        return copy;
      };
      await refuses(w, 'approval_write_issued', () => w.refresh(owner, fresh));
      w.onView = null;
    });
    return paymentStates(savedSlots(w));
  },
  /** A kept payment after a restart passes the owner check, refuses its refresh when the clocks move apart during the wait, and can refresh again in a new step. */
  async clocksFence(w) {
    await w.journal.withLock(async owner => {
      await refuses(w, 'purchase_lane_owner_required', () => w.guard.requireOpenApproval({purchaseId: purchase.id, approval: 2}));
      assert.equal(w.guard.requireOpenApproval({purchaseId: purchase.id, approval: 2}, owner), undefined);
    });
    for (const gap of [6_000, -6_000]) {
      await pay(w, async (owner, input) => {
        const kept = await w.guard.retained(input);
        w.node({height: 2});
        const fresh = w.decide(await w.preview({...input, originalRequest: kept.originalRequest}));
        w.onFence = () => { w.now = NOW + gap; };
        await refuses(w, 'unavailable', () => w.refresh(owner, fresh));
        assert.deepEqual(paymentStates(savedSlots(w)), {[SLOT]: 'approved'});
        assert.equal((await w.guard.retained(input)).content.content.networkBinding.connectionId, kept.content.content.networkBinding.connectionId);
        w.reset();
        for (const call of [w.refresh, w.claim]) await refuses(w, 'unavailable', () => call(owner, fresh));
      });
      w.reset();
    }
    await pay(w, async (owner, input) => {
      await heldClaim(w, owner, await claimed(w, owner, await refreshed(w, owner, input, 2)));
    });
    return paymentStates(savedSlots(w));
  },
  /** A gap that opens during the save of a renewed payment stops that step, while a later step of the same process can still refresh it. */
  async clocksSave(w) {
    let fresh;
    await pay(w, async (owner, input) => {
      const kept = await w.guard.retained(input);
      w.node({height: 2});
      fresh = w.decide(await w.preview({...input, originalRequest: kept.originalRequest}));
      w.onUpdate = () => { w.now = NOW + 6_000; };
      await refuses(w, 'unavailable', () => w.refresh(owner, fresh), {journal: false});
      w.reset();
      await refuses(w, 'unavailable', () => w.claim(owner, fresh));
      for (const phase of ['sign', 'confirmTx', 'broadcastTx']) await refuses(w, 'approval_write_unclaimed', () => w.guard.finalCheck({phase}));
    });
    await pay(w, async owner => {
      await refuses(w, SPENT, () => w.claim(owner, fresh));
      await w.refresh(owner, fresh);
    });
    return paymentStates(savedSlots(w));
  },
  /** After a post-restart refresh and claim, a clock gap stops the send and stays refused when the clocks return. */
  async clocksBeforeSend(w) {
    let shown;
    await pay(w, async (owner, input) => {
      const run = await refreshed(w, owner, input, 2), sent = await claimed(w, owner, run);
      shown = run.shown;
      await stopsAt(w, sent, 'sign', 'unavailable', () => { w.now = NOW - 6_000; });
      assert.equal(w.refusal.cause?.code, 'clock_gap');
      w.reset();
      for (const phase of ['sign', 'confirmTx', 'broadcastTx']) await refuses(w, 'unavailable', () => w.guard.finalCheck({phase}));
    });
    return {shown, slots: paymentStates(savedSlots(w))};
  },
  /** A claim refused before its save leaves the payment approved; in this step or on this connection it cannot refresh or claim again. */
  async claimRefused(w) {
    await pay(w, async (owner, input) => {
      const run = await refreshed(w, owner, input, 2);
      await w.permit(run.view);
      w.onFence = () => { throw Object.assign(new Error('fence_failed'), {code: 'fence_failed'}); };
      await refuses(w, 'fence_failed', () => w.claim(owner, run.shown));
      w.onFence = null;
      assert.throws(() => w.guard.finalCheck({phase: 'sign'}), {code: 'approval_write_unclaimed'});
      await refuses(w, 'approval_write_issued', () => w.claim(owner, run.shown));
      w.node({height: 3});
      const sameStepFresh = w.decide(await w.preview({...input, originalRequest: run.kept.originalRequest}));
      await refuses(w, 'approval_write_issued', () => w.refresh(owner, sameStepFresh));
    });
    await pay(w, async (owner, input) => {
      const kept = await w.guard.retained(input);
      assert.equal(kept.writeState, 'approved');
      assert.equal(kept.content.content.networkBinding.connectionId, ownConnection(w));
      w.node({height: 4});
      const sameConnFresh = w.decide(await w.preview({...input, originalRequest: kept.originalRequest}));
      await refuses(w, SPENT, () => w.refresh(owner, sameConnFresh));
      await refuses(w, SPENT, () => w.claim(owner, sameConnFresh));
    });
    return {claims: w.trace.filter(step => step === 'claim').length, slots: savedSlots(w)};
  },
};

/** In the child: open the files, run one phase and write down its answer. */
async function runPhase(name, {dir, run, ...options}) {
  const cleanups = [], t = {after: cleanup => cleanups.push(cleanup)}, open = async () => {
    const w = await createWorld(t, {dir, run});
    w.add(purchase);
    return w;
  };
  const answer = value => fs.writeFileSync(join(dir, `answer-${run}`), JSON.stringify(value ?? null));
  const stop = value => { answer(value); process.kill(process.pid, 'SIGKILL'); return new Promise(() => {}); };
  try {
    if (name === 'locked') await assert.rejects(open(), {code: LOCKED});
    else answer(await PHASES[name](await open(), {...options, open, stop, at: file => join(dir, file)}));
  } finally { for (const cleanup of cleanups.reverse()) await cleanup(); }
}

let fixture, approved, runs = 0;
/** Start one process for `name` over the files in `dir`. */
function start(name, dir, options) {
  const run = ++runs, child = fixture.start(['phase', name, JSON.stringify({dir, run, ...options})], ['ignore', 'inherit', 'pipe']);
  let errors = '';
  child.stderr.setEncoding('utf8').on('data', text => { errors += text; });
  const ended = once(child, 'close').then(([status, signal]) => {
    assert.ok(status === 0 || signal === 'SIGKILL', `the process for "${name}" ended with status ${status}\n${errors.slice(-3000)}`);
    const path = join(dir, `answer-${run}`);
    return {signal, answer: fs.existsSync(path) ? JSON.parse(fs.readFileSync(path, 'utf8')) : undefined};
  });
  return {child, ended};
}
const phase = async (name, dir, options) => (await start(name, dir, options).ended).answer;
/** A new folder with everything that the first process left. A copied folder gets the mode of the umask, and the wallet opens only a private one. */
function restarted(name) {
  const dir = join(fixture.dir, name);
  fs.cpSync(approved, dir, {recursive: true});
  for (const name of ['', ...fs.readdirSync(approved, {recursive: true})]) fs.chmodSync(join(dir, name), fs.statSync(join(approved, name)).mode & 0o777);
  return dir;
}
/** A stopped process also leaves its lock. Every later one is refused until a person removes it. */
async function removeLock(dir) {
  await phase('locked', dir);
  fs.rmSync(join(dir, 'keys', 'wallet.purchase-lock'));
}
const sends = () => JSON.parse(fs.readFileSync(fixture.countsPath + '.node', 'utf8')).dispatches;

if (process.argv[2] === 'phase') {
  await runPhase(process.argv[3], JSON.parse(process.argv[4]));
  process.exit(0);
} else {
  before(async () => {
    fixture = await startFixture(import.meta.url, 'testnet-tp1');
    approved = join(fixture.dir, 'approved');
    fs.mkdirSync(approved, {mode: 0o700});
    const details = (await phase('approve', approved)).content.content;
    assert.equal(Object.hasOwn(details, 'referenceBlock'), false);
    assert.deepEqual([details.amountOs, details.to, details.nonce], [purchase.approval2.priceOs, purchase.approval2.payee, 1]);
  });
  after(() => fixture?.close());

  test('the first save starts the payment clock and the proof checks it after the network observation', async () => {
    const dir = join(fixture.dir, 'proof-clock');
    fs.mkdirSync(dir, {mode: 0o700});
    await phase('proofClock', dir);
  });

  test('a fresh claim after restart stays issued without a signature or proof of withdrawal', async () => {
    const dir = restarted('restart'), before = sends();
    const {shown, slots} = await phase('pay', dir);
    assert.deepEqual(paymentStates(slots), {[SLOT]: 'issued', [renewedSlot(1)]: 'approved'});
    assert.equal(sends(), before);
    await phase('readBack', dir, {shown});
    assert.equal(sends(), before);
  });

  test('after a restart every other payment than the approved one is refused, and so is a preview of another connection', async () => {
    assert.deepEqual(await phase('compare', restarted('compare')), {[SLOT]: 'approved', [renewedSlot(1)]: 'approved'});
  });

  test('a payment claimed before a restart is only read back', async () => {
    const dir = restarted('claimed'), before = sends(), {signal, answer: shown} = await start('pay', dir, {stopAfter: 'claim'}).ended;
    assert.equal(signal, 'SIGKILL');
    await removeLock(dir);
    await phase('readBack', dir, {shown});
    assert.equal(sends(), before);
  });

  test('a saved preview can be renewed after another restart with signing held', async () => {
    const dir = restarted('stopped'), before = sends(), {signal, answer} = await start('pay', dir, {stopAfter: 'refresh'}).ended;
    assert.equal(signal, 'SIGKILL');
    assert.deepEqual(paymentStates(answer), {[SLOT]: 'approved', [renewedSlot(1)]: 'approved'});
    await removeLock(dir);
    const {slots} = await phase('pay', dir, {height: 3});
    assert.deepEqual(paymentStates(slots), {[SLOT]: 'issued', [renewedSlot(1)]: 'approved', [renewedSlot(2)]: 'approved'});
    assert.equal(sends(), before);
  });

  test('an approval that ended during the restart opens no step', async () => {
    assert.deepEqual(await phase('expired', restarted('expired')), {[SLOT]: 'approved'});
  });

  test('a second server on the same keystore is refused while the first holds the payment step, and finds the payment issued afterwards', async t => {
    const dir = restarted('servers'), before = sends(), second = start('second', dir), waiting = new AbortController();
    t.after(() => { waiting.abort(); second.child.kill(); });
    try {
      await Promise.race([fileAppears(join(dir, 'ready'), waiting.signal), second.ended.then(() => assert.fail('the second process ended before it was ready'))]);
    } finally { waiting.abort(); }
    const first = start('first', dir);
    t.after(() => first.child.kill());
    await Promise.all([first.ended, second.ended]);
    assert.equal(sends(), before);
  });

  test('a second client session in the same process takes its own fresh preview, and the claim stays issued without signing', async () => {
    const before = sends();
    assert.deepEqual(await phase('sessions', restarted('sessions')), {[SLOT]: 'issued', [renewedSlot(1)]: 'approved', [renewedSlot(2)]: 'approved'});
    assert.equal(sends(), before);
  });

  test('a step that has already tried to claim its write refuses refresh even if the saved slot carries another connection', async () => {
    const before = sends();
    assert.deepEqual(await phase('claimTried', restarted('claim-tried')), {[SLOT]: 'approved', [renewedSlot(1)]: 'approved'});
    assert.equal(sends(), before);
  });

  test('a kept payment renewed after a restart refuses when the two clocks move apart, and a fresh step still needs the original start time', async () => {
    const fenceDir = restarted('clocks-fence'), beforeFence = sends();
    assert.deepEqual(await phase('clocksFence', fenceDir), {[SLOT]: 'issued', [renewedSlot(1)]: 'approved'});
    assert.equal(sends(), beforeFence);

    const saveDir = restarted('clocks-save'), beforeSave = sends();
    assert.deepEqual(await phase('clocksSave', saveDir), {[SLOT]: 'approved', [renewedSlot(1)]: 'approved'});
    assert.equal(sends(), beforeSave);
    const {slots} = await phase('pay', saveDir, {height: 3});
    assert.deepEqual(paymentStates(slots), {[SLOT]: 'issued', [renewedSlot(1)]: 'approved', [renewedSlot(2)]: 'approved'});
    assert.equal(sends(), beforeSave);

    const sendDir = restarted('clocks-send'), beforeSend = sends();
    const {shown, slots: sendSlots} = await phase('clocksBeforeSend', sendDir);
    assert.deepEqual(sendSlots, {[SLOT]: 'issued', [renewedSlot(1)]: 'approved'});
    assert.equal(sends(), beforeSend);
    await phase('readBack', sendDir, {shown});
    assert.equal(sends(), beforeSend);
  });

  test('a claim refused before its save can be renewed and claimed once in a new process with signing held', async () => {
    const dir = restarted('claim-refused'), before = sends();
    const first = await phase('claimRefused', dir);
    assert.equal(first.claims, 0);
    assert.deepEqual(paymentStates(first.slots), {[SLOT]: 'approved', [renewedSlot(1)]: 'approved'});
    assert.equal(sends(), before);
    const second = await phase('pay', dir, {height: 5});
    assert.equal(second.claims, 1);
    assert.equal(second.decisions, 1);
    assert.deepEqual(paymentStates(second.slots), {[SLOT]: 'issued', [renewedSlot(1)]: 'approved', [renewedSlot(2)]: 'approved'});
    assert.equal(sends(), before);
    const third = await phase('readBack', dir, {shown: second.shown});
    assert.equal(first.claims + second.claims + third.claims, 1);
    assert.equal(sends(), before);
  });
}
