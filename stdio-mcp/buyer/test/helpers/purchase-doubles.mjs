// Replaces three functions of the installed client: the seller's HTTPS connector and the two chain readbacks of the Agreement and
// the seller's commitment. It also records what the purchase store builds on the client. Import this module, then load the client
// with a dynamic import.
import assert from 'node:assert/strict';
import {statSync} from 'node:fs';
import {registerHooks} from 'node:module';

// The pinned client reads the body via chain.getTransaction. Newer clients keep it on this observation.
export async function loadWithTransaction() {
  const url = new URL('./dacs/transfer-record.mjs', import.meta.resolve('@kynesyslabs/dacs-client'));
  if (!statSync(url, {throwIfNoEntry: false})) return observation => observation;
  return (await import(url)).withTransaction;
}

// A traced protocol is another object. The client reads the order proof by object, and the real host passes the original one.
export async function loadShareIssuanceReader() {
  const url = new URL('./dacs/purchase-issuance.mjs', import.meta.resolve('@kynesyslabs/dacs-client'));
  if (!statSync(url, {throwIfNoEntry: false})) return () => {};
  return (await import(url)).shareIssuanceReader;
}

/**
 * What the replaced functions answer from: the open sellers by origin and the saved Agreements by address and job. `factories` holds
 * the last options and result of each client factory the purchase store called; `change(name, made)` may put another result in its place.
 */
export const doubles = {sellers: new Map(), agreements: new Map(), factories: {}, change: (name, made) => made};

const REPLACED = [
  {file: 'seller-https-connector.mjs', name: 'createSellerHttpsConnector', double: 'sellerConnector'},
  {file: 'seller-sr2-agreement-consumer.mjs', name: 'createSellerSr2AgreementAnchor', double: 'agreementAnchor',
    importer: 'native-agreement-payment-consumer.mjs'},
  {file: 'buyer-chain-readback.mjs', name: 'createBuyerChainReadback', double: 'commitmentReadback', importer: 'protocol-purchases.mjs'},
];
const FACTORIES = ['createCoordinateStore', 'createLocalPurchaseAccount', 'createProtocolPurchases', 'createPurchaseChallenges',
  'createPurchaseOperations', 'createPurchaseService'];
registerHooks({
  resolve(specifier, context, next) {
    const resolved = next(specifier, context);
    if (specifier === '@kynesyslabs/dacs-client' && context.parentURL.endsWith('/src/purchase-store.mjs')) return {...resolved, url: `${resolved.url}?double=factories`};
    const change = REPLACED.find(({file}) => resolved.url.endsWith(`/dacs-client/src/dacs/${file}`));
    if (!change || context.parentURL.includes('?double=') || (change.importer && !context.parentURL.endsWith(`/${change.importer}`))) return resolved;
    return {...resolved, url: `${resolved.url}?double=${change.name}`};
  },
  load(url, context, next) {
    const [source, name] = url.split('?double=');
    if (!name) return next(url, context);
    if (name === 'factories') return {format: 'module', shortCircuit: true, source: `
      import * as client from '${source}';
      import {built} from '${import.meta.url}';
      export * from '${source}';
      ` + FACTORIES.map(factory => `export const ${factory} = options => built('${factory}', client.${factory}(options), options);`).join('\n')};
    const {double} = REPLACED.find(change => change.name === name);
    return {format: 'module', shortCircuit: true, source: `
      import {${double}} from '${import.meta.url}';
      export * from '${source}';
      export const ${name} = () => ${double}();`};
  },
});

/** Keeps what one factory was given and made. */
export function built(name, real, options) {
  const made = doubles.change(name, real);
  doubles.factories[name] = {options, made};
  return made;
}
/** Adds one to the count of `name`. */
export const count = (calls, name) => { calls[name] = (calls[name] ?? 0) + 1; };

/** The seller's connector. A path without a scripted answer fails by name. */
export function sellerConnector() {
  return {async send(options) {
    const route = `${options.method} ${options.path}`, seller = doubles.sellers.get(new URL(options.origin).origin);
    assert.equal(typeof seller?.routes[route], 'function', `the seller double has no answer for ${route}`);
    await options.prepareTransmit?.();
    options.beforeTransmit?.();
    count(seller.calls, route);
    return seller.routes[route](options);
  }};
}
const unread = {status: 'indeterminate', disposition: 'indeterminate', reason: 'scripted'};
/** The Agreement as the setup saved it, or `indeterminate` when a row says so or nothing was saved. */
export function agreementAnchor() {
  const answer = name => async ({logicalAddress, agreementHash}) => {
    const saved = doubles.agreements.get(logicalAddress);
    if (!saved) return unread;
    count(saved.calls, name);
    if (saved.unread || saved.hash !== agreementHash) return unread;
    return {disposition: 'present', native: {nativeAddress: saved.nativeAddress, txRef: {writeTxHash: saved.createHash}}};
  };
  return {readAgreement: answer('readAgreement'), recheckAgreement: answer('recheckAgreement')};
}
/** The seller's commitment as the setup saved it. No other read has an answer. */
export function commitmentReadback() {
  return {async readCommitment({agreement: {jobId}}) {
    const saved = doubles.agreements.get(jobId);
    if (!saved) return unread;
    count(saved.calls, 'readCommitment');
    if (saved.unread) return unread;
    // The real readback names the record that it read, at the one address that the job gives it.
    const {finalityCommitmentAddress} = await import('@kynesyslabs/dacs'), address = finalityCommitmentAddress(jobId), {contentHash, signer} = saved.commitment;
    return {status: 'verified', ...saved.commitment, address, ref: {anchor: {kind: 'storage-program', locator: address}, contentHash, signer}};
  }};
}
