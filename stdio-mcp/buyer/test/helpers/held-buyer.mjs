// The buyer with purchases switched off, as the shipped start builds it, over ports that write down each call and fail. Nothing in this
// file can sign, send or reach a seller.
import { createBuyerAdapter, unboundPurchasePorts } from '../../src/buyer-adapter.mjs';

/** `calls` names every port that was reached. `ports` replaces some of them. */
export function heldBuyer(ports = {}) {
  const calls = [], never = (...names) => Object.fromEntries(names.map(name => [name, () => { calls.push(name); throw Error(name); }]));
  const inputs = { ...unboundPurchasePorts(), ...never('getListing', 'walletFor', 'assertPayeeAllowed'), readers: never('operation', 'operationByKey', 'history', 'token'), journal: never('withLock', 'read', 'isLive'),
    page: never('prepare'), terminal: never('acquire'), guards: never('effectsStopped', 'effectsStoppedReason'), ledger: never('checkPurchase'), verifier: never('verify'), clock: never('now'), mode: 'keystore', ...ports };
  return { calls, inputs, buyer: createBuyerAdapter(inputs) };
}
