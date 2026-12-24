// Real child process for testing a crash between Transaction 1 (the client's payment handoff commit) and Transaction 2
// (the route's relay capability and payment grant commit). Uses the real portal router and signed relay admission over the
// real SQLite database file, commits Transaction 1 through prepareHandoff, signals stdout, and immediately kills itself with
// SIGKILL before Transaction 2 starts.
import './lift-purchase-hold.mjs';
import http from 'node:http';
import express from 'express';
const client = await import('@kynesyslabs/dacs-client');
const { createAccountService } = await import('../../src/accounts.mjs');
const { createOperationStore } = await import('../../src/operations.mjs');
const { createPortalRouter } = await import('../../src/portal/routes.mjs');
const { openDatabase, transaction } = await import('../../src/store/database.mjs');
const { createRelayAccess } = await import('../../src/wallet/relay-access.mjs');
const { createSignedLaneReader, createSignedRelayAdmission } = await import('../../src/wallet/signed-relay-admission.mjs');
const { PUBLIC_ORIGIN, openHeldTransport, recordingLogger } = await import('./relay-world.mjs');

const [, , dbPath, operationId, token, payloadJson, nonceFenceText, expectedNonceText, nowText] = process.argv;
const now = () => Number(nowText);
const db = openDatabase(dbPath);
const ops = createOperationStore({ db, handoffSecret: 'TEST-kill-child-secret'.repeat(2), now });
const accounts = createAccountService({ db, builtinIssuer: 'https://test.invalid', now });
const coordinates = client.createCoordinateStore({ db, now });
const relayAccess = createRelayAccess({ db, now });
const signedLane = createSignedLaneReader({ db });
const held = await openHeldTransport();
const signedTransport = held.transport;
const realAdmission = createSignedRelayAdmission({
  db, relayAccess, accounts,
  delivery: { effectAuthority: () => ({ ok: false }), events: () => [] },
  signedLane, registeredNativeTransport: signedTransport,
  currentBinding: () => ({ current: false }), stopped: () => false,
  clientNamespace: client, feeCeilingOs: client.PAID_WRITE_FEE_CEILING_OS, now,
});

const payload = JSON.parse(payloadJson);
const nonceFence = Number(nonceFenceText);
const expectedNonce = Number(expectedNonceText);

const purchases = {
  portalOperation: (id, tok) => {
    if (id !== operationId || tok !== token) throw Object.assign(new Error('not found'), { code: 'not_found' });
    return ops.get(db.prepare('SELECT account_id FROM operations WHERE id=?').get(id).account_id, id);
  },
  portalEvidence: () => ({ protocol: { nativePayment: 'native-dem-once-after-public-agreement-and-fixture-commitment' } }),
  status: (accountId, id) => ({ operation: ops.get(accountId, id), history: ops.history(id) }),
  async prepareHandoff({ operationId: id }) {
    const row = db.prepare('SELECT account_id FROM operations WHERE id=?').get(id);
    const operation = ops.get(row.account_id, id);
    const { terms } = operation;
    // Transaction 1: commits coordinates, payment_handoff status and payment_handoff event, as the client does.
    transaction(db, () => {
      const saved = coordinates.save({
        operationId: id, kind: 'dem-transfer', network: terms.network, from: terms.buyer.wallet,
        nonceFence, expectedNonce, target: terms.seller.payee, amountOs: terms.price.amountOs, payload,
      });
      ops.transition(id, operation.status, 'payment_handoff', {
        data: { nonceFence, expectedNonce, payloadHash: saved.payloadHash },
      });
    });
    return { operation: ops.get(row.account_id, id), payload };
  },
};

// Intercept right at the boundary before Transaction 2 (relay capability + grantPayment) and kill this process with SIGKILL.
const killingRelayAccess = {
  ...relayAccess,
  mint(...args) {
    process.stdout.write('committed-tx1\n');
    process.kill(process.pid, 'SIGKILL');
    return relayAccess.mint(...args);
  },
};

const app = express();
app.use(createPortalRouter({
  config: { publicOrigin: PUBLIC_ORIGIN }, db, purchases, logger: recordingLogger(),
  relayAccess: killingRelayAccess, requestAccount: async () => null, operations: ops, accounts,
  timeline: { record() {} }, nativeTransportFor: async () => { throw new Error('unused'); }, nativeProfile: {},
  signedAdmission: realAdmission, signedTransport, now,
}));

const server = http.createServer(app);
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
try {
  await fetch(`http://127.0.0.1:${server.address().port}/portal/api/purchase/${operationId}/handoff`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ token }),
  });
  process.stdout.write('unexpected-return\n');
  process.exit(2);
} finally {
  server.close();
  await held.close();
  db.close();
}
