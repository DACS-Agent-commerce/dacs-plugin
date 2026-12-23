import { loadConfig } from '../../dist/config.js';
import { requirePurchaseRuntime, createKeystoreWalletActions } from './wallet-seam.mjs';
import { ADMISSION_REFUSED, createTestnetAdmission, createTestnetReader } from './admission.mjs';
import { createDirectoryClient, parseDirectoryOrigin } from './directory.mjs';
import { createFixtureSeller, createLoopbackSeller, createOfflineWallet } from './adapters.mjs';

function env(value) {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  // an unset Claude Code plugin option can arrive as an empty string or an unsubstituted reference
  return trimmed === '' || trimmed.startsWith('${') ? undefined : trimmed;
}
const truthy = (value) => value !== undefined && ['1', 'true', 'yes', 'on'].includes(value.toLowerCase());

/** Return the configured HTTPS origin or throw the Directory parser's refusal. */
export function directoryOrigin(value) {
  return parseDirectoryOrigin(env(value));
}

// Observe only wiring and outcomes. Never forward the environment or config to the observer.
function observeCalls(observe) {
  return function call(fn, receiver, ...args) {
    if (!observe) return Reflect.apply(fn, receiver, args);
    const [option] = args;
    const event = {fn, receiver, phase: 'enter'};
    if (fn === requirePurchaseRuntime) event.nodeVersion = option;
    if (fn === parseDirectoryOrigin || fn === createLoopbackSeller) event.origin = option;
    if (fn === createDirectoryClient) Object.assign(event, {origin: option.origin, fetchImpl: option.fetchImpl});
    if (fn === createTestnetReader || fn === createTestnetAdmission) {
      Object.assign(event, {rpcUrl: option.rpcUrl, fetchImpl: option.fetchImpl});
    }
    if (fn === createKeystoreWalletActions) {
      const {fences, admitTestnet, bindTestnet} = option;
      Object.assign(event, {keys: Object.keys(option), fences, admitTestnet, bindTestnet});
    }
    observe(event);
    const result = Reflect.apply(fn, receiver, args);
    if (fn === createTestnetAdmission || fn === createOfflineWallet) observe({fn, phase: 'return', value: result});
    if (!receiver && fn !== createKeystoreWalletActions) return result;
    return result.then(value => {
      observe({fn, phase: 'return', value});
      return value;
    }, error => {
      observe({fn, phase: 'throw', error});
      throw error;
    });
  };
}

/** Return simulated actions or admit testnet and open the purchase journal.
 * Reject unsupported settings, admission failures and refused journal opens. */
export async function createPurchaseRuntime(e = process.env, {
  fetchImpl = globalThis.fetch, now = Date.now, nodeVersion, observe,
} = {}) {
  const call = observeCalls(observe);
  const mode = e.DACS_BUYER_WALLET_MODE ?? 'keystore';
  if (mode === 'offline') {
    const origin = e.DACS_BUYER_FIXTURE_ORIGIN;
    const seller = origin ? call(createLoopbackSeller, undefined, origin) : call(createFixtureSeller);
    return Object.freeze({seller, actions: call(createOfflineWallet)});
  }
  if (mode !== 'keystore') throw Error('wallet_mode_refused');
  call(requirePurchaseRuntime, undefined, nodeVersion);
  if ((env(e.DEMOS_NETWORK) ?? 'testnet').toLowerCase() === 'mainnet' || truthy(env(e.DEMOS_ALLOW_MAINNET))) throw Error('mainnet_refused');
  let config;
  try { config = call(loadConfig, undefined, e); } catch (error) { throw Error('purchase_configuration_refused', { cause: error }); }
  if (config.network !== 'testnet' || config.allowMainnet) throw Error('mainnet_refused');
  if (config.purchaseOnly !== true) throw Error('purchase_only_mode_required');
  if (config.mnemonicFile) throw Error('mnemonic_file_refused');
  if (typeof config.keystorePath !== 'string' || !config.keystorePath) throw Error('keystore_path_required');
  const origin = call(parseDirectoryOrigin, undefined, env(e.DACS_DIRECTORY_ORIGIN));
  const directory = call(createDirectoryClient, undefined, {origin, fetchImpl});
  const {rpcUrl} = config;
  let reader;
  try {
    reader = call(createTestnetReader, undefined, {rpcUrl, fetchImpl, now});
  } catch (cause) {
    if (cause.message !== 'rpc_url_refused') throw cause;
    throw Object.assign(Error('Set DEMOS_RPC_URL to a canonical HTTPS address such as https://rpc.example/', {cause}),
      {code: 'rpc_url_refused'});
  }
  const admission = call(createTestnetAdmission, undefined, {rpcUrl, fetchImpl, now, reader});
  const admitTestnet = () => call(admission.admit, admission);
  const bindTestnet = () => call(admission.bind, admission);
  if ((await admitTestnet()) !== true) throw Error(ADMISSION_REFUSED);
  const fences = admission.fences;
  const actions = await call(createKeystoreWalletActions, undefined, {config, admitTestnet, bindTestnet, fences});
  return Object.freeze({config, directoryOrigin: origin, directory, actions, admission, rpcUrl, fetchImpl, admitTestnet, bindTestnet, fences});
}
