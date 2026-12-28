import assert from 'node:assert/strict';
import test from 'node:test';
import { sha256Hex } from '@kynesyslabs/dacs';
import { TP1_APPROVED_IDENTITY_RECORD } from '@kynesyslabs/dacs/wire';
import { createAnchoredTemplate, createPayWorld, openFromTemplate, START } from '../helpers/pay-world.mjs';
import { appendRecord, fileRecords, orderRecords, OTHER_LISTING } from '../helpers/unsent-anchor.mjs';

let template;
const other = 'pur_ABCDEFGHIJKLMNOP';
for (const kind of ['matching', 'second', 'different', 'unverified', 'unreadable', 'other purchase', 'anchor pending',
  'missing', 'indeterminate', 'started wallet', 'started transfer', 'started native wallet']) {
  test(`Pay checks the saved order against the wallet readback, ${kind}`, async t => {
    const { world, anchored } = await openFromTemplate(t, await (template ??= createAnchoredTemplate(t)));
    const { id, operation } = anchored, { agreement } = operation.state.protocol;
    const hash = agreement.anchorReceipt.transactionRef.value;
    if (kind === 'anchor pending') world.on('journal.liveView', run => {
      const current = structuredClone(run());
      current.entries[id].agreementAnchor = 'approved';
      return current;
    });
    if (kind === 'unverified') world.on('readers.operation', run => {
      const current = structuredClone(run());
      current.state.protocol.agreement.anchorReceipt.observationDisposition = 'indeterminate';
      return current;
    });
    if (kind.startsWith('started')) {
      const prefix = { 'started wallet': 'sr2/wallet/', 'started transfer': 'devnet/native-transfer/', 'started native wallet': 'devnet/native-wallet/' }[kind];
      const [key, value] = (await world.durableJournal.entries()).find(([key, row]) => key.startsWith(prefix) && row.signedTransaction?.hash === hash);
      await world.durableJournal.put(key, { ...value, stage: 'broadcast-started' });
    }
    world.on('protocol.readIssued', async (run, current) => {
      assert.equal(current.id, id);
      if (kind === 'unreadable') throw new Error('unavailable');
      if (kind === 'missing') return null;
      if (kind === 'indeterminate') return { status: 'readback-only', noResend: true, records: [{ hash, status: 'indeterminate' }] };
      if (kind === 'matching' || kind.startsWith('started') || kind === 'unverified') return run();
      const record = { hash, status: 'finalized', observation: 'native-read-visible', operationId: id, purchaseId: id,
        nonce: agreement.signedProjection.content.nonce, wallet: operation.terms.buyer.wallet, jobId: operation.terms.protocol.jobId, agreementHash: agreement.hash };
      if (kind === 'different') record.hash = 'f'.repeat(64);
      if (kind === 'other purchase') record.operationId = other;
      return { status: 'readback-only', noResend: true, records: kind === 'second' ? [record, record] : [record] };
    });
    const before = world.effects(), result = await world.pay(anchored);
    assert.equal(world.count('protocol.readIssued'), 1);
    assert.equal(world.pages.filter(page => page.kind === 'pay-approval').length, kind === 'matching' ? 1 : 0);
    if (kind === 'matching') {
      assert.equal(world.effects().broadcasts - before.broadcasts, 1);
      assert.equal(result.value?.status, 'settled_verified');
    } else {
      assert.equal(result.code, 'purchase_reconciliation_incomplete');
      assert.deepEqual(world.effects(), before);
      assert.deepEqual((await world.saved(id)).held, ['anchor', 'payment']);
    }
  });
}

for (const [kind, prompts] of [['withheld', 1], ['retired', 1], ['unanswered', 0]]) test(`Pay asks ${prompts ? 'once' : 'nothing'} with a different ${kind} CREATE retained at the same nonce`, async t => {
  // The step rig gives both homes the same wallet. Retain the earlier pass
  // without changing the decision to hold or retire its original purchase.
  const first = await createPayWorld(t);
  first.on('guard.claimPreparedWrite', async run => { const result = await run(); first.stop('kill'); return result; });
  const { id } = await first.startAnchored();
  const states = ['signed', 'confirm-started', kind === 'withheld' ? 'confirm-withheld' : 'confirm-unknown'];
  let signed;
  if (kind !== 'withheld') {
    const { content } = JSON.parse((await first.saved(id)).slots['1:anchor-create'].originalRequest).params[0].transaction;
    content.reference_block = 7;
    signed = { content, hash: sha256Hex(JSON.stringify(content)), signature: { type: 'ed25519', data: '0'.repeat(128) } };
  }
  await fileRecords({ ...first, walletLane: first.laneKey }, id, states.map(state => 'p1:' + state),
    { bytes: signed && Buffer.from(JSON.stringify(signed)).toString('base64') });
  const prior = (await orderRecords(first)).map(row => signed ? { ...row, pinVersion: TP1_APPROVED_IDENTITY_RECORD.pinVersion } : row);
  assert.deepEqual(prior.map(row => row.state), states);
  assert.deepEqual((await first.saved(id)).held, ['anchor', 'payment']);
  await first.close();
  const startAt = START + 60_000;
  const second = await createPayWorld(t, { startAt });
  const next = await second.startAnchored(OTHER_LISTING);
  assert.equal(next.operation.status, 'awaiting_approval');
  const earlier = JSON.parse(Buffer.from(prior[0].bytes, 'base64')).content;
  const current = next.operation.state.protocol.agreement.signedProjection.content;
  assert.deepEqual([current.from, current.nonce], [earlier.from, earlier.nonce]);
  assert.notEqual(current.to, earlier.to);
  for (const row of prior) await appendRecord(second, row);
  if (kind === 'retired') {
    // The client leaves this row when its readback proves that the signed bytes never ran and can never run.
    const own = await second.durableJournal.get('devnet/native-transfer/' + next.operation.state.protocol.agreement.signedProjection.hash);
    await second.durableJournal.put('devnet/native-transfer/' + signed.hash, { stage: 'failed', hash: signed.hash, nonce: earlier.nonce, signedTransaction: signed,
      networkBinding: own.networkBinding, failure: { blockNumber: 100, nonceFence: earlier.nonce - 1 }, closing: { block: { number: 100, hash: 'b'.repeat(64) } } });
  }
  await second.close();
  const reopened = await createPayWorld(t, { home: second.home, startAt, allowAnchorHold: true,
    answer: page => page.kind === 'pay-approval' ? 'deny' : 'approve' });
  const retained = async () => (await orderRecords(reopened)).filter(row => row.artifactHash === prior[0].artifactHash);
  assert.deepEqual(await retained(), prior);
  const before = reopened.effects(), result = await reopened.pay(next);
  assert.equal(reopened.pages.filter(page => page.kind === 'pay-approval').length, prompts, result.code);
  if (!prompts) assert.equal(result.code, 'purchase_reconciliation_incomplete');
  const after = reopened.effects();
  assert.deepEqual([after.signatures, after.confirms, after.broadcasts], [before.signatures, before.confirms, before.broadcasts]);
  assert.deepEqual(await retained(), prior);
});
