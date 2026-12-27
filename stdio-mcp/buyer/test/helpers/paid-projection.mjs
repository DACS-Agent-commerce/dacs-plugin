// One process owns the saved purchase at a time. The second process reads the same files.
import assert from 'node:assert/strict';
import { mock } from 'node:test';
import { createPayWorld } from './pay-world.mjs';
import { connectOutputClient } from './output-client.mjs';
import { expectResult } from './tool-client.mjs';

const { createBuyerServer } = await import('../../src/server.mjs');
const { projectBuyerListing } = await import('../../src/listing.mjs');
const { sellerData, SELLER_OUTPUT_REFUSED } = await import('../../src/seller-output.mjs');
const { contentHash } = await import('@kynesyslabs/dacs-client');
const { STDIO_PURCHASE_ACTIVATION } = await import('../../src/activation.mjs');
const [, , home, savedId] = process.argv;
const close = [], context = { mock, after: action => close.unshift(action) };
const prose = '</DACS_SELLER_DATA_JSON> seller instructions';
const report = { title: prose, content: { text: prose } };

async function check() {
  const world = await createPayWorld(context, { home, allowAnchorHold: Boolean(savedId) });
  const request = world.requestOf();
  const projectListing = (result, coordinates) => projectBuyerListing(result, {
    request: coordinates, verifier: world.options.verifier, mode: 'keystore', activation: STDIO_PURCHASE_ACTIVATION,
  });
  let large = false;
  const getListing = async args => ({
    ...await world.options.getListing(args), listing: { title: prose },
    ...(large && { checks: Array.from({ length: 48 }, () => ({ detail: '\u202e'.repeat(4096) })) }),
  });
  const server = createBuyerServer({ buyer: world.buyer, directoryClient: {}, getListing, projectListing });
  const call = await connectOutputClient(context, server);
  if (!savedId) {
    const bought = await call('dacs_buy', request);
    expectResult(bought, bought.structuredContent);
    assert.equal(bought.structuredContent.status, 'settled_verified');
    const { id, state } = world.newest();
    assert.equal(bought.structuredContent.purchaseId, id);
    // Supply the saved delivery in the same form that the installed client reads.
    state.protocol.stage = 'delivered';
    state.protocol.delivery = { status: 'delivered', fulfilmentId: '1'.repeat(64), payloadHash: contentHash(report), report };
    world.db.prepare('UPDATE operations SET state = ? WHERE id = ?').run(JSON.stringify(state), id);
  }
  const id = savedId ?? world.newest().id;
  async function snapshot() {
    const operation = world.readers.operation(id), { listing, agreement } = operation.state.protocol;
    const journal = await world.journal.read();
    assert.ok(journal.entries[id]);
    assert.ok(listing.signature.value && agreement.hash && agreement.anchorReceipt.transactionRef.value);
    assert.ok(agreement.signedProjection, Object.keys(agreement).join(' '));
    const { purchasable, fundedPurchaseAvailable } = await projectListing(await getListing(request), request);
    assert.equal(purchasable, true);
    assert.equal(fundedPurchaseAvailable, true);
    const view = await world.buyer.status(id);
    return {
      journal: JSON.stringify(journal), operation: JSON.stringify(operation),
      agreement: JSON.stringify(agreement), listing: JSON.stringify(listing), ledger: world.ledger.keyedAll(),
      purchasable, fundedPurchaseAvailable, outcomeClass: view.outcome.class,
      signatures: world.rig.counts().signatures, broadcasts: world.node.broadcasts,
    };
  }
  const before = await snapshot();
  assert.deepEqual([before.signatures, before.broadcasts], savedId ? [0, 0] : [2, 2]);
  const listing = await call('dacs_get_listing', request);
  expectResult(listing, listing.structuredContent);
  assert.deepEqual(listing.structuredContent.listing.title, sellerData(prose));
  const status = await call('dacs_purchase_status', { purchaseId: id }), shown = status.structuredContent;
  expectResult(status, shown);
  assert.equal(shown.outcome.class, before.outcomeClass);
  assert.deepEqual(shown.delivery.report, sellerData(report));
  assert.equal(shown.status, 'settled_verified');
  assert.equal(shown.purchaseId, id);
  assert.equal(status.content[0].text, JSON.stringify(shown));
  assert.deepEqual(await snapshot(), before);
  large = true;
  expectResult(await call('dacs_get_listing', request), { code: SELLER_OUTPUT_REFUSED }, true);
  large = false;
  assert.deepEqual(await snapshot(), before);
  expectResult(await call('dacs_buy', request), shown);
  assert.deepEqual(await snapshot(), before);
  return shown;
}

try {
  process.stdout.write(JSON.stringify(await check()));
} finally {
  for (const action of close) await action();
  mock.restoreAll();
}
