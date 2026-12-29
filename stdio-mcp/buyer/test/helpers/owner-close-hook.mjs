// Test hook that wraps the owner returned by createNodeTransportOwner so tests can observe or fail owner.close(),
// while unwrapping the real owner before passing it into client checks that verify owner identity.
import { registerHooks } from 'node:module';

export const ownerCloseHook = {
  created: 0,
  calls: 0,
  onClose: null,
  reset() {
    this.created = 0;
    this.calls = 0;
    this.onClose = null;
  },
};

const realOwners = new WeakMap();
export function unwrapOwner(value) {
  return value && typeof value === 'object' ? (realOwners.get(value) ?? value) : value;
}

export function wrapOwner(real) {
  ownerCloseHook.created += 1;
  const wrapped = Object.freeze({
    ...real,
    close() {
      ownerCloseHook.calls += 1;
      if (ownerCloseHook.onClose) return ownerCloseHook.onClose(real);
      return real.close();
    },
  });
  realOwners.set(wrapped, real);
  return wrapped;
}

registerHooks({
  resolve(specifier, context, next) {
    const resolved = next(specifier, context);
    if (context.url?.includes('?ownerHook=')) return resolved;
    if (specifier === '@kynesyslabs/dacs-client/node-wallet') {
      return { ...resolved, url: `${resolved.url}?ownerHook=node-wallet` };
    }
    if (specifier === '@kynesyslabs/dacs-client' && context.parentURL?.endsWith('/buyer/src/runtime.mjs')) {
      return { ...resolved, url: `${resolved.url}?ownerHook=dacs-client` };
    }
    if (specifier === './enrollment-source.mjs' && context.parentURL?.endsWith('/buyer/src/runtime.mjs')) {
      return { ...resolved, url: `${resolved.url}?ownerHook=enrollment` };
    }
    if (specifier === './step-wallet.mjs' && context.parentURL?.endsWith('/buyer/src/runtime.mjs')) {
      return { ...resolved, url: `${resolved.url}?ownerHook=step-wallet` };
    }
    return resolved;
  },
  load(url, context, next) {
    const [source, tag] = url.split('?ownerHook=');
    if (!tag) return next(url, context);
    const selfUrl = import.meta.url;
    if (tag === 'node-wallet') {
      return {
        format: 'module',
        shortCircuit: true,
        source: `
          import * as real from '${source}';
          import { unwrapOwner, wrapOwner } from '${selfUrl}';
          export * from '${source}';
          export const createNodeTransportOwner = (...args) => wrapOwner(real.createNodeTransportOwner(...args));
          export const createNodeAuthorityCapability = (opts, ...rest) => real.createNodeAuthorityCapability(opts ? { ...opts, owner: unwrapOwner(opts.owner) } : opts, ...rest);
          export const composeNodeWalletSession = (opts, ...rest) => real.composeNodeWalletSession(opts ? { ...opts, owner: unwrapOwner(opts.owner) } : opts, ...rest);
          export const tieBuyerJournal = opts => real.tieBuyerJournal({ ...opts, owner: unwrapOwner(opts.owner) });
          export const createKeylessPurchaseSource = (opts, ...rest) => real.createKeylessPurchaseSource(opts ? { ...opts, owner: unwrapOwner(opts.owner) } : opts, ...rest);
          export const createKeylessEvidenceSource = (opts, ...rest) => real.createKeylessEvidenceSource(opts ? { ...opts, owner: unwrapOwner(opts.owner) } : opts, ...rest);
        `,
      };
    }
    if (tag === 'dacs-client') {
      return {
        format: 'module',
        shortCircuit: true,
        source: `
          import * as real from '${source}';
          import { unwrapOwner } from '${selfUrl}';
          export * from '${source}';
          export const createKeylessSignedRelayTransport = (opts, ...rest) => real.createKeylessSignedRelayTransport(opts ? { ...opts, owner: unwrapOwner(opts.owner) } : opts, ...rest);
        `,
      };
    }
    if (tag === 'enrollment') {
      return {
        format: 'module',
        shortCircuit: true,
        source: `
          import * as real from '${source}';
          import { unwrapOwner } from '${selfUrl}';
          export * from '${source}';
          export const openStdioEnrollmentSource = (opts, ...rest) => real.openStdioEnrollmentSource(opts ? { ...opts, owner: unwrapOwner(opts.owner) } : opts, ...rest);
        `,
      };
    }
    if (tag === 'step-wallet') {
      return {
        format: 'module',
        shortCircuit: true,
        source: `
          import * as real from '${source}';
          import { unwrapOwner } from '${selfUrl}';
          export * from '${source}';
          export const createStepSessionOpener = (opts, ...rest) => real.createStepSessionOpener(opts ? { ...opts, owner: unwrapOwner(opts.owner) } : opts, ...rest);
        `,
      };
    }
    return next(url, context);
  },
});
