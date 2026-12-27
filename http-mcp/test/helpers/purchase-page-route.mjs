import http from 'node:http';
import { once } from 'node:events';
import express from 'express';
import { sha256Hex } from '@kynesyslabs/dacs';
import { createCoordinateStore } from '@kynesyslabs/dacs-client';
import { createAccountService } from '../../src/accounts.mjs';
import { createOperationStore } from '../../src/operations.mjs';
import { createPortalRouter } from '../../src/portal/routes.mjs';
import { createRecoveryRows } from '../../src/sdk/purchase-recovery.mjs';
import { openDatabase } from '../../src/store/database.mjs';
import { PUBLIC_ORIGIN, recordingLogger, seedPurchase, testClock } from './relay-world.mjs';

// The page and the portal use the same saved terms, wallet link and signature step.
export async function purchasePageRoute(t, { id, terms, termsHash, status, protocol, payload, clock = testClock(Date.now()), offer = clock.now() + 60_000 }) {
  const db = openDatabase(':memory:'), { now } = clock;
  t.after(() => db.close());
  const wallet = terms.buyer.wallet, accountId = 'buyer';
  const accounts = createAccountService({ db, now });
  const operations = createOperationStore({ db, now, handoffSecret: 'fixture-handoff-'.repeat(3) });
  const token = operations.handoffTokenFor(id);
  seedPurchase(db, { operationId: id, accountId, wallet, handoffExpiresAt: offer + 60_000 });
  db.prepare('UPDATE operations SET handoff_token_hash=?, terms=?, terms_hash=?, status=?, state=?, expires_at=? WHERE id=?')
    .run(sha256Hex('dacs-handoff-hash:' + token), JSON.stringify(terms), termsHash, status, JSON.stringify({ protocol }), new Date(offer).toISOString(), id);
  createRecoveryRows({ db, now }).create({ operationId: id, accountId, wallet, accounts, currentBindingDigest: () => sha256Hex(wallet) });
  if (payload) {
    const { nonce, to, amount } = payload.content;
    createCoordinateStore({ db, now }).save({ operationId: id, kind: 'dem-transfer', network: terms.network, from: wallet,
      nonceFence: nonce - 1, expectedNonce: nonce, target: to, amountOs: amount, payload });
  }
  const purchases = {
    portalOperation: operations.getByHandoff,
    status: (account, operationId) => ({ operation: operations.get(account, operationId) }),
  };
  const router = createPortalRouter({ config: { publicOrigin: PUBLIC_ORIGIN, embeddedWallet: { writes: 'off' } },
    db, operations, accounts, purchases, logger: recordingLogger(), now });
  const server = http.createServer(express().use(router));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
  const origin = 'http://127.0.0.1:' + server.address().port, request = globalThis.fetch;
  return { token, purchases, operations, origin, fetch: (path, options) => request(origin + path, options) };
}
