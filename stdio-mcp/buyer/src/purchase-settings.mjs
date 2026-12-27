// Purchase entry settings: plain-data validation, enrollment-key check, standalone parser and resolution loader.
// Loads no client, wallet or SQLite at import.
import {TP1_APPROVED_IDENTITY_RECORD} from '@kynesyslabs/dacs/wire';
import {loadConfig} from '../dist/config.js';
import {parseDirectoryOrigin} from './directory.mjs';

/** Fixed HTTPS origin identifying stdio purchase approval challenges. Never contacted. */
export const BUYER_APPROVAL_ORIGIN = 'https://stdio.invalid';

const NO_MODE_KEYS = ['walletMode', 'directoryOrigin'];
const ACTIVE_KEYS = ['walletMode', 'stateDir', 'keystorePath', 'keystorePassphrase', 'keystorePassphraseFile', 'directoryOrigin', 'chainRpcUrl',
  'network', 'expectedChainIdentity', 'trustedNode', 'dailyCapOs', 'writesEnabled', 'recipientAllowlist', 'approvalOrigin'];
const PUBLIC_ENV_KEYS = ['DACS_BUYER_WALLET_MODE', 'DACS_BUYER_NETWORK', 'DEMOS_NETWORK', 'DEMOS_ALLOW_MAINNET', 'DEMOS_RPC_URL', 'DEMOS_DAILY_CAP_DEM',
  'DEMOS_RECIPIENT_ALLOWLIST', 'DEMOS_CONFIRM_CHANNELS', 'DEMOS_CONFIRM_WEBHOOK_URL', 'DEMOS_CONFIRM_TTL_SEC', 'DEMOS_STATE_DIR',
  'DEMOS_FAUCET_AMOUNT_DEM', 'DEMOS_FAUCET_API_URL', 'DEMOS_FAUCET_PAGE_URL', 'DEMOS_APPROVAL_BIND', 'DEMOS_APPROVAL_PORT',
  'DEMOS_APPROVAL_PUBLIC_URL', 'DEMOS_APPROVAL_PAGE', 'DEMOS_CODE_FALLBACK', 'DEMOS_WALLET_MODE', 'DACS_DIRECTORY_URL',
  'DEMOS_MCP_ENABLE_WRITES', 'DEMOS_KEYSTORE', 'DEMOS_MNEMONIC_FILE', 'DACS_DIRECTORY_ORIGIN', 'DACS_CHAIN_RPC_URL',
  'DACS_TRUSTED_NODE_PUBLIC_KEY'];
const ALL_ENV_KEYS = [...PUBLIC_ENV_KEYS, 'DEMOS_KEYSTORE_PASSPHRASE', 'DEMOS_KEYSTORE_PASSPHRASE_FILE'];

const isPlain = v => v !== null && typeof v === 'object' && !Array.isArray(v) && [Object.prototype, null].includes(Object.getPrototypeOf(v));
const configError = () => Object.assign(new TypeError('purchase_config_invalid'), {code: 'purchase_config_invalid'});
const refusal = (code, cause) => Object.assign(new Error(code, cause === undefined ? undefined : {cause}), {code});
const compositionError = (field, cause) => Object.assign(new Error('purchase_composition_invalid', cause === undefined ? undefined : {cause}),
  {code: 'purchase_composition_invalid', details: Object.freeze({field})});
const ownData = (obj, key) => { const d = Object.getOwnPropertyDescriptor(obj, key); return d && 'value' in d ? d : null; };

/** Refuses a function anywhere in `value`, and an object met twice: no setting needs one, and it may be a cycle. */
function assertNoFunctions(value) {
  const pending = [value], seen = new Set();
  for (const item of pending) {
    if (typeof item === 'function' || seen.has(item)) throw configError();
    if (item === null || typeof item !== 'object') continue;
    seen.add(item);
    for (const key of Reflect.ownKeys(item)) { const d = ownData(item, key); if (d) pending.push(d.value); }
  }
}

function readPlainOwn(obj, allowed) {
  if (!isPlain(obj)) throw configError();
  const out = Object.create(null);
  for (const key of Reflect.ownKeys(obj)) {
    const d = typeof key === 'string' && allowed.includes(key) ? ownData(obj, key) : null;
    if (!d || typeof d.value === 'function') throw configError();
    out[key] = d.value;
  }
  return out;
}

function snapshotAllowlist(value) {
  if (value === null || value === undefined) return value;
  if (!Array.isArray(value)) throw configError();
  assertNoFunctions(value);
  for (const key of Reflect.ownKeys(value)) if (!ownData(value, key)) throw configError();
  return Object.freeze(Array.from({length: value.length}, (_, i) => ownData(value, i)?.value));
}

function snapshotTrustedNode(pin, {rejectFunctions = true} = {}) {
  if (rejectFunctions) assertNoFunctions(pin);
  if (!isPlain(pin)) return null;
  const keys = Reflect.ownKeys(pin);
  if (keys.length !== 2 || !keys.includes('chainIdentity') || !keys.includes('publicKey')) return null;
  const chain = ownData(pin, 'chainIdentity'), key = ownData(pin, 'publicKey');
  if (!chain || !key || typeof chain.value !== 'string' || typeof key.value !== 'string' || !chain.value || !key.value) return null;
  return Object.freeze({chainIdentity: chain.value, publicKey: key.value});
}

/** Validates and returns a frozen plain-data copy of a `PurchaseToolsConfig`, invoking no getters. */
export function purchaseToolsConfig(config) {
  if (!isPlain(config)) throw configError();
  const modeDesc = ownData(config, 'walletMode');
  if (!modeDesc) throw configError();
  if (modeDesc.value === undefined) {
    const snap = readPlainOwn(config, NO_MODE_KEYS);
    if (snap.directoryOrigin !== undefined && typeof snap.directoryOrigin !== 'string') throw configError();
    return Object.freeze({walletMode: undefined, ...(snap.directoryOrigin !== undefined && {directoryOrigin: snap.directoryOrigin})});
  }
  if (modeDesc.value !== 'keystore') throw configError();
  const snap = readPlainOwn(config, ACTIVE_KEYS);
  if ('trustedNode' in snap && snap.trustedNode !== undefined) snap.trustedNode = snapshotTrustedNode(snap.trustedNode) ?? undefined;
  if ('recipientAllowlist' in snap) snap.recipientAllowlist = snapshotAllowlist(snap.recipientAllowlist);
  if (typeof snap.writesEnabled !== 'boolean') throw configError();
  if (snap.network === 'mainnet') throw refusal('purchase_configuration_refused');
  if (snap.network !== 'testnet') throw configError();
  if (typeof snap.approvalOrigin !== 'string' || snap.approvalOrigin !== BUYER_APPROVAL_ORIGIN
      || !URL.canParse(snap.approvalOrigin) || new URL(snap.approvalOrigin).origin !== snap.approvalOrigin) {
    throw compositionError('approvalOrigin');
  }
  if (typeof snap.stateDir !== 'string' || typeof snap.expectedChainIdentity !== 'string') throw configError();
  for (const k of ['keystorePath', 'keystorePassphrase', 'keystorePassphraseFile', 'directoryOrigin', 'chainRpcUrl']) {
    if (snap[k] !== undefined && typeof snap[k] !== 'string') throw configError();
  }
  if (snap.dailyCapOs !== undefined && typeof snap.dailyCapOs !== 'bigint') throw configError();
  const out = {
    walletMode: 'keystore', stateDir: snap.stateDir, network: 'testnet', expectedChainIdentity: snap.expectedChainIdentity,
    writesEnabled: snap.writesEnabled, approvalOrigin: snap.approvalOrigin,
    ...('recipientAllowlist' in snap && {recipientAllowlist: snap.recipientAllowlist}),
  };
  for (const k of ['keystorePath', 'keystorePassphrase', 'keystorePassphraseFile', 'directoryOrigin', 'chainRpcUrl', 'trustedNode', 'dailyCapOs']) {
    if (snap[k] !== undefined) out[k] = snap[k];
  }
  return Object.freeze(out);
}

/** Validates a trusted node enrollment pin against `chainIdentity` and returns only the frozen `{chainIdentity, publicKey}` pair. */
export async function checkTrustedNode(pin, chainIdentity = TP1_APPROVED_IDENTITY_RECORD.chainIdentity) {
  if (chainIdentity !== TP1_APPROVED_IDENTITY_RECORD.chainIdentity) throw compositionError('trustedNode');
  const snap = snapshotTrustedNode(pin, {rejectFunctions: false});
  if (!snap || snap.chainIdentity !== chainIdentity) throw compositionError('trustedNode');
  const {parseTrustedNodePin} = await import('@kynesyslabs/dacs-client/host/verified-enrollment-reader');
  try {
    if (parseTrustedNodePin(snap).chainIdentity !== chainIdentity) throw compositionError('trustedNode');
  } catch (cause) {
    throw cause?.code === 'purchase_composition_invalid' ? cause : compositionError('trustedNode', cause);
  }
  return snap;
}

const cleanTrimmed = v => { if (typeof v !== 'string') return undefined; const t = v.trim(); return t === '' || t.startsWith('${') ? undefined : t; };
const rawOrigin = v => { if (typeof v !== 'string') return undefined; const t = v.trim(); return t === '' || t.startsWith('${') ? undefined : v; };
const rawSetting = v => (typeof v !== 'string' || v === '' || v.includes('${') ? undefined : v);

function snapshotEnv(source, keys) {
  if (!source || typeof source !== 'object') throw configError();
  const snap = Object.create(null);
  for (const key of keys) if (key in source) snap[key] = source[key];
  return snap;
}

function parseStandaloneSettings(snap, {requirePassphrase}) {
  const mode = snap.DACS_BUYER_WALLET_MODE;
  if (mode !== undefined && mode !== '' && mode !== 'keystore') throw refusal('wallet_mode_invalid');
  const buyerNetwork = snap.DACS_BUYER_NETWORK;
  if (buyerNetwork !== undefined && buyerNetwork !== '' && buyerNetwork !== 'demos-testnet') throw refusal('non_testnet_refused');
  if (!mode) {
    const dir = rawOrigin(snap.DACS_DIRECTORY_ORIGIN);
    return purchaseToolsConfig({walletMode: undefined, ...(dir !== undefined && {directoryOrigin: dir})});
  }
  const config = loadConfig(snap);
  if (config.network !== 'testnet' || config.allowMainnet) throw refusal('purchase_configuration_refused');
  if (config.purchaseOnly !== true) throw refusal('purchase_only_mode_required');
  if (config.mnemonicFile) throw refusal('mnemonic_file_refused');
  if (typeof config.keystorePath !== 'string' || !config.keystorePath) throw refusal('keystore_path_required');
  // The path of the password file is only text here. The step that opens the wallet reads the file.
  if (requirePassphrase && !config.keystorePassphrase && !config.keystorePassphraseFile) throw refusal('keystore_passphrase_required');
  const directoryOrigin = parseDirectoryOrigin(rawOrigin(snap.DACS_DIRECTORY_ORIGIN));
  if (cleanTrimmed(snap.DACS_DIRECTORY_URL) !== undefined && config.directoryUrl !== directoryOrigin) throw refusal('purchase_configuration_refused');
  const expectedChainIdentity = TP1_APPROVED_IDENTITY_RECORD.chainIdentity;
  const chainRpcUrl = rawSetting(snap.DACS_CHAIN_RPC_URL), key = rawSetting(snap.DACS_TRUSTED_NODE_PUBLIC_KEY);
  return purchaseToolsConfig({
    walletMode: 'keystore', stateDir: config.stateDir, keystorePath: config.keystorePath,
    ...(config.keystorePassphrase !== undefined && {keystorePassphrase: config.keystorePassphrase}),
    ...(config.keystorePassphraseFile !== undefined && {keystorePassphraseFile: config.keystorePassphraseFile}),
    directoryOrigin, ...(chainRpcUrl !== undefined && {chainRpcUrl}), network: config.network, expectedChainIdentity,
    ...(key !== undefined && {trustedNode: Object.freeze({chainIdentity: expectedChainIdentity, publicKey: key})}),
    ...(cleanTrimmed(snap.DEMOS_DAILY_CAP_DEM) !== undefined && config.dailyCapOs !== null && {dailyCapOs: config.dailyCapOs}),
    writesEnabled: config.writesEnabled,
    recipientAllowlist: config.recipientAllowlist === null ? null : Object.freeze([...config.recipientAllowlist]),
    approvalOrigin: BUYER_APPROVAL_ORIGIN,
  });
}

/** Parses one snapshot of the standalone buyer environment into a frozen `PurchaseToolsConfig`. */
export function standaloneSettings(env) {
  return parseStandaloneSettings(snapshotEnv(env, ALL_ENV_KEYS), {requirePassphrase: true});
}

/** Loads public settings for purchase resolution without reading passphrase settings, checks RPC and pin, and builds factory config.
 * The config names no password file either, also not the default one of `loadConfig`. */
export async function loadResolutionSettings(env) {
  const settings = parseStandaloneSettings(snapshotEnv(env, PUBLIC_ENV_KEYS), {requirePassphrase: false});
  if (settings.walletMode !== 'keystore') throw refusal('wallet_mode_required');
  const [{assertPurchaseRpcEndpoint}, {purchaseConfigOf}] = await Promise.all([import('./rpc-binding.mjs'), import('./runtime.mjs')]);
  const chainRpcUrl = assertPurchaseRpcEndpoint(settings.chainRpcUrl, {network: settings.network});
  const trustedNode = await checkTrustedNode(settings.trustedNode, settings.expectedChainIdentity);
  return purchaseConfigOf({...settings, keystorePassphraseFile: undefined, chainRpcUrl, trustedNode});
}
