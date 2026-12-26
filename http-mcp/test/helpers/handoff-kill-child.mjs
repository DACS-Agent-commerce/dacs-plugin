// One handoff request in a server process of its own: the real portal router and signed relay admission over the real SQLite
// database file. `stop` names the point where the process ends itself with SIGKILL, after it wrote that name on its output:
//
// - 'asked': the client is asked for its handoff and has saved nothing yet;
// - 'handed-out': the client's transaction is saved, and the relay capability and the payment grant are not;
// - 'answering': the grant is saved and the answer is ready, and none of it is sent.
//
// With `stop` null the process answers, writes the answer and ends. `granted: false` serves the portal without a signed
// admission, which gives a payment out without a grant.
import './lift-purchase-hold.mjs';
import { writeSync } from 'node:fs';
const client = await import('@kynesyslabs/dacs-client');
const { createAccountService } = await import('../../src/accounts.mjs');
const { createOperationStore } = await import('../../src/operations.mjs');
const { openDatabase } = await import('../../src/store/database.mjs');
const { createRelayAccess } = await import('../../src/wallet/relay-access.mjs');
const { createSignedLaneReader, createSignedRelayAdmission } = await import('../../src/wallet/signed-relay-admission.mjs');
const { emptyJournalOf } = await import('./empty-journal.mjs');
const { handoffPortal } = await import('./handoff-portal.mjs');
const { openHeldTransport } = await import('./relay-world.mjs');

const { path, order, at, stop, granted } = JSON.parse(process.argv[2]);
const now = () => at, db = openDatabase(path), held = await openHeldTransport();
const ops = createOperationStore({ db, handoffSecret: 'TEST-kill-child-secret'.repeat(2), now }), accounts = createAccountService({ db, builtinIssuer: 'https://test.invalid', now });
const relayAccess = createRelayAccess({ db, now }), signedLane = createSignedLaneReader({ db });
const signedAdmission = createSignedRelayAdmission({ db, relayAccess, accounts, delivery: { effectAuthority: () => ({ ok: false }), events: () => [] }, signedLane,
  registeredNativeTransport: held.transport, journalOf: emptyJournalOf, currentBinding: () => ({ current: false }), stopped: () => false, clientNamespace: client, feeCeilingOs: client.PAID_WRITE_FEE_CEILING_OS, now });
const endAt = (point) => () => {
  if (stop !== point) return;
  writeSync(1, `${point}\n`);
  process.kill(process.pid, 'SIGKILL');
};
const portal = await handoffPortal({ db, ops, accounts, order, now, relayAccess, ...(granted && { signedAdmission, signedTransport: held.transport }),
  asked: endAt('asked'), handedOut: endAt('handed-out'), answering: endAt('answering') });
const answer = await portal.post('handoff');
await portal.close();
await held.close();
db.close();
writeSync(1, `${JSON.stringify(answer)}\n`);
