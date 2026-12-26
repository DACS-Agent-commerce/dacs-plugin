/**
 * The end of a program with a real keystore, wallet lock, wallet journal and store. An open connection keeps it running until it is ended.
 * `quiet` has none, so that only the closer's own timer keeps it from ending too early.
 */
import {existsSync, writeSync} from 'node:fs';
import {once} from 'node:events';
import {connect, createServer} from 'node:net';
import {setTimeout as sleep} from 'node:timers/promises';
import {mock} from 'node:test';
import {openDurableWalletJournal} from '@kynesyslabs/dacs-client/wallet/durable-journal';
import {createCloser, PURCHASE_CLOSE_DRAIN_MS} from '../../src/composition-close.mjs';
import {createPurchaseJournal} from '../../src/journal.mjs';
import {openStore} from './store-fixture.mjs';

const [, , dir, stuck] = process.argv, keystorePath = dir + '/keystore', lock = keystorePath + '.purchase-lock', order = [];
const journal = createPurchaseJournal({keystorePath});
await journal.open();
const store = await openStore(journal, keystorePath), wallet = openDurableWalletJournal({path: dir + '/wallet.sqlite', mode: 'create'});
const server = createServer(() => {});
if (stuck !== 'quiet' && stuck !== 'clean') {
  const accepted = once(server, 'connection');
  await once(server.listen(0, '127.0.0.1'), 'listening');
  connect(server.address().port, '127.0.0.1');
  await accepted;
}
// Only the wait for the passes is shortened. The limit of a part and the end of the program are the ones that ship.
const closer = createCloser({delay: (ms, signal) => sleep(ms / 50, undefined, {signal}), exit: code => process.exit(code)}), noop = () => {};
const pages = {part: () => new Promise(resolve => server.close(resolve)), quiet: () => new Promise(() => {}), step: noop, clean: noop};
const closes = {guard: noop, page: pages[stuck], transportOwner: noop, listingSource: noop,
  durableJournal: () => wallet.close(), purchaseJournal: noop, store: async () => {
    await store.close();
    // Advance only the exit timer for the step that holds the wallet lock.
    if (stuck === 'step') mock.timers.enable({apis: ['setTimeout', 'Date']});
  }};
for (const [name, close] of Object.entries(closes)) closer.own(name, () => { order.push(name); return close(); });
if (stuck === 'step') await new Promise(entered => {
  // A send without an answer, under the wallet lock and the lane of the wallet journal.
  const work = journal.withLock(() => wallet.withWalletLock('lane', () => { entered(); return new Promise(() => {}); }));
  closer.enterPass();
  closer.trackStep({close() { order.push('step'); return work; }});
});
const isWalletClosed = () => { try { wallet.inspectLocks(); return false; } catch (error) { return error.code === 'journal-closed'; } };
const started = performance.now();
let report, reportedAt;
process.on('exit', () => writeSync(1, JSON.stringify({...report, order, isStoreOpen: store.db.isOpen, isWalletClosed: isWalletClosed(), isLocked: existsSync(lock),
  lockWait: stuck === 'step' ? Date.now() - reportedAt : undefined, took: performance.now() - started})));
closer.close().then(() => { report = {code: null, closedAfter: performance.now() - started}; }, ({code, details, cause}) => {
  reportedAt = Date.now();
  report = {code, failed: details.failed, causes: (cause.errors ?? [cause]).map(error => error.code), closedAfter: performance.now() - started};
  if (stuck === 'step') {
    mock.timers.tick(PURCHASE_CLOSE_DRAIN_MS - 1);
    mock.timers.tick(1);
  }
});
