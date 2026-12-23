import assert from 'node:assert/strict';
import test from 'node:test';
import { contentHash } from '@kynesyslabs/dacs/canonical';
import { OperationError } from '@kynesyslabs/dacs-client';
import { projectBuyerListing } from '../../src/listing.mjs';
import { protocolSupport } from '../../src/protocol-contract.mjs';
import { createBuyerServer } from '../../src/server.mjs';
import { createListingVerifierDouble, supportedListing } from '../helpers/listing-verifier.mjs';
import { connectTools, expectResult, expectSharedRegistration, watchRegistrations } from '../helpers/tool-client.mjs';

const request = { listingId: 'fixture-report', version: 1, seller: 'did:demos:agent:' + 'a'.repeat(64) };
const closed = { error: 'buyer_operation_refused' }, mismatch = { error: 'listing_mismatch' };
// What the reader gives for a Listing that may be bought. Its coordinates are for display and differ from the request on purpose.
const raw = Object.freeze({ evidenceMode: 'public-directory-read', verified: true, purchasable: true, purchaseProfileSupported: true,
  fundedPurchaseAvailable: false, coordinates: { ...request, listingId: 'display-only', logicalAddress: 'dacs1:display-only' }, contentHash: contentHash(supportedListing(request)),
  listing: { title: 'Fixture report' }, price: { kind: 'fixed', amount: '2.5', currency: 'DEM', amountOs: '2500000000' },
  directoryCause: 'directory_http_status', directoryStatus: 503, checks: [{ check: 'directory_summary', decision: 'pass' }] });

/** A real server whose Listing display is bound to the real projector. `events` holds every call that reaches a dependency. */
async function connect(t, { read = () => raw, change = verdict => verdict, activation = 'testnet-tp1', mode = 'keystore', coordinateCheck, project } = {}) {
  const events = [], effect = name => () => { events.push([name]); throw Error(name); };
  const double = createListingVerifierDouble({ listing: supportedListing(request), payee: '0x' + 'a'.repeat(64), coordinateCheck });
  const verifier = { async verify(asked) { events.push(['verify', asked]); return change(await double.verify(asked)); } };
  async function projectListing(result, asked) {
    events.push(['project', result, asked]);
    return project ? project(result) : projectBuyerListing(result, { request: asked, verifier, activation, mode });
  }
  const server = createBuyerServer({ buyer: { buy: effect('buy'), status: effect('status') }, terminal: { acquire: effect('terminal') },
    directoryClient: { async search(args) { events.push(['search', args]); return { listings: [] }; } },
    async getListing(asked) { events.push(['read', asked]); return read(); }, projectListing });
  return { events, call: await connectTools(t, server) };
}
/** Everything one display of a Listing for sale may do, in order: one read, one projection of that very result, one fresh check. */
function expectOneDisplay(events, result = raw) {
  assert.deepEqual(events, [['read', request], ['project', result, request], ['verify', { ...request, fresh: true }]]);
  assert.equal(events[1][1], result);
}

test('registered Listing projects the fresh reader result with the configured verifier and availability', async t => {
  assert.deepEqual(protocolSupport(supportedListing(request)), { supported: true, reasons: [] });
  const registrations = watchRegistrations(t), sold = await connect(t);
  expectSharedRegistration(registrations);
  expectResult(await sold.call('dacs_get_listing', request), { ...raw, purchasable: true, fundedPurchaseAvailable: true });
  expectOneDisplay(sold.events);

  // With everything else in order, the named check and each verified coordinate still has to be right.
  const faults = [{ coordinateCheck: 'missing' }, { coordinateCheck: 'failed' },
    ...[body => { body.listingId = 'other-report'; }, body => { body.listingVersion = 2; }, body => { body.seller.identity.presentedBy = request.seller.replace(/a$/, 'b'); }]
      .map(edit => ({ change(verdict) { edit(verdict.listing); return verdict; } })),
    { change: verdict => ({ ...verdict, transactable: false, listing: undefined }) }];
  for (const fault of faults) {
    const { events, call } = await connect(t, fault);
    expectResult(await call('dacs_get_listing', request), mismatch, true);
    expectOneDisplay(events);
  }

  const unavailable = { ...raw, purchasable: false, fundedPurchaseAvailable: false, purchaseReason: 'funded_purchase_unavailable' };
  for (const setting of [{ activation: 'held' }, { activation: null }, { mode: null }, { mode: 'keystore-purchase-only' }, { mode: 'simulated-fixture' }]) {
    const { events, call } = await connect(t, setting);
    expectResult(await call('dacs_get_listing', request), unavailable);
    expectOneDisplay(events);
  }
});

test('a refused Listing keeps its reason and is never checked again, and no failure falls back to the reader result', async t => {
  const refused = { ...raw, verified: false, purchasable: false, reason: 'listing_revoked', purchaseReason: 'listing_not_verified' };
  const unsupported = { ...raw, purchasable: false, purchaseReason: 'purchase_unsupported_deadline' };
  for (const result of [refused, unsupported]) {
    const { events, call } = await connect(t, { read: () => result });
    expectResult(await call('dacs_get_listing', request), result);
    assert.deepEqual(events.map(([name]) => name), ['read', 'project']);
  }

  const reader = await connect(t, { read() { throw Error('private reader text'); } });
  expectResult(await reader.call('dacs_get_listing', request), closed, true);
  assert.deepEqual(reader.events, [['read', request]]);
  for (const project of [() => { throw Error('private projector text'); }, async () => { throw new OperationError('private_code', 'private'); }]) {
    const { events, call } = await connect(t, { project });
    expectResult(await call('dacs_get_listing', request), closed, true);
    assert.deepEqual(events.map(([name]) => name), ['read', 'project']);
  }

  const other = await connect(t);
  expectResult(await other.call('dacs_search', { query: 'report' }), { listings: [] });
  assert.deepEqual(other.events.map(([name]) => name), ['search']);
  for (const args of [{}, { ...request, version: undefined }, { ...request, seller: undefined }, { ...request, extra: 1 }]) {
    expectResult(await other.call('dacs_get_listing', args), closed, true);
  }
  assert.equal(other.events.length, 1, 'an incomplete call reaches neither the reader nor the projector');
});

test('a server without a Listing projector is refused before any tool is registered', t => {
  const registrations = watchRegistrations(t), getListing = t.mock.fn(), search = t.mock.fn();
  for (const projectListing of [undefined, null, {}, 'projectListing', true]) {
    assert.throws(() => createBuyerServer({ buyer: {}, directoryClient: { search }, getListing, projectListing }),
      error => error instanceof OperationError && error.code === 'buyer_operation_refused' && error.message === 'buyer_operation_refused');
  }
  assert.deepEqual([registrations, getListing.mock.callCount(), search.mock.callCount()], [[], 0, 0]);
});
