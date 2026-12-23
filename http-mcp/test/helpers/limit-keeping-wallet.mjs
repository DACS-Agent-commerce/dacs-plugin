// A wallet double that really keeps the fee limit the client names for a paid write. It wraps the wallet a test uses.
import { canonicalize } from '@kynesyslabs/dacs';

/**
 * Wraps `wallet`, an object with `request`. `feesOs()` answers what the write costs now, gas and fees, as a bigint. When the
 * client names a limit and the fees are above it, the request is refused before anything is signed or passed on. Otherwise `signer`
 * signs the request and it goes to `wallet`. `seen` holds the limits named (null for none), the number of signatures and the
 * requests passed on.
 */
export function limitKeepingWallet(wallet, { signer, feesOs }) {
  const seen = { limits: [], signatures: 0, passedOn: [] };
  return { ...wallet, seen, enforcesFeeCeiling: true, async request(request, options = {}) {
    const { feeCeilingOs = null } = options;
    seen.limits.push(feeCeilingOs);
    if (feeCeilingOs !== null && feesOs() > BigInt(feeCeilingOs)) return { success: false, error: { code: 'write-fee-cap', message: 'the fees are above the limit of this write' } };
    signer.signBytes(canonicalize(request));
    seen.signatures += 1;
    seen.passedOn.push(structuredClone(request));
    return wallet.request(request, options);
  } };
}
