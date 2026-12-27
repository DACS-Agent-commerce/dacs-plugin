import * as real from '../../../src/cold-status.mjs';
const t = globalThis.__RESOLVE_TRACE__, refs = globalThis.__RESOLVE_REFS__;
export function createColdStatus(cfg, heldStep) {
  t.statusCalls.push({ sameAsRuntime: cfg === refs.lastConfig, heldStepNull: heldStep('pur_0123456789abcdef') === null });
  refs.statusConfig = cfg;
  if (process.env.STUB_STATUS === '1') return async pid => ({ purchaseId: pid, status: 'awaiting_approval', stage: 'seller-committed' });
  return real.createColdStatus(cfg, heldStep);
}
