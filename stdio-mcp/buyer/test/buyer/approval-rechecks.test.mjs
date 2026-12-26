// What the approval guard compares again right before it signs: the saved fee limit of a payment, the end of a renewal and the two clocks of the step.
// The rows run in a child process with the installed wallet and counted key calls, like those of signer.test.mjs.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import http from 'node:http';
import { after, before, test } from 'node:test';
import { consumeApprovedSelection, createPageApproval } from '../../src/page.mjs';
import { BUYER_ADDRESS, CREATE_COST, createWorld, makePurchase, NOW, refuses, serveRows, signedCreate, startRows } from './signer-world.mjs';

const rows = [], row = (title, run) => rows.push({ title, run });
const BAD_MATERIAL = 'approval_material_invalid', BAD_SELECTION = 'approval_selection_invalid';
/** Gives `work` an `open` that opens one more step of a new purchase and runs a callback in it, with the request for one message of that purchase. */
const inSteps = (w, approval, kind, work) => w.journal.withLock(async owner => {
  const purchase = makePurchase(), input = await w.input(purchase, kind), calls = { purchase, expect: () => w.guard.expect(owner, input), sign: () => w.request(input.walletRequest.message) };
  await w.prepare(owner, purchase);
  await work(async act => { w.reset(); await w.step(owner, purchase, approval, () => act(calls)); });
});
const inStep = (w, approval, kind, act) => inSteps(w, approval, kind, open => open(act));

row('the approval of a payment is signed only while its fee limit is the one that the saved order record leaves', async t => {
  const w = await createWorld(t);
  for (const changesLate of [false, true]) await inStep(w, 2, 'approval-proof', async ({ purchase: { id }, expect, sign }) => {
    const { protocol } = w.operations.get(id).state, { agreement } = protocol, cost = os => { protocol.agreement = os ? signedCreate(BUYER_ADDRESS, os) : agreement; };
    for (const os of [CREATE_COST + 1n, CREATE_COST - 1n]) {
      cost(os);
      await refuses(w, BAD_MATERIAL, expect);
    }
    cost();
    await expect();
    if (!changesLate) return sign();
    // The message counts as used before its last check, so a refusal there signs nothing now or later.
    cost(CREATE_COST + 1n);
    await refuses(w, BAD_MATERIAL, sign, { journal: false });
    cost();
    for (const call of [expect, sign]) await refuses(w, 'approval_write_spent', call);
  });
});

/**
 * Asks for one message over and over, each time in a new step, with one false reading at the first read of a clock, then at the second and so on,
 * until a call reads the clock less often. After each false reading the clock is right again, and the step still refuses. Resolves the codes.
 */
async function falseReadings(w, clock, reading) {
  const codes = { expect: [], sign: [] };
  await inSteps(w, 1, 'delegation', async open => { for (const part of ['expect', 'sign']) for (let at = 1, isRead = true; isRead; at++) await open(async calls => {
    Object.assign(w, { now: NOW + 3_000, elapsed: 3_000 });
    await calls.expect();
    let reads = 0;
    clock.read = right => ++reads === at ? reading : right;
    const refusal = await calls[part]().then(() => null, error => error);
    clock.read = right => right;
    isRead = reads >= at;
    if (!isRead) return assert.equal(refusal, null, refusal?.stack);
    codes[part].push(refusal?.code);
    for (const call of [calls.expect, calls.sign]) await refuses(w, 'unavailable', call);
  }); });
  return codes;
}

row('a counter that reads lower once, at any check of a message or at the timer of the network check, refuses the step for good', async t => {
  const clock = { read: right => right }, w = await createWorld(t, { ports: { monotonic: () => clock.read(w.elapsed) } });
  const { expect, sign } = await falseReadings(w, clock, 2_000);
  assert.ok(expect.length > 2 && sign.length > 4, JSON.stringify({ expect, sign }));
  assert.deepEqual([...new Set([...expect, ...sign])], ['unavailable']);
});

row('a counter that reads 1000, 3000 and then 2000 refuses the step for good', async t => {
  let readings = [];
  const w = await createWorld(t, { ports: { monotonic: () => readings.shift() ?? w.elapsed } });
  await inStep(w, 1, 'delegation', async ({ expect, sign }) => {
    Object.assign(w, { now: NOW + 2_000, elapsed: 2_000 });
    readings = [1_000, 3_000];
    await refuses(w, 'unavailable', expect);
    w.elapsed = 3_000;
    for (const call of [expect, sign]) await refuses(w, 'unavailable', call);
  });
});

row('a calendar that cannot be read once, also at the end of the time of the message itself, refuses the step for good', async t => {
  const clock = { read: right => right }, w = await createWorld(t, { ports: { clock: { now: () => clock.read(w.now) } } });
  const { expect, sign } = await falseReadings(w, clock, NaN);
  for (const codes of [expect, sign]) assert.deepEqual([...new Set(codes)].sort(), ['approval_expired', BAD_MATERIAL, 'unavailable']);
  assert.equal(sign.at(-1), BAD_MATERIAL, 'the last check before the signature');
});

row('a renewal is saved only with the end that its page showed, and a selection offered with another end is used up', async t => {
  const w = await createWorld(t, { ports: { consumeApprovedSelection } }), page = createPageApproval({ now: () => w.now });
  t.after(() => page.close());
  await w.journal.withLock(async owner => {
    const purchase = makePurchase();
    await w.prepare(owner, purchase);
    const renewed = { ...await w.renewal(purchase) };
    delete renewed.approvedSelection;
    const approveOnPage = async () => {
      const link = await page.prepareReapproval({ ...renewed, stopped: () => false });
      link.activate();
      // `fetch` reaches only the fixture node here.
      const [response] = await once(http.request(link.url + '/approve', { method: 'POST', agent: false }).end(), 'response');
      assert.deepEqual([response.resume().statusCode, await link.decision], [200, 'approved']);
      return link.takeSelection();
    };
    for (const expiresAt of [renewed.expiresAt + 1, renewed.expiresAt - 1, undefined]) {
      const approvedSelection = await approveOnPage();
      await refuses(w, BAD_SELECTION, () => w.guard.recordReapproval(owner, { ...renewed, approvedSelection, expiresAt }));
      await refuses(w, BAD_SELECTION, () => w.guard.recordReapproval(owner, { ...renewed, approvedSelection }));
    }
    assert.equal((await w.guard.recordReapproval(owner, { ...renewed, approvedSelection: await approveOnPage() })).round, 1);
  });
});

if (process.argv[2] === 'rows') serveRows(rows);
else {
  let child;
  before(async () => { child = await startRows(import.meta.url, 'testnet-tp1'); });
  after(() => child?.stop());
  rows.forEach(({ title }, index) => test(title, () => child.run(index)));
}
