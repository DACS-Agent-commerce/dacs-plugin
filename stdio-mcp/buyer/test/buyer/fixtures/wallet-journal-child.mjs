import {openDurableWalletJournal} from '@kynesyslabs/dacs-client/wallet/durable-journal';
import {createPurchaseJournal, readWalletJournalIdentity, recordWalletJournalIdentity} from '../../../src/journal.mjs';
import {openWalletJournal} from '../../../src/wallet-journal.mjs';
import {createKeystoreWalletActions} from '../../../src/wallet.mjs';

const [, , action, ...args] = process.argv;
const die = () => process.kill(process.pid, 'SIGKILL');

if (action === 'fence') {
  const [keystorePath, stateDir] = args;
  await createKeystoreWalletActions({stateDir, admitTestnet: () => true,
    config: {network: 'testnet', writesEnabled: true, stateDir, keystorePath, dailyCapOs: 1n},
    settlementEvidence: die});
} else if (action === 'identity') {
  const [keystorePath, path, when] = args, journal = createPurchaseJournal({keystorePath});
  await journal.open();
  await journal.withLock(owner => openWalletJournal({path, journalIdentity: readWalletJournalIdentity(journal, owner).id, async recordIdentity(id) {
    if (when === 'before') die();
    await recordWalletJournalIdentity(journal, owner, id);
    die();
  }}));
} else if (action === 'lane') {
  const [path, expectedJournalId, lane] = args;
  await openDurableWalletJournal({path, mode: 'open', expectedJournalId}).withWalletLock(lane, die);
} else {
  throw Error('unknown journal test action');
}
