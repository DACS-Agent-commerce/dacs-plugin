/** The legacy tools' wallet opener: policy is rechecked each time, before any key is loaded. */
import { join } from 'node:path';
import { WriteAttemptRefusedError } from '@kynesyslabs/dacs/write-attempt-guard';
import { markerPresent, writeBlocker, type Config } from './config.js';
import { loadMnemonic } from './keystore.js';
import type { SecretGuard } from './secrets.js';
import type { DemosChain } from './chain.js';

/** Binds one parsed Config to a synchronous per-attempt effect guard; never loads a key or caches permission. */
export function createLegacyEffectGuard(config: Config): () => undefined {
  const assertLegacyEffectAllowed = (): undefined => {
    try {
      if (['KILL', 'STOP'].some((marker) => markerPresent(join(config.stateDir, marker)))) {
        throw new WriteAttemptRefusedError({ cause: new Error('Writes are stopped') });
      }
      const blocker = writeBlocker(config);
      if (blocker) throw new WriteAttemptRefusedError({ cause: new Error(blocker) });
    } catch (cause) {
      if (cause instanceof WriteAttemptRefusedError) throw cause;
      throw new WriteAttemptRefusedError({ cause });
    }
    return undefined;
  };
  return assertLegacyEffectAllowed;
}

export function createLegacyWalletOpener(config: Config, guard: SecretGuard, chain: Pick<DemosChain, 'openWallet'>) {
  const beforeEffect = createLegacyEffectGuard(config);
  /** Throws when writes are stopped or the wallet is fenced; evaluated at each call, never cached. */
  const assertWalletMayOpen = (): void => {
    if (['KILL', 'STOP'].some((marker) => markerPresent(join(config.stateDir, marker)))) throw new Error('Writes are stopped');
    const blocker = writeBlocker(config);
    if (blocker) throw new Error(blocker);
  };
  return async () => {
    assertWalletMayOpen();
    return chain.openWallet(loadMnemonic(config, guard), assertWalletMayOpen, beforeEffect);
  };
}
