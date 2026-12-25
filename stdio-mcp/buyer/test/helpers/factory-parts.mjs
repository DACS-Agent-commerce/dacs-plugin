// Notes the parts that the purchase factory makes for itself. The factory gets this module for the modules below. Every real function runs, and a
// test may put a wrapper around one of them.
import { registerHooks } from 'node:module';
import * as guard from '../../src/approval-guard.mjs';
import * as sources from '../../src/authority-sources.mjs';
import * as adapter from '../../src/buyer-adapter.mjs';
import * as closer from '../../src/composition-close.mjs';
import * as enrollment from '../../src/enrollment-source.mjs';
import * as page from '../../src/page.mjs';
import * as seller from '../../src/seller-client.mjs';
import * as wallet from '../../src/wallet-seam.mjs';

const OBSERVED = ['./approval-guard.mjs', './authority-sources.mjs', './buyer-adapter.mjs', './composition-close.mjs', './enrollment-source.mjs', './page.mjs',
  './seller-client.mjs', './wallet-seam.mjs'];
registerHooks({
  resolve: (specifier, context, next) => next(OBSERVED.includes(specifier) && context.parentURL?.endsWith('/buyer/src/runtime.mjs') ? import.meta.url : specifier, context),
});

/**
 * `made[name]` is `{given, value, count}` of the last call of that function, and `around[name](make, ...given)` answers in its place, where `make` is
 * the real function. `reset(around)` starts again, for a new world.
 */
export const parts = { made: {}, around: {}, reset(around = {}) { Object.assign(parts, { made: {}, around }); } };
const observed = (name, make) => (...given) => {
  const value = parts.around[name] ? parts.around[name](make, ...given) : make(...given);
  parts.made[name] = { given, value, count: (parts.made[name]?.count ?? 0) + 1 };
  return value;
};

export const createApprovalGuard = observed('createApprovalGuard', guard.createApprovalGuard);
export const createStdioAuthoritySources = observed('createStdioAuthoritySources', sources.createStdioAuthoritySources);
export const createBuyerAdapter = observed('createBuyerAdapter', adapter.createBuyerAdapter);
export const createAnchorPermitPort = observed('createAnchorPermitPort', adapter.createAnchorPermitPort);
export const createCloser = observed('createCloser', closer.createCloser);
export const trackPageApprovals = observed('trackPageApprovals', closer.trackPageApprovals);
export const openStdioEnrollmentSource = observed('openStdioEnrollmentSource', enrollment.openStdioEnrollmentSource);
export const createPageApproval = observed('createPageApproval', page.createPageApproval);
export const { consumeApprovedSelection } = page;
export const createSourceDemoSellerTransport = observed('createSourceDemoSellerTransport', seller.createSourceDemoSellerTransport);
export const createKeystoreWalletActions = observed('createKeystoreWalletActions', wallet.createKeystoreWalletActions);
