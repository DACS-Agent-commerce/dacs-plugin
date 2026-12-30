import {isDeepStrictEqual as same} from 'node:util';
import {canonicalize, contentHash, fixedPriceAgreementLogicalAddress, logicalToStorageProgramName, sha256Hex} from '@kynesyslabs/dacs';
import {agreementRequestHash, purchaseApprovalChallengeText, readAnchorReservedWriteId} from '@kynesyslabs/dacs-client';
import {nativeWalletLaneKey, withCheckedOperationHistory} from '@kynesyslabs/dacs-client/wallet/effect-history';
import {deriveStorageAddress} from '../dist/storage_tx.js';
import {beforeKey, calledKey, purchaseRecords} from './approval-records.mjs';
import {savedApprovalSection} from './journal.mjs';

// The client also records payment_close_checked when the source never issued the transfer.
// That cancellation has no wallet recheck. Require the exact pair for the sole handoff.
function unissuedClose(history) {
  const [handoff, checked, cancelled] = history.slice(-3);
  if (handoff?.type !== 'payment_handoff' || checked?.type !== 'payment_close_checked' || cancelled?.type !== 'cancelled'
    || !cleanHistory(history) || history.slice(0, -3).some(row => ['payment_handoff', 'payment_close_checked', 'cancelled'].includes(row.type))) return false;
  const {payloadHash, nonceFence, expectedNonce} = handoff.data;
  return typeof payloadHash === 'string' && /^[a-f0-9]{64}$/.test(payloadHash)
    && Number.isSafeInteger(nonceFence) && nonceFence >= 0 && Number.isSafeInteger(expectedNonce) && expectedNonce === nonceFence + 1
    && same(checked.data, {payloadHash, nonceFence}) && same(cancelled.data, {nonceFence,
      reason: 'native payment cancelled before issue; chain nonce and source journal show nothing sent, and the source refuses this transfer'});
}

// The wallet recheck and the client's checked close identify this cancellation across restarts.
export function needsWalletProof(operation, history) {
  return operation?.status === 'cancelled' && history.some(({type, data}) => (type === 'payment_close_checked' && !unissuedClose(history))
    || (type === 'commitment_recheck_refused' && data?.stage === 'wallet-native-lane-read')
    || (type === 'cancelled' && data?.reason === reason));
}

const need = ok => { if (!ok) throw new Error('wallet_close_unproven'); };
const digest = value => sha256Hex(canonicalize(value));
const iso = value => Number.isSafeInteger(Date.parse(value)) && new Date(value).toISOString() === value;
const reason = 'native payment closed before signing; the source refuses this transfer';

/** The client claims before handoff. Bind either its single claim or the absence of one to this CREATE. */
export function unsignedOrder({id, terms, state, status}, history, slot, wallet) {
  const {bindingHash, requestHash, originalRequestHash} = slot, protocol = state.protocol;
  const claims = history.filter(row => row.type === 'protocol_wallet_anchor_claimed'), claim = claims[0]?.data;
  const address = fixedPriceAgreementLogicalAddress(terms.protocol.jobId);
  if (!wallet?.chainIdentity || terms.buyer.wallet !== wallet.wallet || terms.network !== wallet.network || terms.domain?.chainIdentity !== wallet.chainIdentity
    || protocol.agreement || protocol.walletAnchorReceipt || !history.length || !history.every(({seq}, i) => seq === i + 1)) return null;
  const neverClaimed = claims.length === 0;
  if (neverClaimed) {
    if (![undefined, false].includes(protocol.walletAnchorClaimed) || !['claimed', 'unsent'].includes(slot.writeState)
      || !cleanHistory(history) || !history.every(row => typeof row.type === 'string' && row.type)) return null;
  } else if (protocol.walletAnchorClaimed !== true || claims.length !== 1 || claim?.logicalAddress !== address) return null;
  const create = slot.closed ? null : JSON.parse(slot.originalRequest).params[0];
  const older = slot.closed && !Object.hasOwn(slot.unsigned ?? {}, 'nonce');
  const nonce = !neverClaimed ? claim.nonce : !slot.closed ? create.transaction.content.nonce
    : older ? protocol.anchorWrite?.expectedNonce : slot.unsigned.nonce;
  const clientRequestHash = slot.closed ? slot.clientRequestHash : agreementRequestHash(create);
  if (!Number.isSafeInteger(nonce) || nonce < 1 || typeof clientRequestHash !== 'string' || !/^[a-f0-9]{64}$/.test(clientRequestHash)) return null;
  const storageAddress = deriveStorageAddress(wallet.wallet, logicalToStorageProgramName(address), nonce);
  if (!neverClaimed && (claim.nativeAddress !== storageAddress || claim.requestHash !== clientRequestHash)) return null;
  if (slot.closed) {
    if (!['expired', 'cancelled', 'agreement_rejected'].includes(status) || slot.writeState !== 'unsent') return null;
  } else {
    const {from, to, nonce: number} = create.transaction.content;
    if (create.logicalAddress !== address || from !== wallet.wallet || number !== nonce || to !== storageAddress) return null;
  }
  const proof = {purchaseId: id, bindingHash, requestHash, originalRequestHash, storageAddress, ...wallet,
    ...neverClaimed && {neverClaimed, clientRequestHash, ...!older && {nonce}}};
  return slot.closed && !same(slot.unsigned, proof) ? null : {proof, claim, address, clientRequestHash};
}

function pairMatches(history, payloadHash, nonceFence) {
  const [checked, cancelled] = history.slice(-2);
  return checked?.type === 'payment_close_checked' && same(checked.data, {payloadHash, nonceFence})
    && cancelled.type === 'cancelled' && same(cancelled.data, {reason, nonceFence});
}

const cleanHistory = history => history.every(({seq, type, data}, i) => seq === i + 1 && data && typeof data === 'object' && !Array.isArray(data)
  && !['protocol_native_wallet_guard_issued', 'protocol_native_transfer_observed', 'payment_nonce_used', 'payment_uncertain',
    'broadcast_reported', 'reported_hash_replaced', 'handoff_nonce_consumed'].includes(type));

// A delegated session can expire during the client's lane recheck. Require its recorded refusal
// at or after the first saved deadline. Ending still needs the wallet check and the closing pair.
export function expiredLaneSession(operation, row) {
  if (row?.type !== 'commitment_recheck_refused' || !same(row.data, {stage: 'wallet-native-lane-read', reason: 'session_key_expired'})
    || !iso(row.at) || !operation.terms?.protocol?.sellerTransport?.delegation) return false;
  const protocol = operation.state?.protocol;
  const ends = [Date.parse(operation.terms.approvalExpiresAt), Date.parse(operation.expiresAt),
    protocol?.sessionBegin?.scope?.expiresAt, protocol?.sessionDelegation?.payload?.expiresAt];
  return ends.every(Number.isSafeInteger) && Date.parse(row.at) >= Math.min(...ends);
}

function walletRecheck(operation, history, event, ended) {
  const checks = history.slice(event.seq, ended ? -2 : undefined);
  return checks.length && checks.every(row => row.type === 'commitment_recheck_refused' && !row.data.txHash && !row.data.hashNamed
    && row.data.nonce === undefined && row.data.usedNonce === undefined) && checks.at(-1).data.stage === 'wallet-native-lane-read'
    && (['agreement_unverified', 'commitment_unverified'].includes(checks.at(-1).data.reason) || expiredLaneSession(operation, checks.at(-1)));
}

function matchesEntry(entry, {id, termsHash, terms}) {
  return entry?.agreementAnchor === 'done' && entry.state === 'started' && entry.reservation === id && entry.termsHash === termsHash
    && entry.amountOs === terms.price.amountOs && entry.payee === terms.seller.payee;
}

// A saved view can report the result of the local check. It never grants a release.
export function walletEndShown(operation, history, snapshot, archived) {
  if (operation?.status !== 'cancelled' || !cleanHistory(history)) return false;
  const {id, termsHash, state: {protocol}} = operation;
  let section;
  try { section = savedApprovalSection(snapshot, id, archived); } catch { return false; }
  const {records, slots} = purchaseRecords(section, id);
  const [event, ...more] = history.filter(row => row.type === 'payment_handoff');
  const approval = records[2], proof = slots['2:approval-proof'], payment = slots['2:payment'], entry = snapshot.entries[id];
  const intents = snapshot.settlementIntents?.filter(row => row.purchaseId === id && row.stage === 'payment' && row.state !== 'closed-refused');
  const intent = intents?.[0];
  return !!event && !more.length && walletRecheck(operation, history, event, true) && !protocol.nativePaymentLaneIssued && !protocol.payment?.txHash && !protocol.settlement?.txHash
    && /^[a-f0-9]{64}$/.test(event.data.payloadHash) && Number.isSafeInteger(event.data.nonceFence) && event.data.nonceFence >= 0
    && event.data.expectedNonce === event.data.nonceFence + 1
    && pairMatches(history, event.data.payloadHash, event.data.nonceFence)
    && termsHash === contentHash(operation.terms) && Object.hasOwn(snapshot.entries, id) && matchesEntry(entry, operation) && entry.payment === 'failed'
    && !!records[1] && approval?.closed === true && proof?.closed === true && payment?.closed === true && payment.writeState === 'approved'
    && Number.isSafeInteger(approval.closedRevision) && approval.closedRevision > 0 && approval.closedRevision <= snapshot.revision
    && /^[a-f0-9]{64}$/.test(approval.bindingHash) && proof.bindingHash === approval.bindingHash && payment.bindingHash === approval.bindingHash
    && intents?.length === 1 && intent.key === JSON.stringify([id, 'payment']) && intent.historySeq === history.length
    && intent.state === 'done' && intent.release === true && intent.settlementId === `${id}:payment:${history.length}:revoked`
    && same(intent.retained, {priceOs: '0', networkFeeOs: '0', storageFeeOs: '0'});
}

function transferOf(operation, history, coords, ended) {
  const {id, accountId, terms, state: {protocol}} = operation, payer = terms.buyer.wallet;
  const {payload, payloadHash, nonceFence, expectedNonce, network} = coords;
  const {type, from, to, amount, data, nonce, timestamp} = payload.content;
  need(coords.operationId === id && coords.kind === 'dem-transfer' && coords.from === payer && coords.target === terms.seller.payee
    && coords.amountOs === terms.price.amountOs && !coords.reportedTxHash && !coords.reportedAt && !coords.observation && !coords.verifiedAt
    && type === 'native' && from === payer && to === coords.target && payloadHash === digest(payload)
    && Number.isSafeInteger(nonceFence) && nonceFence >= 0 && Number.isSafeInteger(nonce) && nonce === expectedNonce && nonce === nonceFence + 1);
  need(!protocol.nativePaymentLaneIssued && !protocol.payment?.txHash && !protocol.settlement?.txHash
    && cleanHistory(history));
  const [event, ...more] = history.filter(row => row.type === 'payment_handoff');
  need(!more.length && event.data.payloadHash === payloadHash && event.data.nonceFence === nonceFence && event.data.expectedNonce === nonce);
  need(walletRecheck(operation, history, event, ended));
  if (ended) need(pairMatches(history, payloadHash, nonceFence));
  // The client's digest covers the normalized native content, independent of the envelope hash.
  const address = value => '0x' + value.toLowerCase().replace(/^0x/, '');
  const payloadDigest = digest({type, from: address(from), to: address(to), amount, data, nonce, timestamp});
  return {operationId: id, accountId, payer, network, chainIdentity: terms.domain.chainIdentity, payloadHash, nonceFence, payloadDigest};
}

function approved(view, section, operation, coords, saved, closed, ended, challengeId) {
  const {id, terms, termsHash} = operation, entry = view.entries[id], {records, slots} = purchaseRecords(section, id);
  const approval = records[2], proof = slots['2:approval-proof'], payment = slots['2:payment'];
  const first = JSON.parse(records[1].binding), second = JSON.parse(approval.binding), {challenge, address} = second;
  const {listingId, version, contentHash} = terms.listing;
  need(matchesEntry(entry, operation) && (entry.payment === 'approved' || (ended && entry.payment === 'failed'))
    && same(saved, {...entry, payment: 'approved'}));
  need([first, second].every(binding => binding.purchaseId === id && binding.operationId === id && binding.address === coords.from
    && binding.buyer === first.buyer && binding.seller === terms.seller.claim && binding.jobId === terms.protocol.jobId
    && same(binding.listingPin, {listingId, version, contentHash})) && second.priceOs === coords.amountOs && second.payee === coords.target);
  need(challenge.challengeId === challengeId && challenge.address === address && challenge.binding.operation === id
    && challenge.binding['terms-hash'] === termsHash && slots['1:anchor-create'].materialHashes.createPreimage === digest(operation.state.protocol.agreement.signedProjection.content.data[1]));
  need(approval.closed === closed && proof.closed === closed && payment.closed === closed && payment.writeState === 'approved'
    && (!closed || (Number.isSafeInteger(approval.closedRevision) && approval.closedRevision > 0 && approval.closedRevision <= view.revision))
    && [proof, payment].every(slot => slot.bindingHash === approval.bindingHash)
    && proof.requestHash === digest({method: 'sign', address, message: purchaseApprovalChallengeText(challenge)})
    && payment.originalRequestHash === digest({method: 'sendTransaction', params: [coords.payload]}));
  return [approval.bindingHash, proof.requestHash, payment.requestHash, payment.originalRequestHash];
}

function executedOrder(view, debit, historyLength) {
  const {purchaseId, key, settlements, parts, remaining} = debit;
  const intents = view.settlementIntents.filter(row => row.purchaseId === purchaseId && row.stage === 'anchor' && row.state !== 'closed-refused');
  const [intent] = intents, [event] = settlements;
  return debit.released === true && settlements.length === 1 && event.released === true
    && intents.length === 1 && intent.key === key && intent.state === 'done' && intent.release === true
    && Number.isSafeInteger(intent.historySeq) && intent.historySeq > 0 && intent.historySeq <= historyLength
    && event.id === `${purchaseId}:anchor:${intent.historySeq}:executed` && intent.settlementId === event.id
    && same(event.prior, parts) && same(event.retained, remaining)
    && same(remaining, parts)
    && same(intent.retained, {priceOs: String(parts.priceOs), networkFeeOs: String(parts.networkFeeOs), storageFeeOs: String(parts.storageFeeOs)});
}

function amounts(view, ledger, operation, coords, ended, historyLength) {
  const own = row => row.purchaseId === operation.id;
  const rows = view.reservations.filter(own), debits = ledger.keyedAll().filter(own);
  need(rows.length === 2 && debits.length === 2 && !view.moves.some(row => own(row) && row.state === 'open'));
  for (const stage of ['anchor', 'payment']) {
    const row = rows.find(row => row.stage === stage), debit = debits.find(row => row.stage === stage);
    const reserved = stage === 'anchor' ? readAnchorReservedWriteId(operation) : `dem-transfer:${coords.from}:${coords.expectedNonce}`;
    need(row.state === 'linked' && row.binding.operationId === operation.id && row.binding.reservedWriteId === reserved && row.key === debit.key
      && String(debit.parts.priceOs) === row.parts.priceOs && String(debit.parts.networkFeeOs) === row.parts.networkFeeOs
      && String(debit.parts.storageFeeOs) === row.parts.storageFeeOs
      && (stage !== 'payment' || row.parts.priceOs === coords.amountOs));
    // Only the outstanding payment moves to a later day once the order is settled.
    if (stage === 'anchor') {
      const payment = debits.find(row => row.stage === 'payment');
      if (executedOrder(view, debit, historyLength)) {
        need(payment.day >= debit.day);
        continue;
      }
      need(payment.day === debit.day);
    }
    if (!ended || stage !== 'payment') need(!debit.released && !debit.settlements.length && same(debit.remaining, debit.parts));
  }
  return debits;
}

function sourceEntry(rows, records, question, operation, ended, released, earlierOrder) {
  const {operationId, network, chainIdentity, payer, nonceFence, payloadDigest} = question;
  const key = JSON.stringify([network, chainIdentity, payer]), byKey = new Map(rows);
  const {agreement, sellerReceipt} = operation.state.protocol, receipt = agreement.anchorReceipt, hash = receipt.transactionRef.value;
  need(records.every(row => row.kind === 'create') && receipt.state === 'finalized' && receipt.observationDisposition === 'established'
    && agreement.hash === receipt.contentHash && sellerReceipt.agreementHash === agreement.hash && agreement.signedProjection.hash === hash
    && agreement.signedProjection.content.from === payer && agreement.signedProjection.content.data[1].data.jobId === operation.terms.protocol.jobId);
  const guard = byKey.get('sr2/wallet/' + key);
  if (!ended) need(guard?.stage === 'broadcast-accepted' && guard.hash === hash);
  const nonce = nonceFence + 1, lane = nativeWalletLaneKey({network, chainIdentity}, payer);
  // After settlement the unused number may belong to a later order. Identify its CREATE by the signed content and its own key row.
  const creates = new Map(), signedOrders = new Map(), reused = [];
  for (const [, row] of rows) {
    if (row.lane !== lane || (row.state !== 'signed' && row.bytes === undefined)) continue;
    const bytes = Buffer.from(row.bytes, 'base64');
    need(bytes.toString('base64') === row.bytes && sha256Hex(bytes) === row.artifactHash);
    const tx = JSON.parse(new TextDecoder('utf-8', {fatal: true}).decode(bytes));
    need(Number.isSafeInteger(tx.content?.nonce) && tx.content.nonce >= 0);
    const {content} = tx, program = content.data?.[1];
    if (row.state === 'signed' && row.kind === 'create' && content.type === 'storageProgram' && content.from === payer && program?.operation === 'CREATE_STORAGE_PROGRAM'
      && program.storageAddress === content.to && sha256Hex(JSON.stringify(content)) === tx.hash) {
      creates.set(tx.hash, content);
      signedOrders.set(row.artifactHash, content);
    }
    if (content.from === payer && content.nonce === nonce) reused.push(tx);
  }
  for (const {hash: signedHash, content} of reused) {
    const jobId = content.data?.[1]?.data?.jobId;
    need(released && same(creates.get(signedHash), content) && jobId && jobId !== operation.terms.protocol.jobId);
  }
  need(same(creates.get(hash), agreement.signedProjection.content));
  for (const [name, row] of rows) {
    if (name.startsWith('devnet/transfer-claims/')) need(row.claims.length === 0);
    if (row.stage === 'key-closed') {
      need(beforeKey(row));
      const {claim, proof} = earlierOrder(row.requestHash);
      need(name === 'sr2/wallet/' + JSON.stringify([network, chainIdentity, payer, claim.nativeAddress]));
      // Even a matching close cannot excuse bytes or an unidentified dispatch on the lane.
      for (const [, record] of rows) {
        if (record.lane !== lane || !record.artifactHash || record.kind === 'native') continue;
        const content = signedOrders.get(record.artifactHash), address = content?.data[1].metadata?.logicalAddress;
        need(record.operationId !== proof.purchaseId && address && address !== claim.logicalAddress && content.to !== claim.nativeAddress);
      }
    } else if (['key-called', 'request-taken'].includes(row.stage)) {
      need(row.stage === 'key-called' ? calledKey(row) : beforeKey(row));
      const create = creates.get(row.hash);
      need(row.operationId !== operationId && (row.nonce < nonce || (released && create && create.nonce === row.nonce
        && name === 'sr2/wallet/' + JSON.stringify([network, chainIdentity, payer, create.to]))));
    }
    if (row.operationId === operationId && row.artifactHash) need(row.kind === 'create');
    const tx = row.signedTransaction;
    if (tx?.content?.from === payer && tx.content.nonce === nonce) need(released && same(creates.get(tx.hash), tx.content));
  }
  const list = byKey.get('devnet/cancelled-payments/' + key);
  if (!list && !ended) return null;
  need(list.cancelledPayments === 'dacs-chatgpt-plugin/cancelled-native-payments/v2');
  const matches = list.transfers.filter(row => row.operationId === operationId || row.payloadDigest === payloadDigest);
  if (!matches.length && !ended) return null;
  const [own] = matches, {cancelledAt} = own;
  need(matches.length === 1 && iso(cancelledAt) && same(own, {operationId, nonce, to: operation.terms.seller.payee,
    amountOs: operation.terms.price.amountOs, payloadDigest, cancelledAt}));
  return own;
}

/** One keyless source and database. Only a fresh cancellation service receives the synchronous hooks. */
export function createWalletEnding({db, coordinates, ops, accountId, wallet, source, stopped, cancel}) {
  const approval = db.prepare('SELECT terms_hash, signer_address, challenge_id FROM approvals WHERE operation_id = ?');
  const saved = db.prepare('SELECT record, charged_os FROM stdio_saved_purchases JOIN stdio_purchase_charges USING (purchase_id) WHERE purchase_id = ?');
  const lane = nativeWalletLaneKey(source.pins, wallet);
  // The client's closed row has no nonce. Only an earlier purchase's own saved, never-signed CREATE can account for it.
  function earlierOrder(snapshot, id, requestHash) {
    const first = purchaseRecords(savedApprovalSection(snapshot, id), id).records[1];
    const {network, chainIdentity} = source.pins, walletJournalId = source.journal.journalId;
    need(first.closed && snapshot.walletJournalId === walletJournalId);
    let found;
    for (const {purchaseId, stage, state, binding} of snapshot.reservations) {
      if (purchaseId === id || stage !== 'anchor' || state !== 'linked') continue;
      const {records, slots} = purchaseRecords(savedApprovalSection(snapshot, purchaseId), purchaseId);
      const slot = slots['1:anchor-create'];
      if (slot?.clientRequestHash !== requestHash) continue;
      const previous = ops.get(accountId, purchaseId), history = ops.history(purchaseId);
      need(!found && slot.closed && slot.unsigned && !records[2] && records[1].closed && records[1].closedRevision < first.closedRevision
        && slot.bindingHash === records[1].bindingHash && previous.id === purchaseId && previous.accountId === accountId
        && binding.operationId === purchaseId && binding.reservedWriteId === readAnchorReservedWriteId(previous)
        && cleanHistory(history) && !history.some(row => row.type === 'payment_handoff'));
      found = unsignedOrder(previous, history, slot, {wallet, network, chainIdentity, walletJournalId});
      need(found?.claim);
    }
    need(found);
    return found;
  }
  function approvalsOf({owner, journal, id}, ended) {
    const live = journal.approvalView(owner);
    if (!ended) return live;
    return savedApprovalSection({...live, revision: journal.liveView().revision}, id, key => journal.archivedApproval(owner, key));
  }
  function read({owner, journal, ledger, id}, ended, closed = true) {
    need(journal.isLive(owner) && stopped() === false);
    const operation = ops.get(accountId, id), coords = coordinates.get(id), history = ops.history(id);
    const view = journal.liveView(), section = approvalsOf({owner, journal, id}, ended);
    need(operation.id === id && operation.accountId === accountId && operation.status === (ended ? 'cancelled' : 'payment_handoff')
      && operation.termsHash === contentHash(operation.terms) && iso(operation.expiresAt));
    const question = transferOf(operation, history, coords, ended);
    const signed = approval.get(id);
    need(question.payer === wallet && signed.signer_address === wallet && signed.terms_hash === operation.termsHash
      && question.network === source.pins.network && operation.terms.network === question.network && question.chainIdentity === source.pins.chainIdentity
      && same(operation.terms.protocol.transportBinding, source.transportBinding));
    const approvals = history.filter(row => row.type === 'approved');
    need(approvals.length === 1 && approvals[0].data.challengeId === signed.challenge_id && approvals[0].data.signer === wallet);
    const row = saved.get(id);
    need(row && /^[1-9][0-9]*$/.test(row.charged_os));
    const {record, charged_os: charge} = row;
    const hashes = approved(view, section, operation, coords, JSON.parse(record), closed, ended, signed.challenge_id);
    const debits = amounts(view, ledger, operation, coords, ended, history.length);
    if (!Object.hasOwn(journal.approvalView(owner).approvals, id)) need(ended && debits.every(row => row.released === true));
    return {question, hashes, operation, coords, history, debits, charge};
  }
  async function check(scope, ended, records, closed = true) {
    const {journal, id} = scope, before = read(scope, ended, closed), revision = journal.liveView().revision;
    const snapshot = await journal.read();
    need(snapshot.revision === revision && snapshot.active === null
      && same(purchaseRecords(ended ? savedApprovalSection(snapshot, id) : snapshot, id), purchaseRecords(approvalsOf(scope, ended), id)));
    const rows = await source.journal.entries();
    const released = ended && before.debits.find(row => row.stage === 'payment').released && walletEndShown(before.operation, before.history, snapshot);
    const ownEntry = sourceEntry(rows, records, before.question, before.operation, ended, released, hash => earlierOrder(snapshot, id, hash));
    const current = () => same(before, read(scope, ended, closed)) && (ended || journal.liveView().revision === revision);
    need(current());
    return {question: {...before.question, ownEntry}, current};
  }
  const inspect = (scope, ended, closed = true) => withCheckedOperationHistory({journal: source.journal, lane, operationId: scope.id},
    ({records}) => check(scope, ended, records, closed));
  return Object.freeze({
    async verify(scope, records) {
      const result = records ? await check(scope, true, records) : await inspect(scope, true);
      return result.current;
    },
    async end(scope, guard) {
      const {owner, id, journal} = scope;
      const binding = () => purchaseRecords(journal.approvalView(owner), id).records[2];
      const before = read(scope, false, binding().closed);
      if (!binding().closed) await inspect(scope, false, false);
      const {revision} = await guard.closeBinding(owner, {purchaseId: id, approval: 2});
      need(binding().closedRevision === revision && same(before, read(scope, false)));
      const {question, current} = await inspect(scope, false);
      let active = true, reads = 0, closed = false;
      const hooks = {
        signedLane(query) {
          need(active && !closed && reads < 2 && same(query, {operationId: id, kind: 'native'}) && current());
          reads++;
          return 'signed';
        },
        closePayment(query) {
          need(active && reads === 2 && same(query, {step: closed ? 'finish' : 'close', ...question}) && current());
          if (!closed) { closed = true; return 'closed'; }
          active = false;
          return 'checked';
        },
      };
      try { await cancel(hooks, {accountId, operationId: id}); } catch { /* Read back the client's own transaction. */ }
      finally { active = false; }
      await inspect(scope, true);
    },
  });
}
