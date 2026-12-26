// A server process of its own for one buyer's signed relay requests: the real relay router, admission and client transport over the
// app's database and wallet journal files. It writes its origin on its output and serves until its input ends. `stop` names the
// point where it ends itself with SIGKILL:
//
// - 'admitted': the wallet's request for a signature is admitted and saved, and the client's transport has not got it yet;
// - 'claimed': the client's transport has claimed the payment and made the lease, and the lease is not saved with the grant;
// - 'leased': the lease is saved, and nothing of the answer is sent.
//
// Its clock runs `behindMs` behind, so a claim that it leaves in the journal has ended by now.
import { transport } from './signed-transport-calls.mjs';
import './lift-purchase-hold.mjs';
import http from 'node:http';
import { writeSync } from 'node:fs';
import express from 'express';

const { path, journalPath, accountId, publicOrigin, stop, behindMs } = JSON.parse(process.argv[2]);
const wallClock = Date.now;
Date.now = () => wallClock() - behindMs;
const now = () => Date.now();

const client = await import('@kynesyslabs/dacs-client');
const { bindTp1Profile, TP1_APPROVED_IDENTITY_RECORD } = await import('@kynesyslabs/dacs/wire');
const { createNodeTransportOwner } = await import('@kynesyslabs/dacs-client/node-wallet');
const { openDurableWalletJournal } = await import('@kynesyslabs/dacs-client/wallet/durable-journal');
const { createAccountService } = await import('../../src/accounts.mjs');
const { createOperationStore } = await import('../../src/operations.mjs');
const { createWalletRpcRouter } = await import('../../src/portal/wallet-rpc.mjs');
const { openDatabase } = await import('../../src/store/database.mjs');
const { createRelayAccess } = await import('../../src/wallet/relay-access.mjs');
const { createSignedLaneReader, createSignedRelayAdmission } = await import('../../src/wallet/signed-relay-admission.mjs');
const { recordingLogger } = await import('./relay-world.mjs');
const { signedNode } = await import('./signed-relay-world.mjs');

const db = openDatabase(path), journal = openDurableWalletJournal({ path: journalPath, mode: 'open' });
const accounts = createAccountService({ db, builtinIssuer: 'https://test.invalid', now }), relayAccess = createRelayAccess({ db, now });
const operations = createOperationStore({ db, handoffSecret: 'TEST-relay-kill-child'.repeat(2), now });
const owner = createNodeTransportOwner({ endpoint: 'https://node.test/', transportAuthority: 'relay-kill-child', fetchImpl: signedNode().fetch }), local = owner.currentLocal();
const binding = await bindTp1Profile({ record: TP1_APPROVED_IDENTITY_RECORD, local,
  readAuthority: async () => ({ local, chainIdentity: TP1_APPROVED_IDENTITY_RECORD.chainIdentity, provenance: 'relay-kill-child', sessionId: null, participants: [] }) });
const feeCeilingOs = client.PAID_WRITE_FEE_CEILING_OS, stopped = () => false;
const { nativeTransport } = await client.createKeylessSignedRelayTransport({ admission: { binding, currentLocal: owner.currentLocal }, owner, journal, stopped, feeCeilingOs });
const admission = createSignedRelayAdmission({ db, relayAccess, accounts, delivery: { effectAuthority: () => ({ ok: false }), events: () => [] }, signedLane: createSignedLaneReader({ db }),
  registeredNativeTransport: nativeTransport, journalOf: () => journal, currentBinding: () => ({ current: true, binding }), stopped, clientNamespace: client, feeCeilingOs, now });
const endAt = (point) => {
  if (stop !== point) return;
  writeSync(1, `${point}\n`);
  process.kill(process.pid, 'SIGKILL');
};
const signedAdmission = Object.create(admission, { recordLease: { value(input) {
  endAt('claimed');
  admission.recordLease(input);
  endAt('leased');
} } });
transport.gate = async (phase) => { if (phase === 'signature') endAt('admitted'); };

const server = http.createServer(express().use(createWalletRpcRouter({ config: { publicOrigin }, logger: recordingLogger(), relayAccess, requestAccount: async () => accountId,
  operations, accounts, nativeProfile: {}, nativeTransportFor: async () => { throw new Error('unused'); }, signedAdmission, signedTransport: nativeTransport, stoppedNow: stopped })));
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
writeSync(1, `http://127.0.0.1:${server.address().port}\n`);
process.stdin.resume();
process.stdin.on('end', () => process.exit(0));
