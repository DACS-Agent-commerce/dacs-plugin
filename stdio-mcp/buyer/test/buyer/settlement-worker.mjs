// A child over the real journal, ledger and lane of one state directory. It asks the lane directly and never reconciles.
// `stop` settles the first purchase's payment. The journal's answer is held back once the open settlement row is on disk, which is
//   before the ledger call. The clock goes on by <later>. The child asks every lane call there, prints the answers and waits to be killed.
// `fresh` asks the calls that need no registered step, in a process that has seen nothing before, and ends.
// Each prints one JSON line. Arguments: <state dir> <stop|fresh> <first purchase> <second purchase> <clock in ms> [later in ms].
import {join} from 'node:path';
import {isDeepStrictEqual} from 'node:util';
import {SpendLedger} from '../../../dist/spend.js';
import {createPurchaseJournal} from '../../src/journal.mjs';
import {createReservationLane} from '../../src/reservation-lane.mjs';
import {STAGES, binding, ceiling, dem} from './settlement-fixture.mjs';
import {fullEntry} from './store-fixture.mjs';

const [dir, mode, first, second, time, later = '0'] = process.argv.slice(2);
let now = Number(time), stop;
const clock = () => new Date(now), keystorePath = join(dir, 'wallet'), journal = createPurchaseJournal({keystorePath});
const ledger = new SpendLedger(keystorePath + '.purchase-budget', 1000n * dem, clock, join(dir, 'state'));
const lane = createReservationLane({ledger, clock, stopCheck: () => false, currentHistorySeq: () => 5,
  isVerifiedEvidence: (_, bound) => isDeepStrictEqual(bound, {purchaseId: first, stage: 'payment', ...binding(first, 'payment')}),
  journal: {...journal, async updateUnderOwner(owner, mutator) {
    const result = await journal.updateUnderOwner(owner, mutator), stopped = stop;
    stop = undefined;
    await stopped?.();
    return result;
  }}});
const called = new Set();
const traced = Object.fromEntries(Object.entries(lane).map(([name, call]) => [name, (...args) => { called.add(name); return call(...args); }]));

/** What each call answers: its refusal's code, or `passes`. */
async function answers(calls) {
  const seen = {};
  for (const [name, call] of Object.entries(calls)) {
    try { await call(); seen[name] = 'passes'; } catch (error) { seen[name] = error.code ?? String(error); }
  }
  return seen;
}
/** The calls that need no registered step. The move comes first, so a purchase of yesterday is covered by the calls after it. */
function direct(owner, purchaseId) {
  const {termsHash, amountOs, payee} = fullEntry(purchaseId);
  return {
    rolloverIfDue: () => traced.rolloverIfDue(owner, {purchaseId, moveId: 'next'}),
    ...Object.fromEntries(STAGES.map(stage => [`coverage ${stage}`, () => traced.coverage({purchaseId, stage})])),
    registerStep: () => traced.registerStep(owner, {purchaseId, operationId: `another-${purchaseId}`, stages: STAGES}).release(),
    bindReservedWrite: () => traced.bindReservedWrite(owner, {purchaseId, stage: 'payment', ...binding(purchaseId, 'payment')}),
    checkBudget: () => traced.checkBudget({price: {amountOs}, seller: {payee}}, String(ceiling), 2n * dem, purchaseId, {owner, termsHash}),
  };
}
const print = report => new Promise(resolve => process.stdout.write(JSON.stringify(report) + '\n', resolve));

await journal.withLock(async owner => {
  const {operationId} = binding(first, 'payment'), egress = () => traced.egressAllowed({operationId, stage: 'payment'});
  const both = async () => ({first: await answers(direct(owner, first)), second: await answers(direct(owner, second))});
  if (mode === 'fresh') return print({...await both(), egress: (await answers({egress})).egress, called: [...called]});
  const handle = lane.registerStep(owner, {purchaseId: first, operationId, stages: STAGES});
  const registered = () => answers({...Object.fromEntries(STAGES.map(stage => [`stillCovers ${stage}`, () => handle.stillCovers(stage)])), egressAllowed: egress});
  const before = {...await both(), registered: await registered()};
  stop = async () => {
    now += Number(later);
    // The second purchase would move to the next day here. It is asked on the same day only.
    const asked = now === Number(time) ? await both() : {first: await answers(direct(owner, first))};
    await print({before, stopped: {...asked, registered: await registered()}});
    await new Promise(resolve => setTimeout(resolve, 60_000));
  };
  await lane.settleStage(owner, {purchaseId: first, stage: 'payment', settlementId: 'paid', outcome: {kind: 'executed', feeOs: dem}, historySeq: 5,
    expectedRevision: journal.liveView().revision});
});
