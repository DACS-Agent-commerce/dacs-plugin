// Red test first: a purchase whose saved record includes a verified delivery must expose a bounded
// `delivery` view through dacs_buy (both forms) and dacs_purchase_status, including after restart,
// with the wallet closed, and during a stop.
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { after, mock, test } from 'node:test';
import { createPaymentWorld, PAYMENTS } from '../helpers/start-payment-world.mjs';

const { SELLER_DATA_BEGIN, SELLER_DATA_END, SELLER_DATA_LABEL, SELLER_DATA_MAX } = await import('../../src/seller-output.mjs');
const world = await createPaymentWorld({ after, mock }), { seller } = world;
const JOB_ID = '01ARZ3NDEKTSV4RRFFQ69G5FAV';
const FULFILMENT_ID = '1'.repeat(64);
const PAYLOAD_HASH = '2'.repeat(64);
const CANONICAL_LOCATOR = `dacs4:deliverable:${JOB_ID}`;
const REPORT = {
  reportVersion: '1',
  kind: 'dacs-chatgpt-plugin/devnet-purchased-report',
  jobId: JOB_ID,
  agreementHash: '3'.repeat(64),
  listing: { listingId: 'fixture-report', version: 1, contentHash: '4'.repeat(64) },
  title: 'Market report',
  settlementId: 'demos:' + '5'.repeat(64),
  producer: 'did:demos:agent:' + '6'.repeat(64),
  content: { mediaType: 'text/plain; charset=utf-8', text: 'Report body from seller.' },
};

const isEnvelope = value => value !== null && typeof value === 'object' && !Array.isArray(value)
  && Object.keys(value).sort().join(',') === 'label,text,truncated'
  && value.label === SELLER_DATA_LABEL
  && typeof value.text === 'string'
  && value.text.startsWith(`${SELLER_DATA_BEGIN}\n`)
  && value.text.endsWith(`\n${SELLER_DATA_END}`)
  && typeof value.truncated === 'boolean';

const decodeEnvelope = value => {
  assert.ok(isEnvelope(value), 'expected seller-data envelope');
  const lines = value.text.split(/[\n\r\u0085\u2028\u2029]/);
  assert.deepEqual([lines.length, lines[0], lines[2]], [3, SELLER_DATA_BEGIN, SELLER_DATA_END]);
  return JSON.parse(lines[1]);
};

const filesOf = dir => Object.fromEntries(
  readdirSync(dir, { recursive: true })
    .filter(name => !/-(?:wal|shm)$/.test(name) && statSync(join(dir, name)).isFile())
    .sort()
    .map(name => [name, readFileSync(join(dir, name)).toString('base64')]),
);

const id = await world.pay(0);
const filesDir = dirname(world.stateDir);
world.keep('open');

function savedDelivery(overrides = {}) {
  return {
    status: 'delivered',
    fulfilmentId: FULFILMENT_ID,
    deliverableRef: { anchor: { kind: 'storage-program', locator: CANONICAL_LOCATOR }, contentHash: PAYLOAD_HASH },
    payloadHash: PAYLOAD_HASH,
    report: REPORT,
    ...overrides,
  };
}

function writeProtocol(patch) {
  world.edit(db => {
    const row = db.prepare('SELECT state FROM operations WHERE id = ?').get(id);
    const state = JSON.parse(row.state);
    state.protocol = { ...state.protocol, ...patch };
    db.prepare('UPDATE operations SET state = ? WHERE id = ?').run(JSON.stringify(state), id);
  });
}

test('a saved delivered purchase shows one bounded delivery through dacs_buy (both forms) and dacs_purchase_status, after restart, with wallet closed, and during a stop', async () => {
  writeProtocol({ stage: 'delivered', delivery: savedDelivery() });
  const [{ listingId, version, seller: sellerClaim }] = world.requests;
  const server = await world.server();
  const stopFile = join(world.stateDir, 'STOP');
  rmSync(stopFile, { force: true });

  // Cold status (before factory opens the wallet) shows the delivery without writing anything.
  const beforeDisk = filesOf(filesDir);
  const sellerBefore = seller.asked.length;
  const cold = await server.call('dacs_purchase_status', { purchaseId: id });
  assert.equal(cold.isError ?? false, false);
  const view = cold.structuredContent;
  assert.equal(view.status, 'settled_verified');
  assert.equal(view.stage, 'delivered');
  assert.notEqual(view.outcome.class, 'result');
  assert.equal(view.next, 'none');
  assert.equal(view.verified, false);
  assert.deepEqual(view.delivery?.status, 'delivered');
  assert.equal(view.delivery.fulfilmentId, FULFILMENT_ID);
  assert.deepEqual(view.delivery.deliverableRef, { anchor: { kind: 'storage-program', locator: CANONICAL_LOCATOR }, contentHash: PAYLOAD_HASH });
  assert.equal(view.delivery.payloadHash, PAYLOAD_HASH);
  assert.ok(isEnvelope(view.delivery.report), 'report must be wrapped in seller-data envelope');
  assert.equal(view.delivery.report.truncated, false);
  assert.deepEqual(decodeEnvelope(view.delivery.report), REPORT);
  assert.equal(seller.asked.length, sellerBefore);
  assert.deepEqual(filesOf(filesDir), beforeDisk);

  // dacs_buy form 1 (listing coordinates) returns the same delivery.
  const buyByCoords = await server.call('dacs_buy', { listingId, version, seller: sellerClaim });
  assert.equal(buyByCoords.isError ?? false, false);
  assert.deepEqual(buyByCoords.structuredContent.delivery, view.delivery);
  assert.notEqual(buyByCoords.structuredContent.outcome.class, 'result');
  assert.equal(buyByCoords.structuredContent.next, 'none');

  // dacs_buy form 2 (purchaseId) returns the same delivery.
  const buyById = await server.call('dacs_buy', { purchaseId: id });
  assert.equal(buyById.isError ?? false, false);
  assert.deepEqual(buyById.structuredContent.delivery, view.delivery);
  assert.notEqual(buyById.structuredContent.outcome.class, 'result');
  assert.equal(buyById.structuredContent.next, 'none');

  // During a stop, dacs_purchase_status still shows the exact same delivery.
  writeFileSync(stopFile, '');
  const stoppedStatus = await server.call('dacs_purchase_status', { purchaseId: id });
  rmSync(stopFile, { force: true });
  assert.equal(stoppedStatus.isError ?? false, false);
  assert.deepEqual(stoppedStatus.structuredContent.delivery, view.delivery);

  await server.close();

  // After a restart with the wallet closed, dacs_purchase_status still shows the same delivery.
  const restarted = await world.server();
  const afterRestart = await restarted.call('dacs_purchase_status', { purchaseId: id });
  assert.equal(afterRestart.isError ?? false, false);
  assert.deepEqual(afterRestart.structuredContent.delivery, view.delivery);
  assert.equal(afterRestart.structuredContent.verified, false);
  await restarted.close();

  // Confirm no seller delivery request was sent.
  assert.ok(!seller.asked.includes(PAYMENTS) || seller.asked.length === sellerBefore);
  assert.ok(SELLER_DATA_MAX === 4096);
});
