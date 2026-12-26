import assert from 'node:assert/strict';
import {writeFileSync} from 'node:fs';
import {pathToFileURL} from 'node:url';

const [mode, file] = process.argv.slice(2);
if (mode === 'load') {
  await import(pathToFileURL(file).href);
} else if (mode === 'imports') {
  await import('dacs-stdio-offline-buyer/src/activation.mjs');
  await import('dacs-stdio-offline-buyer/src/guards.mjs');
  await import('dacs-stdio-offline-buyer/src/fees.mjs');
} else {
  assert.equal(mode, 'reserve');
  const {createPurchaseJournal} = await import('dacs-stdio-offline-buyer/src/journal.mjs');
  const {createReservationLane} = await import('dacs-stdio-offline-buyer/src/reservation-lane.mjs');
  writeFileSync('wallet', 'fixture');
  const journal = createPurchaseJournal({keystorePath: 'wallet'});
  await journal.open();
  const records = [];
  const ledger = {keyedAll: () => records, keyed: key => records.find(r => r.key === key), check() {}, checkDebitLock() {},
    reserveKeyed(key, parts) {
      const [purchaseId, stage] = JSON.parse(key);
      const row = {key, parts, purchaseId, stage, revision: 0, moves: [], settlements: []};
      records.push(row);
      return row;
    }};
  const lane = createReservationLane({ledger, journal, clock: () => new Date(0)});
  const purchaseId = 'purchase';
  await journal.withLock(o => lane.reserveForPurchase(o, {purchaseId, priceOs: 1n, storageReserveOs: 2n}));
  assert.deepEqual(records.map(r => r.key), ['anchor', 'payment'].map(stage => JSON.stringify([purchaseId, stage])));
}
