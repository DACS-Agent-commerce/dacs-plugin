// The real wallet, journal, ledger, lane, purchase store and client service on one keystore, put together in the order a server uses:
// the evidence readers exist before the store they read is open. The chain, the seller and the Listing are scripted (purchase-world.mjs).
// `transport` stands for the wallet's sender: it signs and sends nothing, counts both, and writes the dispatch records of a write. Like the
// real wallet it files them under the ID of that write's own lease, because the passes of this package name no other. One ID covers one
// signed transaction. So the history of a purchase's ID shows a write only where a test says `named`: its pass then named the purchase.
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {existsSync, mkdirSync, readFileSync, writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {approve, client, commitAgreement, createWorld, HOUR, prepare, releaseGuard, report, transfer, wire} from './purchase-world.mjs';

// Loaded after the hooks of the purchase world, because it loads the client.
const {forwardingStore, fullEntry, purchaseId} = await import('./store-fixture.mjs');
export {HOUR, client, fullEntry, purchaseId};
export const {createReconciliation, createSettlementEvidence, SETTLEMENT_RETRY_LIMIT, withSettlementHistory} = await import('../../src/reconcile.mjs');
const {createKeystoreWalletActions} = await import('../../src/wallet-seam.mjs');
const {SpendLedger} = await import('../../dist/spend.js');
const {addBinding, addIntent, closeSlots, endClaim, keptRequest, markIssued, movedApprovals} = await import('../../src/approval-records.mjs');
const {approvalsOf, leaveRoom, paidRequest} = await import('./approval-archive-child.mjs');
const {openDurableWalletJournal, walletLaneKey} = await import('@kynesyslabs/dacs-client/wallet/durable-journal');
const {nativeWalletLaneKey} = await import('@kynesyslabs/dacs-client/wallet/effect-history');
export const {classifyDispatchHistory, withCheckedOperationHistory} = await import('@kynesyslabs/dacs-client/wallet/effect-history');

export const dem = 1_000_000_000n, ceiling = 18n * dem, STORAGE = 2n * dem, PRICE = 1_500_000_000n;
export const STAGES = ['anchor', 'payment'];
export const code = value => ({code: value});
export const incomplete = step => ({code: 'purchase_reconciliation_incomplete', message: 'purchase_reconciliation_incomplete', step});
const sha = text => createHash('sha256').update(text).digest('hex');
/** The states each part of a send leaves in the wallet's history, in order. Relay and broadcast share the dispatch records. */
export const SENT = [['p1', 'signed'], ['p2', 'confirm-started'], ['p2', 'confirm-acknowledged'], ['p3', 'dispatch-started'], ['p3', 'dispatch-acknowledged']];
export const CONFIRM_REFUSED = [['p1', 'signed'], ['p2', 'confirm-started'], ['p2', 'confirm-withheld']];
export const DISPATCH_WITHHELD = [['p1', 'signed'], ['p2', 'dispatch-started'], ['p2', 'dispatch-withheld']];

/** Opens one world. `w.answer(id, stage)` replaces the client's passive read, `w.effects(id, stage, work)` its checked wallet history. */
export async function world(t, {cap = 500n, nonceSlotProof} = {}) {
  const w = await createWorld(t, nonceSlotProof ? {config: {nonceSlotProof}} : {});
  // No test runs across midnight by accident.
  if (new Date().getUTCHours() >= 22) w.clock.offset = 3 * HOUR;
  const laneKey = nativeWalletLaneKey(wire.TP1_APPROVED_IDENTITY_RECORD, w.wallet.address), now = () => new Date(w.clock.now());
  const ledgerFile = `${w.keystoreRealPath}.purchase-budget/spend-ledger.json`, journalFile = `${w.keystoreRealPath}.purchases.json`;
  const transport = {signatures: 0, broadcasts: 0};
  Object.assign(w, {transport, seen: [], laneKey, ledgerFile, journalFile, answer: null, effects: null, unsent: null,
    ports: {
      operation: id => w.readers.operation(id),
      history: id => w.readers.history(id),
      withEffectHistory(id, stage, work) { w.seen.push(['effects', id, stage]); return (w.effects ?? w.checked)(id, stage, work); },
      passiveVerification(id, stage) {
        w.seen.push(['passive', id, stage]);
        return w.answer ? w.answer(id, stage) : client.verifyDealPassive({service: w.service, accountId: w.accountId, operationId: id, stage});
      },
    },
    /** The client's own checked history of the wallet lane. */
    checked: (id, stage, work) => withCheckedOperationHistory({journal: w.walletJournal, lane: laneKey, operationId: id}, work),
    stateDir(name) {
      const dir = join(w.dir, name);
      if (!existsSync(dir)) { mkdirSync(dir); new SpendLedger(dir, cap * dem, now).setUserLimit(cap * dem); }
      return dir;
    },
    /** Starts the process again on the same keystore, from the state directory `name`. */
    async start(name = 'state', extra = {}) {
      w.close();
      const forwarding = forwardingStore(), stateDir = w.stateDir(name);
      // `wallet` is the buyer's key in the purchase world, so the wallet of this server is `actions`.
      w.actions = await createKeystoreWalletActions({stateDir, now, config: {network: 'testnet', writesEnabled: true, stateDir, keystorePath: w.keystorePath, dailyCapOs: cap * dem},
        admitTestnet: () => { throw Error('admission'); }, readUnsentStart: (owner, id) => w.unsent?.(id), purchaseStore: forwarding.store,
        settlementEvidence: stores => createSettlementEvidence({readers: w.ports, ...stores})});
      const {journal, ledger, settlementEvidence} = w.actions;
      Object.assign(w, {journal, ledger, evidence: settlementEvidence, lanes: {...w.actions.lane, ...extra.lane?.(w.actions.lane)}, seen: []});
      await w.open();
      forwarding.bind(w.store.savedPurchases);
      w.reconciliation = createReconciliation({journal, ledger, lane: w.lanes, readers: w.ports, settlementEvidence, clock: w.clock});
      return w;
    },
    locked: work => w.journal.withLock(work),
    run: (...scope) => w.locked(owner => w.reconciliation.run(owner, ...scope)),
    gate: (...id) => { try { return w.reconciliation.requireReconciled(...id) ?? 'open'; } catch (error) { assert.deepEqual({...error, message: error.message}, incomplete(error.step)); return error.step; } },
    saved: () => JSON.parse(readFileSync(journalFile, 'utf8')),
    entry: id => w.saved().entries[id],
    bytes: () => [ledgerFile, journalFile].map(path => existsSync(path) ? readFileSync(path, 'utf8') : null),
    spent: () => Object.values(JSON.parse(readFileSync(ledgerFile, 'utf8')).days).reduce((sum, day) => sum + BigInt(day), 0n),
    charged: (id, stage) => { const {priceOs, networkFeeOs, storageFeeOs} = w.record(id, stage).remaining; return priceOs + networkFeeOs + storageFeeOs; },
    record: (id, stage) => w.ledger.keyed(JSON.stringify([id, stage])),
    intents: id => (w.saved().settlementIntents ?? []).filter(row => row.purchaseId === id),
    edit: change => w.locked(owner => w.journal.updateUnderOwner(owner, change)),
    clientRows: id => JSON.stringify([w.readers.operation(id), w.readers.history(id), w.store.coordinates.get(id) ?? null]),
    /** Writes the wallet's dispatch records of one artifact, as its effect boundary does, under its lease's ID or, if `named`, the purchase's. */
    async records(id, stage, states, {artifact = 'one', named = false} = {}) {
      const artifactHash = sha(`${id} ${stage} ${artifact}`), operationId = named ? id : sha(`lease ${artifactHash}`).slice(0, 32);
      for (const [passId, state] of states) {
        const record = {lane: laneKey, artifactHash, passId, state, operationId, kind: stage === 'anchor' ? 'create' : 'native', paidWrite: true};
        const key = `eb/${encodeURIComponent(laneKey)}/${artifactHash}/${encodeURIComponent(passId)}/${encodeURIComponent(state)}`;
        await w.walletJournal.withOwnedOrAcquiredLane(laneKey, () => w.walletJournal.appendUnderLock(laneKey, key, record));
        if (state === 'signed') transport.signatures++;
        if (state === 'dispatch-started') transport.broadcasts++;
      }
    },
    /** Puts back the copy of the wallet's journal that this call makes: every record written after it is gone. The checked history reads the copy. */
    olderWalletJournal() {
      const path = join(w.dir, 'older.sqlite'), db = new DatabaseSync(join(w.dir, 'wallet.sqlite'));
      try { db.exec(`VACUUM INTO '${path}'`); } finally { db.close(); }
      return () => { const older = openDurableWalletJournal({path, mode: 'open'}); t.after(() => older.close()); w.walletJournal = older; };
    },
    /**
     * What the client saves before a CREATE leaves: its intent, then, directly before the handoff, the claim that is never taken back.
     * With 'unclaimed' only the intent is saved, as after a stop between the two.
     */
    keepIntent({id, status, terms: {protocol: {jobId}}}, upTo) {
      const intent = {jobId, writer: w.wallet.address, logicalAddress: `dacs3:agreement:${jobId}`, receiptContentHash: sha(`agreement ${id}`), artifact: {jobId}};
      for (const [members, event] of [[{walletAnchor: intent}, 'protocol_wallet_anchor_intent'], [{walletAnchorClaimed: true}, 'protocol_wallet_anchor_claimed']].slice(0, upTo === 'unclaimed' ? 1 : 2))
        w.ops().transition(id, status, status, {state: {protocol: {...w.readers.operation(id).state.protocol, ...members}}, event, data: {logicalAddress: intent.logicalAddress}});
      return w.readers.operation(id);
    },
    /** The client drops the intent. A claimed one goes only on proof that its request was never fetched, and the claim's mark stays. */
    dropIntent(id) {
      const {status, state: {protocol}} = w.readers.operation(id), {logicalAddress, receiptContentHash: agreementHash} = protocol.walletAnchor;
      w.ops().transition(id, status, status, {state: {protocol: {...protocol, walletAnchor: null}}, event: 'protocol_wallet_anchor_not_issued',
        data: {logicalAddress, agreementHash, reason: protocol.walletAnchorClaimed ? 'request-not-fetched' : 'handoff-not-issued'}});
    },
    /**
     * The journal's own record of the CREATE, made by the shipped transitions up to `last`: 'approved', 'claimed', 'unsent', 'issued', 'closed' or 'archived'.
     * 'stateless' is a claim whose record names no state. The journal reads it as issued, and no transition writes it.
     * The approval guard archives a purchase only after its stages were released, so 'archived' stands for a ledger put back from a copy.
     */
    async keepSlot(id, last) {
      const CLAIMS = ['claimed', 'unsent'], slot = '1:anchor-create', selector = {purchaseId: id, slot}, change = transition => w.locked(owner => w.journal.updateApprovals(owner, transition));
      await change(section => addIntent(addBinding(section, {purchaseId: id, approval: 1, binding: approvalsOf(id).approval1}), {...selector, kept: keptRequest(paidRequest(id, 'anchor-create'))}));
      if (last !== 'approved') await change(section => markIssued(section, {...selector, ...(CLAIMS.includes(last) && {writeState: 'claimed'})}));
      if (last === 'unsent') await change(section => endClaim(section, {...selector, writeState: last}));
      if (last === 'stateless') {
        const document = w.saved();
        delete document.useIntents[id][slot].writeState;
        writeFileSync(journalFile, JSON.stringify(document));
      }
      if (last === 'closed' || last === 'archived') await change(section => closeSlots(section, {purchaseId: id, approval: 1, closedRevision: w.saved().revision + 1}));
      if (last !== 'archived') return;
      const {text, members} = movedApprovals(w.saved(), {moved: {}}, [id]);
      writeFileSync(`${w.keystoreRealPath}.purchase-approvals.json`, text);
      await w.edit(document => { Object.assign(document, members); });
    },
    nonceOf: id => w.store.coordinates.get(id)?.expectedNonce ?? w.native.state.nonce + 1,
    binding: (id, stage, nonce = w.nonceOf(id)) => ({purchaseId: id, operationId: id, stage,
      reservedWriteId: stage === 'anchor' ? sha(`anchor ${id}`) : `dem-transfer:${w.wallet.address}:${nonce}`}),
    bind: (id, stage, nonce) => w.locked(owner => w.lanes.bindReservedWrite(owner, w.binding(id, stage, nonce))),
    /** Pay's own entry of the wallet: the lookup of the saved purchase, the budget and the reservation. */
    payEntry: id => w.actions.checkBudget({price: {amount: '1.5'}, payee: w.readers.operation(id).terms.seller.payee}, client.PAID_WRITE_FEE_CEILING_OS, STORAGE, id),
    /**
     * A purchase after Start: committed by the seller unless `committed` is false, saved in both files, both stages reserved, the anchor bound.
     * With the records `anchor` its CREATE was handed over, so the client keeps its claimed `intent` and the journal its claimed `slot`.
     * The intent 'unclaimed' stands for a CREATE that was not handed over yet.
     */
    async buy(key, {anchor = [], named = false, intent = anchor.length > 0, bindAnchor = true, committed = true,
      // A committed Start whose caller binds the client's own write ID has already closed Approval 1.
      slot = anchor.length > 0 ? (committed && !bindAnchor ? 'closed' : 'issued') : null} = {}) {
      let operation = await prepare(w, key);
      const {id} = operation;
      if (intent) operation = w.keepIntent(operation, intent);
      if (committed) ({operation} = await commitAgreement(w, operation));
      await w.locked(async owner => {
        const {entries} = await w.journal.updateUnderOwner(owner, document => {
          document.entries[id] = fullEntry(id, {payee: operation.terms.seller.payee, amountOs: String(PRICE), feeCeilingOs: client.PAID_WRITE_FEE_CEILING_OS});
          if (!Object.values(document.entries).some(({payment}) => payment === 'issued')) document.active = id;
        });
        await w.store.savedPurchases.savePurchase(id, entries[id], {owner});
      });
      await w.payEntry(id);
      if (bindAnchor) await w.bind(id, 'anchor');
      if (slot) await w.keepSlot(id, slot);
      if (anchor.length) await w.records(id, 'anchor', anchor, {named});
      return id;
    },
    /** Fills the journal until only what the issued payment of `id` still needs fits. */
    fill: id => w.locked(owner => leaveRoom(w.journal, owner, id, {bound: 'file'})),
    setPayment: (id, payment) => w.edit(document => { document.entries[id].payment = payment; if (payment === 'issued') document.active = id; }),
    /** Pay: the buyer's approval, the binding, the `issued` mark, the wallet's records and the reported hash. Nothing is read back yet. */
    async pay(id, {states = SENT, issued = true, guard = true, reported = guard} = {}) {
      // Setup: the client pays only the purchase whose Agreement the wallet made last, so its lane record names this one.
      const {signedProjection: {hash: created, content}} = w.readers.operation(id).state.protocol.agreement, lane = walletLaneKey(w.lane);
      await w.walletJournal.withWalletLock(lane, () => w.walletJournal.put(lane, {stage: 'broadcast-accepted', hash: created, nonce: content.nonce,
        signedTransaction: {hash: created, content}}));
      await approve(w, id);
      await w.bind(id, 'payment');
      if (issued) await w.setPayment(id, 'issued');
      if (states.length) await w.records(id, 'payment', states);
      if (guard) await releaseGuard(w, id);
      if (!reported) return null;
      const hash = 'f'.repeat(24) + sha(id).slice(0, 40);
      await report(w, id, hash);
      return hash;
    },
    /** The chain now shows the purchase's own transfer, and the client reads it as verified. */
    async land(id, hash) {
      const made = transfer(w, id, {observation: {sourceDisposition: 'included'}, content: {to: w.readers.operation(id).terms.seller.payee, amount: String(PRICE)}}), {observation, body} = w.native.state.transfers.get(made);
      w.native.state.transfers.set(hash, {observation: {...observation, txHash: hash}, body: {...body, hash}});
    },
    verified: id => ({status: 'verified', stage: 'payment', operationId: id, evidence: {txHash: 'a'.repeat(64), nonce: w.nonceOf(id), chainIdentity: 'b'.repeat(64)}}),
    unused: id => ({status: 'unused', stage: 'payment', operationId: id, evidence: {reservedNonce: w.nonceOf(id), consumingTxHash: 'c'.repeat(64), chainIdentity: 'b'.repeat(64)}}),
    unavailable: id => ({status: 'unavailable', stage: 'payment', operationId: id}),
  });
  return w.start();
}

/** Makes the durable `cancelled` row the client writes when it ends a purchase. Setup for states its own cancel does not reach here. */
export const endCancelled = (w, id) => w.ops().transition(id, w.readers.operation(id).status, 'cancelled', {data: {reason: 'setup'}});
/** Opens the evidence scope of one stage and hands `work` the callback object of the wrapped history. */
export const inScope = (w, id, stage, work) => w.locked(owner => withSettlementHistory(w.evidence, owner, id, stage, history => work(history, owner)));
