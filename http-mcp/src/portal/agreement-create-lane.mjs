// The client owns the sr2/wallet/ namespace and serializes projections
// with its own receipt writes. Accepted browser stages remain pending.
import { createWalletLaneView } from '@kynesyslabs/dacs-client/wallet/durable-journal';

/** Returns the client's JSON lane for a network, chain identity and wallet. */
export { walletLane } from '@kynesyslabs/dacs-client/wallet/durable-journal';

/** Returns the client's locking view. Writes reject with journal-error on a readback mismatch. */
export function createLaneView({ journal }) {
  return createWalletLaneView({ journal });
}
