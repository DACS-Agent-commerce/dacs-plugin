// The wallet's side of a race over one app database, in a process of its own: it binds a live Start to the stored request of a
// purchase and claims the request at a given time through the real delivery. It writes nothing else.
// Started by fork with the database path. `{ bind }` answers `{ bound }`, and `{ claimAt }` answers `{ state, bytes }`.
import { createAccountService } from '../../src/accounts.mjs';
import { createOperationStore } from '../../src/operations.mjs';
import { createAgreementCreateDelivery } from '../../src/portal/agreement-create-delivery.mjs';
import { createStartIntents } from '../../src/portal/start-intent.mjs';
import { openDatabase } from '../../src/store/database.mjs';
import { createSignedLaneReader } from '../../src/wallet/signed-relay-admission.mjs';

const db = openDatabase(process.argv[2]), accounts = createAccountService({ db, builtinIssuer: 'https://test.invalid' });
const ops = createOperationStore({ db, handoffSecret: 'TEST-'.repeat(8) }), starts = createStartIntents({ purchases: null, accounts });
const delivery = createAgreementCreateDelivery({ db, starts, signedLane: createSignedLaneReader({ db }), gates: { purchasesOn: () => true, stopped: () => false, bindingCause: () => null, pathHeld: () => false } });
let bound = null;

process.on('message', ({ bind, claimAt }) => {
  if (bind) {
    const { operationId, accountId, wallet } = bind, start = starts.issue(ops.get(accountId, operationId), wallet);
    bound = { operationId, start };
    process.send({ bound: delivery.bindStart(bound) });
    return;
  }
  while (performance.timeOrigin + performance.now() < claimAt) { /* both sides start on the same moment */ }
  const { delivery: { state }, request } = delivery.claim({ ...bound, consume: () => {}, mintRelay: () => null });
  process.send({ state, bytes: Boolean(request) });
});
process.on('disconnect', () => db.close());
