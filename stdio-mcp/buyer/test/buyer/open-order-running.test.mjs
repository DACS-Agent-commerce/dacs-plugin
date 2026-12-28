import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { BOTH, ONE_CREATE, runStart, sentOf } from '../helpers/start-checks.mjs';
import { createStartWorld, START } from '../helpers/start-world.mjs';
import { newHome, REAL } from '../helpers/unsent-anchor.mjs';

const { createColdStatus } = await import('../../src/cold-status.mjs');
const { ownStartTexts } = await import('../../src/outcomes.mjs');
const { walletBlockedText } = await import('../../src/purchase-gates.mjs');

const WAIT_TEXT = 'If its dacs_buy call is still running, wait for it. '
  + 'If the purchase is still open after that, restart this server and call dacs_buy with its purchase ID. '
  + 'If the answer stays unknown, the wallet stays blocked.';
const RUNNING_FIRST = 'If its dacs_buy call is still running, wait for it.';

function deferred() {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
}

test('an open order held at the node tells status and a repeat to wait for the running call before finishing', async t => {
  const home = newHome(t);
  const reached = deferred(), release = deferred();
  let broadcastsSeen = 0;
  const world = await createStartWorld(t, {
    home, ...REAL, startAt: START,
    answer: () => 'approve',
  });
  world.node.onCall = async call => {
    if (call.method === 'execute' && call.extra === 'broadcastTx') {
      broadcastsSeen++;
      reached.resolve();
      await release.promise;
    }
    return undefined;
  };
  const firstCall = world.buy();
  t.after(async () => {
    release.resolve();
    await firstCall.catch(() => {});
  });
  await reached.promise;
  const id = world.newest().id;
  const journal = JSON.parse(readFileSync(world.journalFile, 'utf8'));
  assert.equal(journal.useIntents[id]['1:anchor-create'].writeState, 'issued');
  assert.equal(journal.approvals[id][1].closed, false);
  assert.equal(world.readers.operation(id).status, 'agreement_pending');

  const keystorePath = world.journalFile.slice(0, -'.purchases.json'.length);
  const coldStatus = createColdStatus({ keystorePath, chainRpcUrl: 'https://node.example.invalid' }, world.reconciliation.heldStep);
  const statusView = await coldStatus(id);
  const repeatAnswer = await world.buy();

  assert.equal(repeatAnswer.code, null);
  for (const [label, view] of [['status', statusView], ['repeat', repeatAnswer.value]]) {
    assert.equal(view.purchaseId, id, label);
    assert.equal(view.status, 'agreement_pending', label);
    assert.equal(view.outcome.class, 'unknown', label);
    assert.ok(view.message.includes(WAIT_TEXT), `${label}: ${view.message}`);
    const waitIndex = view.message.indexOf(RUNNING_FIRST);
    const restartIndex = view.message.indexOf('restart this server');
    assert.ok(waitIndex >= 0 && waitIndex < restartIndex, `${label}: ${view.message}`);
  }
  assert.deepEqual(ownStartTexts(repeatAnswer.value), [repeatAnswer.value.message]);
  assert.equal(broadcastsSeen, 1);
  assert.deepEqual(sentOf(world.effects()), { signatures: 1, confirms: 1, broadcasts: 0 });

  release.resolve();
  const firstAnswer = await firstCall;
  assert.deepEqual([firstAnswer.code, firstAnswer.value?.status, firstAnswer.value?.outcome.code], [null, 'awaiting_approval', 'start_only_cut']);
  const after = world.readers.operation(id);
  assert.ok(after.state?.protocol?.agreement?.anchorReceipt);
  assert.ok(after.state?.protocol?.sellerReceipt);
  assert.equal(broadcastsSeen, 1);
  assert.deepEqual(sentOf(world.effects()), ONE_CREATE);
  assert.equal(world.node.included.length, 1);
  assert.deepEqual((await world.saved(id)).held, BOTH);
});

test('walletBlockedText leaves restart advice out for an open order during a payment step', async t => {
  const { id } = await runStart(t, { ...REAL, home: newHome(t) });
  const newOrder = walletBlockedText(id, 'anchor', false);
  const payingStep = walletBlockedText(id, 'anchor', true);
  assert.ok(newOrder.includes(WAIT_TEXT), newOrder);
  assert.ok(newOrder.indexOf(RUNNING_FIRST) < newOrder.indexOf('restart this server'), newOrder);
  assert.ok(!payingStep.includes(WAIT_TEXT), payingStep);
  assert.ok(!payingStep.includes(RUNNING_FIRST), payingStep);
  assert.ok(payingStep.includes('No payment was signed or sent for this purchase.'), payingStep);
});
