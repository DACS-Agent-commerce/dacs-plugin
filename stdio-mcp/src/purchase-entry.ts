import type { Config } from './config.js';

function refuse(code: string, message = code): never {
  throw Object.assign(new Error(message), { code });
}

/** Check the stdio modes before opening any server resources. */
export function pluginPurchaseMode(config: Config) {
  if (!config.purchaseOnly || config.buyerWalletMode !== 'keystore') return undefined;
  if (config.mnemonicFile) refuse('mnemonic_file_refused', 'Unset DEMOS_MNEMONIC_FILE when both wallet modes are on (mnemonic_file_refused).');
  if (config.network !== 'testnet' || config.allowMainnet) refuse('purchase_configuration_refused');
  if (!config.directoryOrigin) refuse('directory_origin_required');
  return config.buyerWalletMode;
}

/** Project only the user settings for registration. The registrar's caller adds its fixed approval origin. */
export async function pluginPurchaseSettings(config: Config) {
  const walletMode = pluginPurchaseMode(config);
  if (!walletMode) return undefined;
  const { network, stateDir, keystorePath, keystorePassphrase, keystorePassphraseFile, directoryOrigin, chainRpcUrl,
    trustedNodePublicKey, purchaseDailyCapOs, writesEnabled, recipientAllowlist } = config;
  if (network !== 'testnet' || typeof writesEnabled !== 'boolean') refuse('purchase_config_invalid');
  if (keystorePassphraseFile !== undefined && (typeof keystorePassphraseFile !== 'string' || !keystorePassphraseFile)) {
    refuse('purchase_config_invalid');
  }
  const allowed = recipientAllowlist === null ? null : Object.freeze([...recipientAllowlist]);
  const { TP1_APPROVED_IDENTITY_RECORD } = await import('@kynesyslabs/dacs/wire');
  const expectedChainIdentity = TP1_APPROVED_IDENTITY_RECORD.chainIdentity;
  return Object.freeze({
    walletMode, network, stateDir, keystorePath, directoryOrigin, expectedChainIdentity, writesEnabled, recipientAllowlist: allowed,
    ...(keystorePassphrase !== undefined && { keystorePassphrase }),
    ...(keystorePassphraseFile !== undefined && { keystorePassphraseFile }),
    ...(chainRpcUrl !== undefined && { chainRpcUrl }),
    ...(purchaseDailyCapOs !== undefined && { dailyCapOs: purchaseDailyCapOs }),
    ...(trustedNodePublicKey !== undefined && { trustedNode: Object.freeze({ chainIdentity: expectedChainIdentity, publicKey: trustedNodePublicKey }) }),
  });
}
