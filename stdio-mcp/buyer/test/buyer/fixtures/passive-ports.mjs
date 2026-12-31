// Only for the passive budget tests. No seller, network, signing or wallet write port.
import {deepEqual, equal, fail} from 'node:assert/strict';

export const nativeWalletLaneKey = () => 'test-lane';
export const withCheckedOperationHistory = ({journal, operationId}, work) =>
  work({readChecked: () => structuredClone(journal.get(operationId).records)});
export const verifyDealPassive = request => request.service.verify(request);
export const readAnchorReservedWriteId = operation => operation.write;
export const isPurchaseId = id => typeof id === 'string' && id.length > 0;
export const purchaseRecords = () => ({slots: {}, records: {}});
export const registerClosureCheck = () => {};
// All journal entries in these fixtures are live.
export const isArchivedEntry = () => false;
export const retiredOrder = () => false;
export const recheckReason = () => null;
export const paymentIssued = () => false;
export function needsWalletProof(operation, history) {
  equal(operation.status, 'broadcast_reported');
  deepEqual(history, [{seq: 1, type: 'broadcast_reported'}]);
  return false;
}
export const PAYMENT_OUT = ['broadcast_reported'], HOST_STOPS = [], UNSENT = 'unsent:';
export const canReadIssuance = true;

// Unused imports of the three modules. Fail if the test starts depending on an unmodelled call.
export {
  fail as canonicalize, fail as fixedPriceAgreementLogicalAddress, fail as logicalToStorageProgramName, fail as sha256Hex,
  fail as walletLaneKey, fail as beforeKey, fail as calledKey, fail as unsignedOrder,
  fail as agreementRequestHash, fail as PAID_WRITE_FEE_CEILING_OS, fail as classifyDispatchHistory,
  fail as deriveStorageAddress, fail as closeOpenApprovals, fail as closeSlots, fail as endClaim,
  fail as operationIsOver, fail as readKeptRequest, fail as withheldOrder, fail as recordedEnd,
  fail as walletEndShown, fail as noneGivenOut, fail as stoppedDelivery,
  fail as openDurableWalletJournal, fail as DACS_SELLER_DISCOVERY_FORMAT, fail as TP1_APPROVED_IDENTITY_RECORD,
  fail as ADMISSION_REFUSED, fail as createTestnetAdmission, fail as createTestnetReader,
  fail as PURCHASE_CLOSE_DRAIN_MS, fail as PURCHASE_CLOSE_PART_MS, fail as scheduleStuckExit,
  fail as createDirectoryClient, fail as exactListingPin, fail as parseDirectoryOrigin, fail as markRefusalProof,
  fail as checkedUnissued, fail as recordedWithdrawal, fail as BUYER_APPROVAL_ORIGIN,
};
