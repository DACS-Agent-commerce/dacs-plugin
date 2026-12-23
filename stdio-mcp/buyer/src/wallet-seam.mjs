import {existsSync,realpathSync,openSync,closeSync,fsyncSync,readFileSync,statSync} from 'node:fs';
import {dirname,join} from 'node:path';
import {SpendLedger} from '../../dist/spend.js';
import {demToOs,osToDem,parseOs} from '../../dist/amount.js';
import {createPurchaseJournal,createPurchaseStore} from './journal.mjs';
import {PAYEE} from './payee.mjs';

/** Refusal code for purchases that require a funded wallet. */
export const FUNDED_HOLD = 'funded_purchase_unavailable';

/** Always throw the funded purchase refusal before loading keys or signing. */
export function requireFundedPurchase() { throw Error(FUNDED_HOLD); }

/** Throw below Node 22.13 before accessing the keystore or journal. */
export function requirePurchaseRuntime(version=process.versions.node) {
  const [major,minor]=version.split('.').map(Number);
  if(major<22 || (major===22 && minor<13)) throw Error('purchase_runtime_requires_node_22_13');
}

/** Open the purchase journal and return frozen wallet actions.
 * Reject invalid settings or state. Funded operations always refuse. */
export async function createKeystoreWalletActions({config, admitTestnet, bindTestnet, fences={}, now=()=>new Date()}={}) {
  requirePurchaseRuntime(); // before state/journal/keystore reads
  config=structuredClone(config);
  if(config?.network!=='testnet' || !config.keystorePath || config.mnemonicFile
    || !config.writesEnabled || typeof admitTestnet!=='function' || (bindTestnet!==undefined && typeof bindTestnet!=='function')) throw Error('purchase_configuration_refused');
  if(!fences || typeof fences!=='object' || Array.isArray(fences)
    || (fences.beforeSignature!==undefined && typeof fences.beforeSignature!=='function')
    || (fences.beforeBroadcast!==undefined && typeof fences.beforeBroadcast!=='function')) throw Error('purchase_configuration_refused');
  const keyPath=realpathSync(config.keystorePath);
  // Permanently fence the existing entry before this wallet can be used here.
  // Removing the fence or copying a key is an operator reconciliation action.
  if(!existsSync(`${keyPath}.purchase-only`)) {
    let fence;
    try{fence=openSync(`${keyPath}.purchase-only`,'wx',0o600);}catch(error){if(error.code!=='EEXIST') throw error;}
    if(fence!==undefined)try{fsyncSync(fence);}finally{closeSync(fence);}
    const dir=openSync(dirname(keyPath),'r');try{fsyncSync(dir);}finally{closeSync(dir);}
  }
  // Canonical keystore path chooses ONE wallet-wide state domain, independently
  // of client-selected session/state directories. Use a dedicated purchase key.
  const journal=await createPurchaseJournal({keystorePath:keyPath});
  try { await journal.open(); } catch(error) {
    if(error.earlierVersion) error.message='This keystore already has a purchase journal this version cannot read. It was not changed. Move the journal and its marker aside and keep them, or use a new keystore.';
    throw error;
  }
  const store=createPurchaseStore(journal);
  const ledger=new SpendLedger(`${keyPath}.purchase-budget`,config.dailyCapOs,now);
  const calls=[];
  function stopped(){for(const dir of [config.stateDir,dirname(keyPath)]) for(const marker of ['KILL','STOP']) if(existsSync(join(dir,marker))) throw Error('Writes are stopped');}
  /** Check price, payment fee and anchor against today's remaining cap.
   * For Pay, check only the purchase's persisted reservation. */
  async function checkBudget(terms,feeCeiling,anchorCeilingOs=0n,purchaseId) {
    stopped();
    let feeOs = 0n;
    try { feeOs = parseOs(feeCeiling); } catch { /* refused below */ }
    if (feeOs <= 0n || feeOs.toString() !== feeCeiling || anchorCeilingOs < 0n) throw Error('purchase_authority_refused');
    const amount=demToOs(terms.price.amount)+feeOs+anchorCeilingOs;
    if (purchaseId !== undefined) {
      const entry=(await journal.read()).entries[purchaseId];
      if (entry) {
        if (entry.state!=='started' || entry.agreementAnchor!=='done' || entry.payment!=='approved'
          || entry.amountOs!==demToOs(terms.price.amount).toString() || entry.feeCeilingOs!==feeOs.toString()
          || entry.payee!==terms.payee || anchorCeilingOs!==0n) throw Error('purchase_reservation_invalid');
        ledger.checkReservation(entry.reservation, amount);
        return;
      }
      throw Error('purchase_reservation_invalid');
    }
    const left=ledger.remainingToday();
    if(amount>left) throw Error(`This purchase plus fees (${osToDem(amount)} DEM) exceeds today's remaining limit (${osToDem(left)} DEM)`);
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
    remainingOs:()=>ledger.remainingToday(), checkBudget, store,
    // An included buyer-side plan is never authority to sign or pay. Holding
    // before key loading also prevents confirm's signed-byte egress/redirects.
    async start(){requireFundedPurchase();},
    async purchase(){requireFundedPurchase();},
    async execute(){throw Error('purchase_only_operation_refused');}
  });
}
