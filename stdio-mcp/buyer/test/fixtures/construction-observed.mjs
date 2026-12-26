// What construction-observer-hook.mjs puts in the place of the module that `?of=` names. Every export is the real one, and the watched ones are
// noted. The names are the ones that runtime.mjs and server.mjs take from those modules; a module has only its own.
import { observedExports } from '../helpers/construction-observer-hook.mjs';

const of = new URL(import.meta.url).searchParams.get('of');
export const {
  openPurchaseStore, buildPurchaseService, createAuthorityJobLookup, createAnchorPermitPort, createBuyerAdapter, createReconciliation, createSettlementEvidence,
  withSettlementHistory, readKeystoreAddress, createWalletFor, openStdioEnrollmentSource, createPurchaseFactory, createPurchaseRuntime, createDisplayListingVerifier,
  createPayeeAllowlist, createStepBoundaryRouter, createStepSessionOpener, stepBridgeFor,
} = observedExports(of, await import(new URL(`../../src/${of}`, import.meta.url)));
