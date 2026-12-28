import {realpathSync,openSync,closeSync,fsyncSync,readFileSync,statSync,unlinkSync} from 'node:fs';
import {dirname,isAbsolute} from 'node:path';
import {PAID_WRITE_FEE_CEILING_OS} from '@kynesyslabs/dacs-client';
import {SpendLedger} from '../dist/spend.js';
import {demToOs,osToDem,parseOs} from '../dist/amount.js';
import {keystoreLinked, walletInUse} from '../dist/config.js';
import {STDIO_PURCHASE_ACTIVATION} from './activation.mjs';
import {reservationParts} from './fees.mjs';
import {createGuards} from './guards.mjs';
import {createPurchaseJournal} from './journal.mjs';
import {PAYEE} from './payee.mjs';
import {isPurchaseId} from './purchase-id.mjs';
import {createReservationLane} from './reservation-lane.mjs';
import {requirePurchaseRuntime} from './runtime-floor.mjs';

export {requirePurchaseRuntime};

/** Refusal code for purchases that require a funded wallet. */
export const FUNDED_HOLD = 'funded_purchase_unavailable';
const EVIDENCE_INVALID = 'wallet_settlement_evidence_invalid';
const RESERVATION_INVALID = 'purchase_reservation_invalid';

/** An error whose message and `code` are the same short code. */
function refusal(code, details, cause) {
  return Object.assign(Error(code, cause === undefined ? undefined : {cause}), {code}, details);
}

/** Always throw the funded purchase refusal before loading keys or signing. */
export function requireFundedPurchase() { throw refusal(FUNDED_HOLD); }

/** Throw the funded purchase refusal unless the activation constant opens testnet purchases. */
export function requireFundedPurchaseGate() {
  if (STDIO_PURCHASE_ACTIVATION !== 'testnet-tp1') throw refusal(FUNDED_HOLD);
}

function syncAndClose(fd) { try{fsyncSync(fd);}finally{closeSync(fd);} }

/** Fence the keystore against the other server for good. An existing marker is left as it is. */
function writeMarker(keyPath) {
  const marker=`${keyPath}.purchase-only`, syncDirectory=()=>syncAndClose(openSync(dirname(keyPath),'r'));
  let fd;
  try{fd=openSync(marker,'wx',0o600);}catch(error){if(error.code==='EEXIST') return; throw error;}
  try {
    syncAndClose(fd);
    syncDirectory();
  } catch(error) {
    // The start fails with the sync error either way. A marker that cannot be removed keeps the keystore fenced.
    try{unlinkSync(marker); syncDirectory();}catch{ /* see above */ }
    throw error;
  }
}

/** The caller's evidence readers for this journal and ledger. They may not work yet, so none is called here. */
function readEvidence(settlementEvidence, stores) {
  let evidence;
  try{evidence=settlementEvidence(stores);}catch(cause){throw refusal(EVIDENCE_INVALID,undefined,cause);}
  if(typeof evidence?.isVerifiedEvidence!=='function' || typeof evidence.currentHistorySeq!=='function') throw refusal(EVIDENCE_INVALID);
  return evidence;
}

const STORE_METHODS=['savePurchase','getPurchase','listPurchases'], withoutStore=async()=>{throw refusal('purchase_store_unavailable');};
/** The caller's store of saved purchases, or one that refuses every call. */
function requireStore(store=Object.freeze(Object.fromEntries(STORE_METHODS.map(name=>[name,withoutStore])))) {
  if(!STORE_METHODS.every(name=>typeof store?.[name]==='function')) throw new TypeError('wallet_purchase_store_invalid');
  return store;
}

/** Refuse unless the store holds this purchase as started, anchored and approved to pay on the same terms, and the journal has an entry
 * that agrees: these are two files, so a stop between their writes can leave one of them missing or older. */
async function requireSavedPurchase(store, owner, entries, id, {priceOs, feeOs, payee}) {
  const record=isPurchaseId(id) ? await store.getPurchase(id,{owner}) : null;
  if(!record || !entries[id]) throw refusal(RESERVATION_INVALID,{field:'record'});
  const saved={state:'started', agreementAnchor:'done', payment:'approved', amountOs:String(priceOs), feeCeilingOs:String(feeOs), payee,
    reservation:id};
  const entry=Object.entries(entries[id]).filter(([field])=>Object.hasOwn(record,field));
  for(const [field,value] of [...Object.entries(saved),...entry]) if(record[field]!==value) throw refusal(RESERVATION_INVALID,{field});
}

/** Open the purchase wallet of one keystore and return its frozen actions with the lane, guards, journal and
 * ledger they share. `stateDir` must be absolute: it holds the onboarding limit, the other server's ledger and
 * the stop files. The keystore's marker is written last, still under its lock, so a failed start adds none.
 * `bindJournal(journal)` is called once, before the journal opens. The evidence, the lane, the budget check and the caller all get the object it returns.
 * `settlementEvidence({journal, ledger})` is called once and returns the lane's two evidence readers.
 * `readUnsentStart` goes to the lane as it is. `purchaseStore` becomes `store`, which the lane reads too. Rejects invalid settings or state. Start and purchase always refuse. */
export async function createKeystoreWalletActions({stateDir, config, admitTestnet, bindTestnet, fences={}, now=()=>new Date(),
  settlementEvidence, readUnsentStart, purchaseStore, stopSignal, bindJournal}={}) {
  if(typeof stateDir!=='string' || !isAbsolute(stateDir)) throw refusal('wallet_state_dir_required');
  if([settlementEvidence,readUnsentStart,bindJournal].some(option=>option!==undefined && typeof option!=='function')) throw refusal(EVIDENCE_INVALID);
  if(stopSignal!==undefined && !(stopSignal instanceof AbortSignal)) throw refusal('purchase_configuration_refused');
  const store=requireStore(purchaseStore);
  requirePurchaseRuntime(); // before state/journal/keystore reads
  config=structuredClone(config);
  if(config?.network!=='testnet' || !config.keystorePath || config.mnemonicFile
    // Compared with a missing or mistyped limit, every amount would fit.
    || typeof config.dailyCapOs!=='bigint' || config.dailyCapOs<0n
    || !config.writesEnabled || typeof admitTestnet!=='function' || (bindTestnet!==undefined && typeof bindTestnet!=='function')) throw Error('purchase_configuration_refused');
  if(!fences || typeof fences!=='object' || Array.isArray(fences)
    || (fences.beforeSignature!==undefined && typeof fences.beforeSignature!=='function')
    || (fences.beforeBroadcast!==undefined && typeof fences.beforeBroadcast!=='function')) throw Error('purchase_configuration_refused');
  const keyPath=realpathSync(config.keystorePath);
  // Canonical keystore path chooses ONE wallet-wide state domain, independently
  // of client-selected session/state directories. Use a dedicated purchase key.
  const purchaseJournal=createPurchaseJournal({keystorePath:keyPath}), journal=bindJournal ? bindJournal(purchaseJournal) : purchaseJournal;
  let ledger, guards, evidence, lane;
  const stopCheck=()=>stopSignal?.aborted || guards.stopCheck();
  function whileLocked() {
    ledger=new SpendLedger(`${keyPath}.purchase-budget`,config.dailyCapOs,now,stateDir);
    guards=createGuards({stateDir,keystorePath:config.keystorePath,startedPath:keyPath});
    if(settlementEvidence) evidence=readEvidence(settlementEvidence,{journal,ledger});
    lane=createReservationLane({ledger, journal, clock:now, stopCheck, purchaseStore:store, ...(readUnsentStart && {readUnsentStart}),
      ...(evidence && {isVerifiedEvidence:evidence.isVerifiedEvidence, currentHistorySeq:evidence.currentHistorySeq})});
    // Removing the marker or copying a key is an operator reconciliation action.
    writeMarker(keyPath);
  }
  try { await journal.open({whileLocked}); } catch(error) {
    if(error.earlierVersion) error.message=`This keystore has a purchase journal of an earlier version, which this version cannot read. Nothing was changed. Stop both servers. Check on the chain whether the last payment went out. Do not buy the same thing again until you know. Move ${keyPath}.purchases.json and ${keyPath}.purchase-initialized aside together. Include ${keyPath}.purchase-approvals.json, ${keyPath}.purchases.sqlite, ${keyPath}.purchases.sqlite-wal, ${keyPath}.purchases.sqlite-shm, ${keyPath}.wallet-journal.sqlite, ${keyPath}.wallet-journal.sqlite-wal and ${keyPath}.wallet-journal.sqlite-shm whenever present. Keep the files together. Leave ${keyPath}.purchase-only and ${keyPath}.purchase-budget in place. The purchase-only marker stops the other server from signing with this keystore. Then start this server again.`;
    if(error.code==='journal_locked') error.message=walletInUse(error.cause.path);
    if(error.code==='keystore_hard_linked') error.message=keystoreLinked(keyPath);
    if(error.code==='journal_folder_not_writable') error.message='The folder of the keystore must be writable for the wallet lock; check DEMOS_KEYSTORE.';
    throw error;
  }
  const calls=[];
  /** Reserve both writes of a saved purchase, or credit the pair it already holds. The storage reserve must be positive.
   * Without a purchase ID, only compare the price, payment fee and storage reserve with today's remaining cap.
   * Passing is no permission to pay, and neither its result nor what it reserved may become the payment's fee limit. */
  async function checkBudget(terms,feeCeiling,anchorCeilingOs=0n,purchaseId) {
    if (stopCheck()) throw refusal(FUNDED_HOLD);
    let feeOs = 0n;
    try { feeOs = parseOs(feeCeiling); } catch { /* refused below */ }
    if (feeOs <= 0n || feeOs.toString() !== feeCeiling || feeOs > BigInt(PAID_WRITE_FEE_CEILING_OS)) throw refusal('purchase_authority_refused');
    if (typeof anchorCeilingOs !== 'bigint' || anchorCeilingOs <= 0n) throw refusal('purchase_storage_reserve_required');
    const priceOs=demToOs(terms.price.amount), {payee}=terms, amount=priceOs+feeOs+anchorCeilingOs;
    if (purchaseId !== undefined) return journal.withLock(async owner => {
      const {entries, reservations}=journal.liveView();
      await requireSavedPurchase(store,owner,entries,purchaseId,{priceOs,feeOs,payee});
      if (stopCheck()) throw refusal(FUNDED_HOLD);
      const recorded=new Set(ledger.keyedAll().filter(r=>r.purchaseId===purchaseId).map(r=>r.stage));
      // A saved intent whose debit is gone gives no credit and is never debited again here.
      if (reservations.some(r=>r.purchaseId===purchaseId && ['open','linked'].includes(r.state) && !recorded.has(r.stage)))
        throw refusal('purchase_budget_reconciliation_required');
      const stages=Object.entries(reservationParts(priceOs,anchorCeilingOs));
      const missing=stages.filter(([stage])=>!recorded.has(stage)).flatMap(([,parts])=>Object.values(parts));
      ledger.checkPurchase(missing.reduce((sum,amount)=>sum+amount,0n),'purchase',undefined,purchaseId);
      await lane.reserveForPurchase(owner,{purchaseId,priceOs,storageReserveOs:anchorCeilingOs});
      for (const [stage] of stages) lane.coverage({purchaseId,stage});
    });
    const left=ledger.remainingToday();
    if(amount>left) throw Object.assign(Error(`This purchase plus fees (${osToDem(amount)} DEM) exceeds today's remaining limit (${osToDem(left)} DEM)`),
      {code:'purchase_budget_cap_exceeded'});
  }
  function buyerClaim() {
    try {
      if (statSync(keyPath).size > 65_536) throw Error();
      const address = JSON.parse(readFileSync(keyPath, 'utf8')).address;
      if (typeof address !== 'string' || !PAYEE.test(address)) throw Error();
      return `did:demos:agent:${address.slice(2)}`;
    } catch { throw Error('buyer_claim_unavailable'); }
  }
  return Object.freeze({mode:'keystore-purchase-only', calls, buyerClaim,
    remainingOs:()=>ledger.remainingToday(), checkBudget, store, lane, guards, journal, ledger, settlementEvidence:evidence,
    // An included buyer-side plan is never authority to sign or pay. Holding
    // before key loading also prevents confirm's signed-byte egress/redirects.
    async start(){requireFundedPurchase();},
    async purchase(){requireFundedPurchase();},
    async execute(){throw Error('purchase_only_operation_refused');}
  });
}
