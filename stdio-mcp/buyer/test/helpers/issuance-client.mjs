// Supply the two write statuses only to the passive reader. The purchase service still owns cancel.
import { registerHooks } from 'node:module';

const reader = new URL('../../src/purchase-store.mjs', import.meta.url).href;
registerHooks({
  resolve(specifier, context, next) {
    if (specifier === '@kynesyslabs/dacs-client' && context.parentURL === reader) return { url: new URL('./issuance-exports.mjs', import.meta.url).href, shortCircuit: true };
    return next(specifier, context);
  },
});

export const issuance = { read: null };
export const readPurchaseIssuance = request => issuance.read(request);

export function snapshot(operation, status = 'never-issued') {
  const { hash: txHash, content: { nonce } } = operation.state.protocol.agreement.signedProjection;
  return { agreementCreate: { status: 'on-chain', txHash, nonce }, payment: { status } };
}

/** Stop the payment step with its reservation bound and its claim still unused. */
export async function beforeClaim(world, anchored) {
  world.on('guard.claimPreparedWrite', () => { world.stop('stop'); throw new Error('stop'); });
  world.on('guard.closeBinding', () => { throw new Error('stop'); });
  await world.pay(anchored);
  world.on('guard.claimPreparedWrite');
  world.on('guard.closeBinding');
  world.stop(null);
}
