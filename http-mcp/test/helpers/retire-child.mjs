// Another server over the same app database, in a process of its own: it tries once to end a purchase whose fetched request is spent.
// Started by fork with the database path. `{ operationId, reads, at, dies }` answers `{ ended }`. `reads` holds the answers of the node
// and `at` is the time of the try. With `dies` the process ends at once: `inside` before the end is committed, `after` right after it.
import { createAccountService } from '../../src/accounts.mjs';
import { createOperationStore } from '../../src/operations.mjs';
import { createAgreementCreateDelivery } from '../../src/portal/agreement-create-delivery.mjs';
import { createStartIntents } from '../../src/portal/start-intent.mjs';
import { createFetchedRequestCheck } from '../../src/sdk/fetched-request.mjs';
import { endRetired } from '../../src/sdk/unsent-agreement.mjs';
import { openDatabase } from '../../src/store/database.mjs';
import { createSignedLaneReader } from '../../src/wallet/signed-relay-admission.mjs';

const db = openDatabase(process.argv[2]), accounts = createAccountService({ db, builtinIssuer: 'https://test.invalid' }), signedLane = createSignedLaneReader({ db });
const ops = createOperationStore({ db, handoffSecret: 'TEST-'.repeat(8) }), starts = createStartIntents({ purchases: null, accounts });
let asked;
const die = () => { process.kill(process.pid, 'SIGKILL'); for (;;) { /* the signal ends this process */ } };
const delivery = createAgreementCreateDelivery({ db, starts, signedLane, gates: { purchasesOn: () => true, stopped: () => false, bindingCause: () => null, pathHeld: () => false,
  endRetired(purchase) {
    const ended = endRetired({ ...purchase, ops, signedLane, now: Date.now });
    if (asked.dies === 'inside') die();
    return ended;
  } } });
const journal = { entries: async () => [], withWalletLock: (_key, work) => work() };
const source = () => ({ pins: asked.reads.pins, close: async () => {}, chainReader: () => ({ findTransferAtNonce: async () => asked.reads.found }),
  readRpc: async (_path, { params: [{ message }] }) => ({ result: 200, response: asked.reads[message] }) });
const check = createFetchedRequestCheck({ delivery, journalOf: () => journal, recorderOf: () => ({ resultHistory: async () => [] }), openSource: async () => source(), stopped: () => false, now: Date.now });

process.on('message', async message => {
  asked = message;
  while (performance.timeOrigin + performance.now() < asked.at) { /* both sides start on the same moment */ }
  const ended = await check.retireFetched(asked.operationId);
  if (asked.dies === 'after') die();
  process.send({ ended });
});
process.on('disconnect', () => db.close());
