// An Agreement CREATE on the purchase's bound journal, over the app's real journal route, while the wallet's lane holds the
// record of another order or of this one. An unfinished record of another order gives tp1_earlier_order_pending without that
// order's hash or nonce, a record of this order or of no clear one gives outcome_unknown, and a proven earlier order is passed.
import { createEffect } from './helpers/wallet-check.mjs';
import './helpers/lift-purchase-hold.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createDirectDriver, createSdkWalletSession } from './helpers/create-journal-driver.mjs';

const [
  { createAgreementCreateJournal },
  { boundedJson },
  { createFakeIndexedDb },
  { transport: tp1Transport },
  { createFakeClock, createFakeLocks },
  { validateMnemonic },
] = await Promise.all([
  import('../public/portal/agreement-create-journal.mjs'),
  import('../public/portal/embedded-wallet/bounded-http.mjs'),
  import('./helpers/indexeddb-double.mjs'),
  import('./helpers/portal-tp1.mjs'),
  import('./helpers/wallet-fence-doubles.mjs'),
  import('../public/portal/embedded-wallet/demos-runtime.mjs'),
]);

const EARLIER = "This purchase can't go on because of an earlier order from this wallet. Nothing was signed or sent. You can start a new purchase when that earlier order is finished.";

// A browser of the same wallet with storage of its own, whose wallet holds the purchase's journal.
async function browser(t, d, { id, token, claimed }, { loseAccepted = false } = {}) {
  const session = createSdkWalletSession({ DemosCtor: d.DriverDemos, validateMnemonic, approve: async () => true,
    transactionTransport: tp1Transport(d.publicOrigin), indexedDB: createFakeIndexedDb(), locks: createFakeLocks(), clock: createFakeClock() });
  t.after(() => session.lock());
  await session.importMnemonic(d.mnemonic);
  const journal = createAgreementCreateJournal({ purchaseId: id, token, journalCapability: claimed.journalCapability,
    boundedJson: (url, options) => {
      if (loseAccepted && JSON.parse(options.body).record?.stage === 'broadcast-accepted') throw new TypeError('connection reset');
      return boundedJson(url, options);
    } });
  const { lane } = session.bindCreateJournal(journal, id);
  journal.useLane(lane);
  session.setRelayAccess(claimed.relayAccess.capability);
  return { session, lane };
}

const create = (d, session, { id, requestText, feeCeilingOs }) => session.request(
  { method: 'sendTransaction', params: [JSON.parse(requestText)], effect: createEffect(id, d.ports.delivery) }, { feeCeilingOs });

// Each way an order leaves the lane: as the page and the route write it, or as `rewrite` changes the saved record.
const STAGES = [
  ['sr2-readback-pending', {}],
  ['broadcast-started', { loseAccepted: true }],
  ['broadcast-accepted', { rewrite: (record) => ({ ...record, stage: 'broadcast-accepted' }) }],
];

// Sends the first order and leaves its record in the lane. Returns the saved record and a way to change it.
async function sendFirst(t, d, { loseAccepted, rewrite } = {}) {
  const order = await d.seedAndClaim({ jobId: '1'.repeat(26) });
  const { session, lane } = await browser(t, d, order, { loseAccepted });
  const answer = await create(d, session, order);
  assert.equal(answer.success, !loseAccepted, JSON.stringify(answer));
  const key = 'sr2/wallet/' + lane, saved = () => d.clientJournal.get(key), save = (record) => d.clientJournal.put(key, record);
  if (rewrite) await save(rewrite(await saved()));
  return { order, lane, saved, save };
}

const effects = (d) => [d.innerSignCalls.length, d.node.broadcasts.length, d.journalRequests.filter(({ op }) => op === 'put').length];
const prove = (record) => ({ ...record, stage: 'broadcast-accepted', anchorReceipt: { transactionRef: { value: record.hash } }, observation: 'native-read-visible' });

for (const [stage, options] of STAGES) {
  test(`another order in stage ${stage}: the purchase is refused by its own code without that order's hash or nonce, and signs once the order is proven`, async (t) => {
    const d = await createDirectDriver(t);
    const first = await sendFirst(t, d, options);
    const record = await first.saved();
    assert.equal(record.stage, stage);

    const next = await d.seedAndClaim({ jobId: '2'.repeat(26) });
    const { session } = await browser(t, d, next);
    const before = effects(d);
    const refused = await create(d, session, next);
    assert.equal(refused.success, false);
    assert.equal(refused.error.code, 'tp1_earlier_order_pending', JSON.stringify(refused));
    assert.equal(refused.error.message, EARLIER);
    assert.equal(refused.data.state, 'held');
    assert.deepEqual([refused.data.hash, refused.data.nonce], [undefined, undefined]);
    assert.ok(!JSON.stringify(refused).includes(record.hash), 'the answer does not name the earlier transaction');
    assert.deepEqual(effects(d), before, 'nothing was signed, sent or saved');
    const history = await session.request({ method: 'readEffectHistory', params: [{ lane: refused.data.lane }] });
    assert.deepEqual(history.data.records, []);
    assert.deepEqual(await first.saved(), record, 'the earlier record is unchanged');

    // The server reads the earlier CREATE back from the chain, and the client saves its proof.
    const { signedTransport } = d.h.app.services.switchOn.routeInputs.portal;
    assert.equal((await signedTransport.binding({ phase: 'readback', address: d.address, hash: record.hash })).disposition, 'included');
    await first.save(prove(record));
    const sent = await create(d, session, next);
    assert.equal(sent.success, true, JSON.stringify(sent));
    assert.deepEqual(effects(d), [before[0] + 1, before[1] + 1, before[2] + 2]);
    const own = await first.saved();
    assert.equal(own.hash, d.node.broadcasts.at(-1).hash);
    assert.equal(own.stage, 'sr2-readback-pending');
  });

  test(`this order in stage ${stage}: the wallet answers unknown with the order's own transaction and signs nothing`, async (t) => {
    const d = await createDirectDriver(t);
    // The node still answers the nonce from before the send, as a node that lags behind does.
    Object.defineProperty(d.node, 'nonce', { get: () => 0, set() {} });
    const { order, saved } = await sendFirst(t, d, options);
    const record = await saved();
    assert.equal(record.stage, stage);
    const { session } = await browser(t, d, order);
    const before = effects(d);
    const again = await create(d, session, order);
    assert.equal(again.success, false);
    assert.equal(again.error.code, 'outcome_unknown', JSON.stringify(again));
    assert.equal(again.data.state, 'unknown');
    assert.deepEqual([again.data.hash, again.data.nonce], [record.hash, record.nonce]);
    assert.deepEqual(effects(d), before);
    assert.deepEqual(await saved(), record);
  });
}

test('a record that does not name one other order by its approved plan and its signed content stays unknown', async (t) => {
  const d = await createDirectDriver(t);
  const first = await sendFirst(t, d);
  const record = await first.saved();
  const next = await d.seedAndClaim({ jobId: '2'.repeat(26) });
  const { session } = await browser(t, d, next);
  const own = JSON.parse(next.requestText);
  const signedFor = (logicalAddress) => {
    const signedTransaction = structuredClone(record.signedTransaction);
    signedTransaction.content.data[1].metadata.logicalAddress = logicalAddress;
    return signedTransaction;
  };
  const before = effects(d);
  for (const [label, change] of [
    ['no approved plan', { approved: undefined }],
    ['no approved Agreement', { approved: { ...record.approved, logicalAddress: undefined } }],
    ['no signed transaction', { signedTransaction: undefined }],
    ['a signed Agreement of a third order', { signedTransaction: signedFor('dacs3:agreement:' + '3'.repeat(26)) }],
    ['this order in the approved plan', { approved: { ...record.approved, logicalAddress: own.logicalAddress } }],
    ['this order in the approved job', { approved: { ...record.approved, jobId: own.jobId } }],
    ['this order in the signed content', { signedTransaction: signedFor(own.logicalAddress) }],
  ]) {
    // The route checks a saved signature, so these shapes reach the wallet through the answer of the read alone.
    const changed = JSON.parse(JSON.stringify({ ...record, ...change }));
    const journal = createAgreementCreateJournal({ purchaseId: next.id, token: next.token, journalCapability: next.claimed.journalCapability,
      boundedJson: async () => ({ status: 200, json: { record: changed } }) });
    const tab = createSdkWalletSession({ DemosCtor: d.DriverDemos, validateMnemonic, approve: async () => true,
      transactionTransport: tp1Transport(d.publicOrigin), indexedDB: createFakeIndexedDb(), locks: createFakeLocks(), clock: createFakeClock() });
    await tab.importMnemonic(d.mnemonic);
    journal.useLane(tab.bindCreateJournal(journal, next.id).lane);
    tab.setRelayAccess(next.claimed.relayAccess.capability);
    const answer = await create(d, tab, next);
    tab.lock();
    assert.equal(answer.error?.code, 'outcome_unknown', `${label}: ${JSON.stringify(answer)}`);
    assert.equal(answer.data.state, 'unknown', label);
    assert.deepEqual(effects(d), before, label);
  }
  // The same record as the route saved it does name the other order.
  assert.equal((await create(d, session, next)).error.code, 'tp1_earlier_order_pending');
});

test('a proven record of this same order is not passed as an earlier order', async (t) => {
  const d = await createDirectDriver(t);
  const { order, saved, save } = await sendFirst(t, d);
  await save(prove(await saved()));
  const record = await saved();
  // The same Agreement again under the wallet's next nonce.
  const again = JSON.parse(order.requestText);
  const { sha256Hex } = await import('@kynesyslabs/dacs');
  const op = again.transaction.content.data[1];
  again.transaction.content.nonce = d.node.nonce + 1;
  again.transaction.content.to = op.storageAddress = 'stor-' + sha256Hex(`${d.address}:${op.programName}:${d.node.nonce + 1}:`).slice(0, 40);
  const { session } = await browser(t, d, order);
  const before = effects(d);
  const answer = await create(d, session, { ...order, requestText: JSON.stringify(again) });
  assert.equal(answer.error?.code, 'outcome_unknown', JSON.stringify(answer));
  assert.equal(answer.data.hash, record.hash);
  assert.deepEqual(effects(d), before);
});
