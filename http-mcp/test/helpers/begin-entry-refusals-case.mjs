// Isolated child test for private begin-caller entry refusals with the purchase
// hold lifted: missing, switched-off, copied and closing-started facades must
// reject TypeError before any dispatch, verification or seller request.
import test from 'node:test';
import assert from 'node:assert/strict';
import { installSellerConnectorHooks } from './seller-connector-scope.mjs';

const connectorScope = await installSellerConnectorHooks();
await import('./lift-purchase-hold.mjs');

const installedClient = await import('@kynesyslabs/dacs-client');
const { invokeBuyerBegin } = await import('../../src/sdk/switch-on.mjs');
const { purchasePathHeld } = await import('../../src/sdk/purchase-hold.mjs');
const { admittedSessionWorld } = await import('./admitted-session.mjs');
const { startDelegatedSellerFixture } = await import('./delegated-seller-fixture.mjs');
const { startHarness } = await import('./harness.mjs');

test('begin entry refuses missing, switched-off, copied and closing facades before dispatch or seller contact', async (t) => {
  assert.equal(purchasePathHeld(), false, 'child process lifts the purchase hold');
  let world = null;
  let offHarness = null;
  let fixture = null;
  const cleanupErrors = [];
  try {
    let serviceDispatches = 0;
    const purchaseClientNamespace = {
      ...installedClient,
      createPurchaseService(options) {
        const service = installedClient.createPurchaseService(options);
        if (options.passiveOnly === true) return service;
        return Object.freeze({
          ...service,
          agreementBeginRequest(args) {
            serviceDispatches += 1;
            return service.agreementBeginRequest(args);
          },
          agreementBeginAccept(args) {
            serviceDispatches += 1;
            return service.agreementBeginAccept(args);
          },
        });
      },
    };

    world = await admittedSessionWorld(t, { appOptions: { purchaseClientNamespace } });
    offHarness = await startHarness();
    const buyer = await world.linkBuyer();
    fixture = await startDelegatedSellerFixture(t, {
      clock: () => Date.now(),
      signBuyerMessage: buyer.signBuyerMessage,
    });
    connectorScope.bind({ resolveHost: fixture.resolveHost, request: fixture.request });

    const offer = { listing: fixture.listing, seller: fixture.sellerClaim, payee: fixture.sellerWallet };
    const { prepared, approvalUrl } = await world.openSession(buyer, { offer });
    const token = new URLSearchParams(new URL(approvalUrl).hash.slice(1)).get('t');
    const purchases = world.h.app.services.switchOn.purchases;
    const request = {
      accountId: buyer.accountId,
      wallet: buyer.wallet,
      action: 'agreementBeginRequest',
      args: { operationId: prepared.id, token, address: buyer.wallet },
    };

    const verifierBefore = world.verifierCalls.length;
    const offPurchases = offHarness.app.services.purchases;
    assert.equal(offHarness.app.services.switchOn, null, 'off app has no enabled composition');

    // Missing, switched-off and copied facades each reject TypeError before dispatch.
    for (const [label, handle] of [
      ['undefined', undefined],
      ['null', null],
      ['empty object', Object.freeze({})],
      ['switched-off facade', offPurchases],
      ['shallow copy', { ...purchases }],
      ['frozen shallow copy', Object.freeze({ ...purchases })],
    ]) {
      await assert.rejects(invokeBuyerBegin(handle, request), TypeError, `${label} must reject TypeError`);
    }
    assert.equal(serviceDispatches, 0, 'zero dispatches for missing, off or copied facades');
    assert.equal(world.verifierCalls.length, verifierBefore, 'zero verifier calls for refused facades');
    assert.equal(fixture.counts().authenticatedRequests, 0, 'zero seller requests');
    assert.equal(fixture.counts().firstBytes, 0, 'zero seller bytes');

    // Immediately after closing starts, before awaiting close, the old facade is refused synchronously.
    const closingPromise = world.h.app.services.switchOn.close();
    try {
      await assert.rejects(invokeBuyerBegin(purchases, request), TypeError, 'old facade must reject immediately when close starts');
    } finally {
      await closingPromise;
    }
    await assert.rejects(invokeBuyerBegin(purchases, request), TypeError, 'old facade stays refused after close finishes');

    assert.equal(serviceDispatches, 0, 'zero dispatches after close started');
    assert.equal(world.verifierCalls.length, verifierBefore, 'zero verifier calls after close started');
    assert.equal(fixture.counts().authenticatedRequests, 0, 'zero seller requests after close started');
    assert.equal(fixture.counts().firstBytes, 0, 'zero seller bytes after close started');
  } finally {
    try {
      await offHarness?.close();
    } catch (error) {
      cleanupErrors.push(error);
    } finally {
      try {
        await world?.close();
      } catch (error) {
        cleanupErrors.push(error);
      } finally {
        try {
          await fixture?.close();
        } catch (error) {
          cleanupErrors.push(error);
        } finally {
          connectorScope.close();
        }
      }
    }
  }
  if (cleanupErrors.length > 0) throw cleanupErrors[0];
});
