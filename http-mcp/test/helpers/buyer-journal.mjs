import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import * as client from '@kynesyslabs/dacs-client';
import { createPurchaseWalletBridge } from '@kynesyslabs/dacs-client/purchase/wallet-bridge';
import { createApp } from '../../src/app.mjs';
import { loadConfig } from '../../src/config.mjs';
import { purchasePathHeld } from '../../src/sdk/purchase-hold.mjs';
import { createLogger } from '../../src/util/log.mjs';
import { LISTING, SELLER, fixtureVerifier } from './admitted-session.mjs';
import { NODE_ORIGIN, switchedOn, tp1Node } from './switch-on-world.mjs';

export const wallet = '0x' + '1'.repeat(64);
export async function openServer(dataDir, { namespace = client, nodeWalletNamespace, beforeProtocol, node = tp1Node() } = {}) {
  const config = switchedOn()(loadConfig({ DACS_DATA_DIR: dataDir, DACS_PUBLIC_ORIGIN: 'https://app.example.test',
    DACS_OAUTH_COOKIE_KEYS: randomBytes(32).toString('hex'), DACS_CHAIN_RPC_URL: NODE_ORIGIN }));
  const sessions = [], writes = [], bridges = [], walletRequests = [];
  const purchaseClientNamespace = { ...namespace, createProtocolPurchases(options) {
    if (options.passiveOnly) return namespace.createProtocolPurchases(options);
    beforeProtocol?.(options);
    const protocol = namespace.createProtocolPurchases(options);
    sessions.push({ protocol, binding: options.admission.binding, journal: options.dacsProtocol.walletAgreement.journal });
    return protocol;
  } };
  const app = await createApp({ config, purchaseClientNamespace, nodeWalletNamespace, listingVerifierFactory: () => fixtureVerifier(),
    logger: createLogger({ level: 'debug', sink() {} }),
    walletBridgeNamespace: { createPurchaseWalletBridge({ walletFactory }) {
      bridges.push('bridge');
      return createPurchaseWalletBridge({ walletFactory: () => ({ ...walletFactory(), requestWallet() {
        walletRequests.push('signature');
        assert.fail('unexpected wallet request');
      } }) });
    } },
    fetchImpl(input, init) {
      const message = JSON.parse(init.body).params[0].message;
      if (message === 'getAddressNonce' || message === 'searchStoragePrograms') {
        return Response.json({ result: 200, response: message === 'getAddressNonce' ? 0 : [], require_reply: false, extra: null });
      }
      if (!['getBlockByNumber', 'getNetworkInfo', 'getNetworkParameters', 'getAddressInfo'].includes(message)) writes.push(message);
      return node.fetch(input, init);
    } });
  const { accounts, purchases, ops, switchOn } = app.services;
  function link(address) {
    return accounts.loginWithWallet({ address, challengeId: 'fixture-' + address }).id;
  }
  async function prepare(accountId, address, key) {
    const result = await purchases.prepare({ accountId, walletAddress: address, idempotencyKey: key,
      listingId: LISTING.listingId, version: LISTING.listingVersion, seller: SELLER.claim, protocol: client.OFFLINE_AGREEMENT_MODE });
    return result.operation;
  }
  async function reopen(id) {
    const { readPurchase } = switchOn.createSwitchOnEvidencePorts({ journal: app.services.clientJournal });
    const operation = readPurchase(id, ops.handoffTokenFor(id));
    const binding = await switchOn.admittedBindingFor(operation);
    assert.ok(binding);
    return sessions.find(session => session.binding === binding);
  }
  async function close() {
    await app.close();
    assert.equal(purchasePathHeld(), true);
    assert.deepEqual(walletRequests, []);
    assert.deepEqual(bridges, []);
    assert.deepEqual(writes, []);
  }
  return { ...app, sessions, link, prepare, reopen, close };
}
