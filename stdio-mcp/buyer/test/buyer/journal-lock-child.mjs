import {createPurchaseJournal} from '../../src/journal.mjs';

const journal = createPurchaseJournal({keystorePath: process.argv[2]});
await journal.open();
await journal.withLock(() => new Promise(resolve => {
  process.once('message', resolve);
  process.once('disconnect', resolve);
  process.send('locked');
}));
if (process.connected) process.disconnect();
