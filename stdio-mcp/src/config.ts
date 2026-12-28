/**
 * Configuration — environment only (the Claude Code plugin maps its userConfig
 * options onto these variables). Defaults are the safe ones: testnet, writes
 * off, a small daily cap.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { closeSync, constants, existsSync, fstatSync, lstatSync, openSync, readFileSync, readSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { demToOs } from './amount.js';

export type ConfirmChannelName = 'tty' | 'desktop' | 'stderr' | 'webhook';

export interface Config {
  /** DEMOS_WALLET_MODE=purchase-only: the legacy tools may not open the wallet or sign. */
  purchaseOnly?: boolean;
  buyerWalletMode?: 'keystore';
  directoryOrigin?: string;
  chainRpcUrl?: string;
  trustedNodePublicKey?: string;
  purchaseDailyCapOs?: bigint;
  network: 'testnet' | 'mainnet';
  rpcUrl: string;
  /** True when the RPC host is on the built-in testnet list. */
  rpcIsKnownTestnet: boolean;
  allowMainnet: boolean;
  writesEnabled: boolean;
  /** Explicit DEMOS_KEYSTORE, or the onboarding default <stateDir>/wallet.keystore.json. */
  keystorePath?: string;
  /** True when keystorePath is the onboarding default (may not exist yet). */
  keystoreIsDefault: boolean;
  keystorePassphrase?: string;
  keystorePassphraseFile?: string;
  mnemonicFile?: string;
  dailyCapOs: bigint | null;
  recipientAllowlist: string[] | null;
  confirmChannels: ConfirmChannelName[];
  confirmWebhookUrl?: string;
  confirmTtlMs: number;
  stateDir: string;
  faucetApiUrl: string;
  faucetPageUrl: string;
  faucetAmountDem: number;
  /** Origin of the public DACS Directory the read-only discovery tools query. */
  directoryUrl: string;
  /**
   * Whether the discovery tools may be registered: always on testnet; on mainnet only with an
   * explicit DACS_DIRECTORY_URL (the default Directory is testnet). Unset means true.
   */
  directoryConfigured?: boolean;
  /** Serve a local approval page (approval off the chat channel). */
  approvalPage: boolean;
  approvalBind: string;
  approvalPort: number;
  /** Public base URL for the approval page (e.g. a tailnet https URL), if not the bind address. */
  approvalPublicUrl?: string;
  /** Also accept the typed out-of-band code (fallback). */
  codeFallback: boolean;
}

/** Reserved placeholder: there is no built-in RPC. Read-only use takes DEMOS_RPC_URL. */
export const DEFAULT_TESTNET_RPC = 'https://testnet-rpc.invalid';
/** Testnet RPC hosts that may take writes. Empty in this release: testnet writes are refused. */
export const KNOWN_TESTNET_HOSTS = new Set<string>();

/** The origin of DEMOS_APPROVAL_PUBLIC_URL. The page and its forms live at the root, so a value with anything after the host cannot work. */
function publicOrigin(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  if (/^https?:\/\/[^/\\]/.test(value) && URL.canParse(value)) {
    const { href, origin } = new URL(value);
    if (href === `${origin}/`) return origin; // false too for a user name, an empty query or an empty fragment
  }
  // The message leaves the value out: it can hold a password.
  throw new Error('DEMOS_APPROVAL_PUBLIC_URL must be an http(s) URL with only a host and an optional port, such as https://host.example:8443');
}

function env(e: NodeJS.ProcessEnv, k: string): string | undefined {
  const v = e[k];
  if (v === undefined) return undefined;
  const t = v.trim();
  // an unset Claude Code plugin option can arrive as an empty string or an unsubstituted reference
  if (t === '' || t.startsWith('${')) return undefined;
  return t;
}

function walletMode<T extends string>(raw: string | undefined, setting: string, enabled: T): T | undefined {
  if (raw === undefined || raw === 'off') return undefined;
  if (raw === enabled) return enabled;
  throw Object.assign(new Error(`The ${setting} must be off or ${enabled}. Correct it in the plugin settings and restart.`),
    { code: 'wallet_mode_invalid' });
}

// The endpoint and pin checks need the exact configured text.
function buyerSetting(raw: string | undefined): string | undefined {
  return raw === '' || raw?.includes('${') ? undefined : raw;
}

function truthy(v: string | undefined): boolean {
  return v !== undefined && ['1', 'true', 'yes', 'on'].includes(v.toLowerCase());
}

const ADDRESS_RE = /^0x[0-9a-f]{64}$/;

export function normalizeAddress(a: string): string {
  const s = a.trim().toLowerCase();
  const withPrefix = s.startsWith('0x') ? s : `0x${s}`;
  if (!ADDRESS_RE.test(withPrefix)) throw new Error(`invalid Demos address "${a}": expected 0x + 64 hex chars`);
  return withPrefix;
}

export const DEFAULT_DIRECTORY_URL = 'https://directory.v2.agentcommerce.network';
const LOOPBACK_HOSTS = ['127.0.0.1', 'localhost', '[::1]'];

/** The origin of a Directory base URL: https, or http on loopback only; no credentials, path, query or fragment. Throws otherwise. */
function directoryOrigin(raw: string): string {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    throw new Error('DACS_DIRECTORY_URL is not a valid URL');
  }
  if (u.protocol !== 'https:' && !(u.protocol === 'http:' && LOOPBACK_HOSTS.includes(u.hostname))) {
    throw new Error('DACS_DIRECTORY_URL must be https (http is allowed only for 127.0.0.1, localhost and [::1])');
  }
  if (u.username || u.password || u.search || u.hash || u.pathname !== '/') {
    throw new Error('DACS_DIRECTORY_URL must be an origin only (no credentials, path, query or fragment)');
  }
  return u.origin;
}

export function loadConfig(e: NodeJS.ProcessEnv = process.env): Config {
  const networkRaw = (env(e, 'DEMOS_NETWORK') ?? 'testnet').toLowerCase();
  if (networkRaw !== 'testnet' && networkRaw !== 'mainnet') {
    throw new Error(`DEMOS_NETWORK must be "testnet" or "mainnet" (got "${networkRaw}")`);
  }
  const network = networkRaw as 'testnet' | 'mainnet';
  const allowMainnet = truthy(env(e, 'DEMOS_ALLOW_MAINNET'));
  if (network === 'mainnet' && !allowMainnet) {
    throw new Error('DEMOS_NETWORK=mainnet requires DEMOS_ALLOW_MAINNET=1 (explicit opt-in for real value)');
  }
  const rpcUrl = env(e, 'DEMOS_RPC_URL') ?? (network === 'testnet' ? DEFAULT_TESTNET_RPC : undefined);
  if (!rpcUrl) throw new Error('DEMOS_NETWORK=mainnet requires an explicit DEMOS_RPC_URL');
  let host: string;
  try {
    const u = new URL(rpcUrl);
    if (u.protocol !== 'https:' && !(u.protocol === 'http:' && ['localhost', '127.0.0.1', '::1'].includes(u.hostname))) {
      throw new Error('RPC must be https (http allowed only for localhost)');
    }
    host = u.hostname;
  } catch (err) {
    throw new Error(`DEMOS_RPC_URL is not a valid URL: ${(err as Error).message}`);
  }
  const rpcIsKnownTestnet = KNOWN_TESTNET_HOSTS.has(host);

  const capDem = env(e, 'DEMOS_DAILY_CAP_DEM');
  let dailyCapOs: bigint | null;
  try {
    dailyCapOs = demToOs(capDem ?? '10');
  } catch {
    dailyCapOs = null;
  }

  const allowRaw = env(e, 'DEMOS_RECIPIENT_ALLOWLIST');
  const recipientAllowlist = allowRaw
    ? allowRaw.split(/[\s,]+/).filter(Boolean).map(normalizeAddress)
    : null;

  const channelsRaw = env(e, 'DEMOS_CONFIRM_CHANNELS') ?? 'tty,desktop';
  const confirmChannels = channelsRaw.split(/[\s,]+/).filter(Boolean).map((c) => {
    if (!['tty', 'desktop', 'stderr', 'webhook'].includes(c)) {
      throw new Error(`unknown confirmation channel "${c}" (use tty, desktop, stderr, webhook)`);
    }
    return c as ConfirmChannelName;
  });
  const confirmWebhookUrl = env(e, 'DEMOS_CONFIRM_WEBHOOK_URL');
  if (confirmChannels.includes('webhook')) {
    if (!confirmWebhookUrl || !confirmWebhookUrl.startsWith('https://')) {
      throw new Error('confirmation channel "webhook" requires an https DEMOS_CONFIRM_WEBHOOK_URL');
    }
  }
  const ttlSec = Number(env(e, 'DEMOS_CONFIRM_TTL_SEC') ?? '300');
  if (!Number.isFinite(ttlSec) || ttlSec < 30 || ttlSec > 3600) {
    throw new Error('DEMOS_CONFIRM_TTL_SEC must be between 30 and 3600');
  }

  // Not CLAUDE_PLUGIN_DATA: that directory is deleted on plugin uninstall, which would reset the
  // daily cap and lose the receipts log.
  const stateDir = env(e, 'DEMOS_STATE_DIR') ?? join(homedir(), '.demos-mcp');
  const faucetAmount = Number(env(e, 'DEMOS_FAUCET_AMOUNT_DEM') ?? '100');
  if (!Number.isInteger(faucetAmount) || faucetAmount < 1 || faucetAmount > 10_000) throw new Error('DEMOS_FAUCET_AMOUNT_DEM must be an integer 1-10000');
  const approvalBind = env(e, 'DEMOS_APPROVAL_BIND') ?? '127.0.0.1';
  const approvalPort = Number(env(e, 'DEMOS_APPROVAL_PORT') ?? '0');
  if (!Number.isInteger(approvalPort) || approvalPort < 0 || approvalPort > 65535) throw new Error('DEMOS_APPROVAL_PORT must be 0-65535');
  const approvalPublicUrl = publicOrigin(env(e, 'DEMOS_APPROVAL_PUBLIC_URL'));
  const loopback = ['127.0.0.1', '::1', 'localhost'].includes(approvalBind);
  if (!loopback && !(approvalPublicUrl && approvalPublicUrl.startsWith('https://'))) {
    throw new Error('a non-loopback DEMOS_APPROVAL_BIND needs an https DEMOS_APPROVAL_PUBLIC_URL (approval links carry a bearer token)');
  }
  const approvalPage = env(e, 'DEMOS_APPROVAL_PAGE') === undefined ? true : truthy(env(e, 'DEMOS_APPROVAL_PAGE'));
  const codeFallback = env(e, 'DEMOS_CODE_FALLBACK') === undefined ? true : truthy(env(e, 'DEMOS_CODE_FALLBACK'));
  if (!approvalPage && !codeFallback) throw new Error('at least one of DEMOS_APPROVAL_PAGE / DEMOS_CODE_FALLBACK must be on');

  const purchaseOnly = walletMode(e.DEMOS_WALLET_MODE, 'wallet mode setting (DEMOS_WALLET_MODE)', 'purchase-only') !== undefined;
  const buyerWalletMode = walletMode(e.DACS_BUYER_WALLET_MODE, 'buyer wallet setting (DACS_BUYER_WALLET_MODE)', 'keystore');

  // the default Directory is testnet: a mainnet setup gets discovery only from an explicit Directory
  const directoryRaw = env(e, 'DACS_DIRECTORY_URL');
  const buyerOrigin = buyerSetting(e.DACS_DIRECTORY_ORIGIN);

  return {
    purchaseOnly,
    buyerWalletMode,
    directoryOrigin: buyerOrigin?.trim() ? buyerOrigin : undefined,
    chainRpcUrl: buyerSetting(e.DACS_CHAIN_RPC_URL),
    trustedNodePublicKey: buyerSetting(e.DACS_TRUSTED_NODE_PUBLIC_KEY),
    purchaseDailyCapOs: capDem === undefined ? undefined : dailyCapOs ?? undefined,
    network,
    rpcUrl,
    rpcIsKnownTestnet,
    allowMainnet,
    writesEnabled: truthy(env(e, 'DEMOS_MCP_ENABLE_WRITES')),
    keystorePath: env(e, 'DEMOS_KEYSTORE') ?? (env(e, 'DEMOS_MNEMONIC_FILE') ? undefined : join(stateDir, 'wallet.keystore.json')),
    keystoreIsDefault: !env(e, 'DEMOS_KEYSTORE') && !env(e, 'DEMOS_MNEMONIC_FILE'),
    keystorePassphrase: env(e, 'DEMOS_KEYSTORE_PASSPHRASE'),
    keystorePassphraseFile: env(e, 'DEMOS_KEYSTORE_PASSPHRASE_FILE') ?? (env(e, 'DEMOS_KEYSTORE') ? undefined : join(stateDir, 'wallet.passphrase')),
    mnemonicFile: env(e, 'DEMOS_MNEMONIC_FILE'),
    dailyCapOs,
    recipientAllowlist,
    confirmChannels,
    confirmWebhookUrl,
    confirmTtlMs: Math.round(ttlSec * 1000), // whole milliseconds: approval deadlines must be integers
    stateDir,
    faucetApiUrl: env(e, 'DEMOS_FAUCET_API_URL') ?? 'https://faucet-api.invalid/api/request',
    faucetPageUrl: env(e, 'DEMOS_FAUCET_PAGE_URL') ?? 'https://faucet.invalid',
    faucetAmountDem: faucetAmount,
    directoryUrl: directoryOrigin(directoryRaw ?? DEFAULT_DIRECTORY_URL),
    directoryConfigured: network === 'testnet' || directoryRaw !== undefined,
    approvalPage,
    approvalBind,
    approvalPort,
    approvalPublicUrl,
    codeFallback,
  };
}

export function assertPrivateFile(path: string, what: string): void {
  const st = statSync(path);
  if (!st.isFile()) throw new Error(`${what} is not a regular file`);
  if (process.platform !== 'win32' && (st.mode & 0o077) !== 0) {
    throw new Error(`${what} must not be readable by group/others (chmod 600 ${path})`);
  }
}

/** The most bytes a passphrase file may have. */
const PASSPHRASE_FILE_MAX_BYTES = 4096;

/**
 * The text of a small private file, or undefined when there is none. It is opened once, without following a link and without waiting for a
 * pipe. Its type, owner, mode and bytes all come from that one open file, so a change of the path meanwhile has no effect.
 */
function readPrivateText(path: string, what: string, maxBytes: number): string | undefined {
  if (process.platform === 'win32') {
    if (!existsSync(path)) return undefined;
    assertPrivateFile(path, what);
    return readFileSync(path, 'utf8');
  }
  let fd: number;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (e) {
    const { code } = e as NodeJS.ErrnoException;
    if (code === 'ENOENT' || code === 'ENOTDIR') return undefined;
    if (code === 'ELOOP' || code === 'EMLINK') throw new Error(`${what} must not be a link (${path})`);
    throw e;
  }
  const bytes = Buffer.alloc(maxBytes + 1);
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) throw new Error(`${what} is not a regular file`);
    if (st.uid !== process.geteuid?.()) throw new Error(`${what} must belong to the user who runs this server (${path})`);
    if ((st.mode & 0o077) !== 0) throw new Error(`${what} must not be readable by group/others (chmod 600 ${path})`);
    let length = 0;
    for (let read = -1; read !== 0 && length < bytes.length; length += read) read = readSync(fd, bytes, length, bytes.length - length, null);
    if (length > maxBytes) throw new Error(`${what} is too large (at most ${maxBytes} bytes)`);
    return bytes.toString('utf8', 0, length);
  } finally {
    bytes.fill(0);
    closeSync(fd);
  }
}

/** The keystore's passphrase, for both servers: the setting, then `session`, then the private file. An error can name the file. */
export function readPassphrase(cfg: Pick<Config, 'keystorePassphrase' | 'keystorePassphraseFile'>, session?: string | null): string {
  let pass = cfg.keystorePassphrase ?? session ?? undefined;
  if (!pass && cfg.keystorePassphraseFile) {
    // the file holds the passphrase plus one trailing newline; onboarding refuses passphrases with edge whitespace
    pass = readPrivateText(cfg.keystorePassphraseFile, 'keystore passphrase file', PASSPHRASE_FILE_MAX_BYTES)?.replace(/\r?\n$/, '');
  }
  if (!pass) throw new Error('the keystore needs a passphrase (DEMOS_KEYSTORE_PASSPHRASE or DEMOS_KEYSTORE_PASSPHRASE_FILE)');
  return pass;
}

/**
 * A `.purchase-only` marker beside the keystore fences it, and so does another call's or server's
 * `.purchase-lock`: beside the configured path and, when that path is a symlink, beside its target too.
 */
function purchaseOnlyMarkerPaths(keystorePath: string, suffix: '.purchase-only' | '.purchase-lock'): string[] {
  const paths = [keystorePath + suffix];
  try {
    const real = realpathSync(keystorePath);
    if (real !== keystorePath) paths.push(real + suffix);
  } catch (e) {
    // missing or dangling keystore: the marker beside the configured path still counts
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
  }
  return paths;
}

/** The marker's own directory entry counts, even a symlink to a missing target. */
export function markerPresent(p: string): boolean {
  try {
    lstatSync(p);
    return true;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw e;
  }
}

/** The lock file the current call made with `withKeystoreLock`, and what it wrote there. No other call sees it. */
export const ownKeystoreLock = new AsyncLocalStorage<{ path: string; content: string }>();

/**
 * What both servers say when the wallet lock is taken. A server at work and one that stopped leave the same file, so it covers both.
 * A server that was started meanwhile has no write tools for its whole life, so `atStart` says that it needs a restart.
 */
export const walletInUse = (lock: string, atStart = false): string =>
  (atStart
    ? `this wallet was in use, or a server stopped while using it (${lock}), when this server started. ` +
      'This server has no write tools until it is restarted: restart it and try again when that server has finished. '
    : `this wallet is in use, or a server stopped while using it (${lock}). Try again when that server has finished. `) +
  'If the file stays, stop both servers, check on the chain whether the last payment went out, then remove it.';

/** What both servers say when the keystore file has another hard link, or when their number cannot be read. */
export const keystoreLinked = (keystore: string): string =>
  `the keystore ${keystore} has more than one name (hard link), or their number cannot be read. Each name has a wallet lock of its own, so nothing is signed. ` +
  'Stop both servers, keep the name that has the purchase files beside it, remove the other names, and check DEMOS_KEYSTORE. ' +
  'A set-up that was stopped can leave one in the same folder that ends in .tmp: remove that one.';

/** Whether the keystore has exactly one hard link. Without a clear answer it has not. */
export function hasOneName(keystore: string): boolean {
  try {
    return statSync(keystore).nlink === 1;
  } catch {
    return false;
  }
}

/** The lock file that stops this call: any but its own, and its own one too once that was removed or replaced. */
function blockingLock(paths: string[]): string | undefined {
  const own = ownKeystoreLock.getStore();
  // Compared by content: a linked folder gives one file two names.
  const isOwn = (p: string): boolean => {
    try {
      return own !== undefined && readFileSync(p, 'utf8') === own.content;
    } catch {
      return false;
    }
  };
  return paths.find((p) => markerPresent(p) && !isOwn(p)) ?? (own && !isOwn(own.path) ? own.path : undefined);
}

/**
 * Why writes may NOT run with this config, or null if they may.
 * Writes need: the explicit enable flag, a key source, and either a known
 * testnet RPC or, on mainnet only, the explicit mainnet opt-in (an unlisted
 * RPC could be mainnet).
 * `atStart` is for the look that decides which tools a server has: it changes the text of a taken lock and nothing else.
 */
export function writeBlocker(c: Config, atStart = false): string | null {
  if (c.purchaseOnly) return 'purchase-only wallet: legacy signing is disabled';
  if (c.keystorePath) {
    const marker = purchaseOnlyMarkerPaths(c.keystorePath, '.purchase-only').find(markerPresent);
    if (marker) {
      const base = marker.slice(0, -'.purchase-only'.length);
      return `purchase-only wallet: legacy signing is disabled. If neither ${base}.purchase-initialized nor ${base}.purchases.json exists beside it, ` +
        'no purchase wallet was ever opened with this keystore: a failed start left the marker, or you made it yourself. ' +
        'Only the owner of the keystore may remove it, with both servers stopped.';
    }
    const lock = blockingLock(purchaseOnlyMarkerPaths(c.keystorePath, '.purchase-lock'));
    if (lock) return walletInUse(lock, atStart);
    // The lock of this call covers the one name that the keystore had when it was taken.
    const locked = ownKeystoreLock.getStore()?.path.slice(0, -'.purchase-lock'.length);
    if (locked && !hasOneName(locked)) return keystoreLinked(locked);
    // A start that saved its marker and then dropped its lock between these two looks shows only now. Start over for the marker's text.
    if (purchaseOnlyMarkerPaths(c.keystorePath, '.purchase-only').some(markerPresent)) return writeBlocker(c, atStart);
  }
  if (!c.writesEnabled) return 'writes are disabled (set DEMOS_MCP_ENABLE_WRITES=1)';
  // The mainnet opt-in never opens testnet writes on an unlisted RPC.
  if (!c.rpcIsKnownTestnet && (c.network === 'testnet' || !c.allowMainnet)) {
    return `RPC ${new URL(c.rpcUrl).hostname} is not a known testnet host; testnet writes are refused in this release`;
  }
  if (c.confirmChannels.length === 0) return 'no confirmation channel configured';
  return null;
}
