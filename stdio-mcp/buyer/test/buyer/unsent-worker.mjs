// A child that releases one unsent Start on the real lane and stops at the chosen cut: killed right after the
// paired intent write (`intents`), after the first or second ledger settlement (`anchor`, `both`), or ending
// normally when the completion's directory sync fails after its rename (`uncertain`).
// Arguments: <state dir> <cut> <request JSON>. The proof comes from <state dir>/start-proof.json.
import * as fs from 'node:fs';
import {join} from 'node:path';
import {SpendLedger} from '../../../dist/spend.js';
import {createPurchaseJournal} from '../../src/journal.mjs';
import {createReservationLane} from '../../src/reservation-lane.mjs';

const [dir, cut, request] = process.argv.slice(2);
const directory = fs.realpathSync(dir);
const kill = () => process.kill(process.pid, 'SIGKILL');
let failDirectorySync = false;
const directories = new Set();
const fsImpl = {...fs,
  openSync(path, ...rest) {
    const fd = fs.openSync(path, ...rest);
    if (path === directory) directories.add(fd); else directories.delete(fd);
    return fd;
  },
  fsyncSync(fd) {
    if (failDirectorySync && directories.has(fd)) throw Object.assign(Error('directory sync failed'), {code: 'EIO'});
    return fs.fsyncSync(fd);
  },
};

const clock = () => new Date(0);
const ledger = new SpendLedger(dir, 100n * 1_000_000_000n, clock);
let settles = 0;
const counted = Object.assign(Object.create(ledger), {
  settle(...args) {
    const record = ledger.settle(...args);
    settles++;
    if ((cut === 'anchor' && settles === 1) || (cut === 'both' && settles === 2)) kill();
    if (cut === 'uncertain' && settles === 2) failDirectorySync = true;
    return record;
  },
});
const journal = createPurchaseJournal({keystorePath: join(dir, 'wallet'), fsImpl});
const wrapped = {...journal, async updateUnderOwner(owner, mutator) {
  const result = await journal.updateUnderOwner(owner, mutator);
  if (cut === 'intents') kill();
  return result;
}};
const lane = createReservationLane({ledger: counted, journal: wrapped, clock,
  readUnsentStart: () => JSON.parse(fs.readFileSync(join(dir, 'start-proof.json'), 'utf8'))});

try {
  await journal.withLock(owner => lane.releaseUnsentStart(owner, JSON.parse(request)));
  console.error('the release finished without reaching its cut');
  process.exitCode = 2;
} catch (error) {
  if (error.code === 'purchase_journal_commit_uncertain') process.exitCode = 0;
  else { console.error(error); process.exitCode = 1; }
}
