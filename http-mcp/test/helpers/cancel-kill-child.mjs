// The cancel after a restart in a server process of its own, over the app's database and wallet journal files. The process ends
// itself with SIGKILL once the payment's close is committed, before the cancel has freed the wallet.
import './lift-purchase-hold.mjs';
import { writeSync } from 'node:fs';
import { openDurableWalletJournal } from '@kynesyslabs/dacs-client/wallet/durable-journal';
const { createAccountService } = await import('../../src/accounts.mjs');
const { createOperationStore } = await import('../../src/operations.mjs');
const { createRecoveryRows } = await import('../../src/sdk/purchase-recovery.mjs');
const { createRestartCancel } = await import('../../src/sdk/restart-readback.mjs');
const { openDatabase } = await import('../../src/store/database.mjs');
const { createPaymentClose, createSignedLaneReader } = await import('../../src/wallet/signed-relay-admission.mjs');
const { recordingLogger } = await import('./relay-world.mjs');

const { path, journalPath, accountId, operationId, wallet, bindingDigest, nonce } = JSON.parse(process.argv[2]);
const now = () => Date.now(), currentBindingDigest = () => bindingDigest, db = openDatabase(path), journal = openDurableWalletJournal({ path: journalPath, mode: 'open' });
const accounts = createAccountService({ db, builtinIssuer: 'https://test.invalid', now }), ops = createOperationStore({ db, handoffSecret: 'TEST-cancel-kill-child'.repeat(2), now });
const close = createPaymentClose({ db, accounts, recovery: createRecoveryRows({ db, now }), binding: currentBindingDigest, signedLane: createSignedLaneReader({ db }), now, log: recordingLogger() });
function closePayment(input) {
  const answer = close(input);
  if (input.step === 'close' && answer === 'closed') {
    writeSync(1, 'closed\n');
    process.kill(process.pid, 'SIGKILL');
  }
  return answer;
}
const cancel = createRestartCancel({ db, ops, accounts, held: new Map([[operationId, 'recovery_readback_only']]), starts: null, journalOf: () => journal, currentBindingDigest,
  stopped: () => false, now, closePayment: () => closePayment, payerNonce: async () => nonce });
const { cancelled } = await cancel({ accountId, operationId, wallet });
writeSync(1, `${JSON.stringify({ cancelled })}\n`);
