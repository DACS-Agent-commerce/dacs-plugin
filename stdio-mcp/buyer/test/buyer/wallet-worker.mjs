// Synthetic wallet intents and isolated reservation workers. No keys or network.
import {FEE_CEILING_DEM, FEE_CEILING_OS} from '../../src/write-fee.mjs';
import {contentHash,canonicalize} from '@kynesyslabs/dacs/canonical';
import {buildStorageProgramCreatePayload,storageFeeOs} from '../../dist/storage_tx.js';

import {createHash} from 'node:crypto';

import assert from 'node:assert/strict';
import {existsSync, readFileSync} from 'node:fs';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {SpendLedger} from '../../dist/spend.js';
import {createPurchaseJournal} from '../../src/journal.mjs';
import {createReservationLane} from '../../src/reservation-lane.mjs';

export const sha256=b=>createHash('sha256').update(b).digest('hex');
const DELEGATION_DOMAIN='dacs-chatgpt-plugin:seller-session-delegation:v1:';
export const DEM=1_000_000_000n;
const NETWORK_BINDING=Object.freeze({chainIdentity:'c'.repeat(64)});

/** The Start intent for `terms`, with exactly the write material the seam signs. */
export function makeIntent(terms,{data={agreement:'synthetic',jobId:'job'},maxFeeOs}={}) {
  const payee=terms.payee, seller='did:demos:agent:'+'5'.repeat(64);
  const delegationBytes=Buffer.from(DELEGATION_DOMAIN+canonicalize({version:'1',kind:'seller-session-delegation',buyer:'did:demos:agent:'+'b'.repeat(64),seller,jobId:'job'}),'utf8');
  const bundleHash='a'.repeat(64), presentationBytes=Buffer.concat([Buffer.from('dacs-bundle-presentation:v1:','utf8'),Buffer.from(bundleHash,'ascii')]);
  const agreementHash='c'.repeat(64);
  const logicalAddress='dacs:agreement:job', hash=contentHash(data), envelopeHash=sha256(canonicalize(data));
  const sizeBytes=Buffer.byteLength(JSON.stringify(data),'utf8');
  const payload=buildStorageProgramCreatePayload({deployer:'0x'+'b'.repeat(64),logicalAddress,nonce:4,data,
    contentHash:hash,envelopeHash,networkBinding:NETWORK_BINDING});
  const anchorMax=maxFeeOs ?? (BigInt(FEE_CEILING_OS)+storageFeeOs(data)).toString();
  return {listing:{listingId:terms.listingId,version:terms.version,contentHash:'d'.repeat(64),seller,anchorLocator:'stor-'+'e'.repeat(40)},
    payee,price:{...terms.price},network:'demos-testnet',rail:'pay-dem',expiresAt:terms.expiresAt,feeCeiling:FEE_CEILING_DEM,
    writes:[{kind:'delegation',payloadHash:sha256(delegationBytes),bytes:delegationBytes.toString('hex')},
      {kind:'identity-presentation',messageHash:sha256(presentationBytes),bytes:presentationBytes.toString('hex')},
      {kind:'agreement-signature',agreementHash},
      {kind:'agreement-anchor',logicalAddress,contentHash:hash,envelopeHash,sizeBytes,
        createPayloadHash:contentHash(payload),maxFeeOs:anchorMax,payload}]};
}
export const startApproval=(intent,request='fixed-text')=>({expiresAt:intent.expiresAt,request,feeCeiling:FEE_CEILING_DEM,termsHash:contentHash({intent,request,feeCeiling:FEE_CEILING_DEM})});

export const order = {purchaseId: 'purchase', priceOs: DEM, storageReserveOs: 2n * DEM};
export const step = {purchaseId: order.purchaseId, operationId: 'pay', stages: ['anchor', 'payment']};
export const move = {purchaseId: order.purchaseId, moveId: 'resume'};
export const binding = stage => ({...step, stage, reservedWriteId: stage === 'anchor' ? 'create' : 'dem-transfer:wallet:7'});
export const withheld = {code: 'purchase_budget_reconciliation_required'};
export const invalid = {code: 'purchase_reservation_invalid'};

export async function assertWithheld(lane, owner) {
  let calls = 0;
  assert.throws(() => { lane.registerStep(owner, step); calls++; }, withheld);
  for (const stage of step.stages) {
    assert.throws(() => { lane.coverage({purchaseId: step.purchaseId, stage}); calls++; }, withheld);
    await assert.rejects(lane.bindReservedWrite(owner, binding(stage)), withheld);
    assert.throws(() => { lane.egressAllowed({operationId: step.operationId, stage}); calls++; }, invalid);
  }
  assert.equal(calls, 0);
}

async function worker(dir, cut) {
  const journal = createPurchaseJournal({keystorePath: join(dir, 'wallet')});
  // A cut that starts with `next` stops a reservation that goes on the day after its first debit.
  const moving = cut.startsWith('move'), nextDay = moving || cut.startsWith('next');
  const stop = () => { process.kill(process.pid, 'SIGKILL'); };
  const hold = () => { process.send('locked'); Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0); };
  const clock = () => {
    if (cut.endsWith('ledger') && existsSync(join(dir, 'spend-ledger.json.lock'))) hold();
    return new Date(nextDay ? 86400000 : 0);
  };
  const ledger = new SpendLedger(dir, 39n * DEM, clock);
  const bytes = () => ['wallet.purchases.json', 'spend-ledger.json'].map(f => readFileSync(join(dir, f)));
  const retry = cut.endsWith('retry');
  let writes = 0, moves = 0;
  const lane = createReservationLane({clock, journal: {...journal, async updateUnderOwner(...args) {
    if (cut === 'before') stop();
    const result = await journal.updateUnderOwner(...args);
    writes++;
    if ((writes === 1 && ['intents', 'move-intents', 'next-intents'].includes(cut)) || (writes === 2 && ['link', 'next-done'].includes(cut))) stop();
    return result;
  }}, ledger: Object.assign(Object.create(ledger), {
    reserveKeyed(...args) {
      const row = ledger.reserveKeyed(...args);
      if (row.stage === cut.replace('next-', '')) stop();
      return row;
    },
    rollover(...args) {
      const row = ledger.rollover(...args);
      moves++;
      if (['move-' + row.stage, 'next-move'].includes(cut)) stop();
      return row;
    },
  })});
  await journal.withLock(async owner => {
    if (cut === 'wallet') hold();
    if (cut === 'busy') return;
    if (!retry) return moving ? lane.rolloverIfDue(owner, move) : lane.reserveForPurchase(owner, order);
    const complete = cut === 'move-payment-retry';
    const before = bytes();
    if (!complete) await assertWithheld(lane, owner);
    else lane.coverage(binding('payment'));
    if (moving) {
      const other = {...move, moveId: 'different'};
      if (!complete) await assert.rejects(lane.rolloverIfDue(owner, other), withheld);
      assert.deepEqual(bytes(), before);
      for (let i = 0; i < 2; i++) await lane.rolloverIfDue(owner, complete ? other : move);
      assert.equal(moves, complete ? 0 : cut === 'move-anchor-retry' ? 1 : 2);
      assert.deepEqual(journal.liveView().moves.map(x => x.state), ['done', 'done']);
      for (const row of ledger.keyedAll()) assert.deepEqual(row.moves.map(x => x.id), ['resume:' + row.stage]);
    } else {
      assert.equal(ledger.spentToday(), 20n * DEM);
      await assert.rejects(lane.reserveForPurchase(owner, {...order, priceOs: 2n * DEM}), {code: 'purchase_reservation_key_conflict'});
      assert.deepEqual(bytes(), before);
      for (let i = 0; i < 2; i++) await lane.reserveForPurchase(owner, order);
      assert.deepEqual(journal.liveView().reservations.map(x => x.state), ['linked', 'linked']);
    }
    assert.equal(ledger.spentToday(), 39n * DEM);
    for (const stage of step.stages) assert.equal(lane.coverage(binding(stage)), undefined);
  });
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try { await worker(...process.argv.slice(2)); }
  catch (error) {
    if (error.code !== 'journal_locked' || process.argv[3] !== 'busy') throw error;
    process.exitCode = 23;
  }
}
