/**
 * "Bring your agent to Demos" — onboarding in about five minutes.
 *
 *   demos_onboard_status        what is set up, and the single next step
 *   demos_onboard_create_wallet new keypair generated LOCALLY; recovery phrase shown ONCE on the
 *                               local approval page (never to the model); keystore chmod 600
 *   demos_onboard_fund          testnet faucet request (testnet only; clear message when it is down)
 *   demos_onboard_check_proof   verify the human's published GitHub gist / X post before attesting
 *   demos_onboard_set_limit     a starter daily spending limit, edited and approved on the page; also in the mode that buys
 *   demos_onboard_test_payment  optional 1 DEM payment to yourself through the normal approval flow
 *
 * Linking the identity itself reuses demos_identity_proof_payload → (human posts) →
 * demos_identity_attest_prepare → off-chat approval → demos_tx_submit.
 */
import { closeSync, existsSync, fstatSync, fsyncSync, linkSync, lstatSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync, type BigIntStats } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { randomBytes } from 'node:crypto';
import { z } from 'zod';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { Config } from './config.js';
import type { ChainReader, Wallet } from './chain.js';
import type { ConfirmationGate } from './confirm.js';
import { SpendCapError, type SpendLedger } from './spend.js';
import type { SecretGuard } from './secrets.js';
import { escapeHtml } from './approval.js';
import { decryptKeystore, encryptMnemonic, setSessionPassphrase, type KeystoreFile } from './keystore.js';
import { demToOs, osToDem } from './amount.js';
import { withKeystoreLock } from './keystore-lock.js';
import { printable } from './confirm-text.js';

export interface WalletFactory {
  newMnemonic(): string;
  addressOf(mnemonic: string): Promise<string>;
}

/** Fetches a published proof. Injected so tests use fixtures and never touch the network. */
export interface ProofFetcher {
  gist(id: string): Promise<{ owner: string; contents: string[] } | null>;
  tweet(url: string): Promise<{ author: string; text: string } | null>;
}

export interface OnboardDeps {
  config: Config;
  guard: SecretGuard;
  chain: ChainReader;
  gate: ConfirmationGate;
  ledger: SpendLedger;
  getWallet: () => Promise<Wallet>;
  walletFactory: WalletFactory;
  proofFetcher: ProofFetcher;
  fetchImpl: typeof fetch;
  /** The normal pay prepare (approval card + off-chat approval), allowed to pay the wallet itself. */
  prepareSelfPayment: (address: string) => Promise<unknown>;
  guarded: <A>(fn: (a: A) => Promise<unknown>) => (a: A) => Promise<{ content: Array<{ type: 'text'; text: string }>; isError?: boolean }>;
  /** Read the same STOP/KILL markers as the server before creating a wallet. */
  stopRequested: () => boolean;
  writesBlocked: string | null;
  /** The start-up value if there was one (it decided which tools exist), else the write blocker now: a purchase-only marker can appear later. Fit to be shown. */
  writesBlockedNow: () => string | null;
  now: () => number;
}

interface OnboardState {
  version: 1;
  address?: string;
  walletCreatedAt?: string;
  backupAcknowledged?: boolean;
  faucet?: { at: string; ok: boolean; status?: number; txHash?: string }[];
}

/** What a purchase holds on top of its price for its fees and storage, at most. For a daily cap up to this amount the page says that it is too low. */
const PURCHASE_HOLD_OS = demToOs('39');
const FAUCET_MIN_INTERVAL_MS = 5 * 60_000;
const FAUCET_MAX_REPLY_BYTES = 16 * 1024;

/** Reads at most `max` bytes of a reply body; a longer body throws. */
export async function readCapped(res: Response, max: number): Promise<string> {
  if (!res.body) return '';
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let n = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    n += value.byteLength;
    if (n > max) {
      await reader.cancel().catch(() => {});
      throw new Error(`reply larger than ${max} bytes`);
    }
    chunks.push(value);
  }
  return new TextDecoder().decode(Buffer.concat(chunks)); // drops a leading byte order mark, as Response.json() does
}

/** How a blocker starts when the server could not look for the purchase-only marker; the error code follows in brackets. */
export const MARKER_UNREADABLE = 'cannot check the purchase-only marker';

/** Why the page does nothing while `blocked` holds: the path problem with its error code, or the fence. */
const refusedBecause = (blocked: string): string =>
  blocked.startsWith(MARKER_UNREADABLE) ? `The server ${blocked}` : 'This wallet is fenced for purchase-only use';

/** True if anything exists at p, including a dangling symlink. */
function lexists(p: string): boolean {
  try {
    lstatSync(p);
    return true;
  } catch {
    return false;
  }
}

function safeUnlink(p: string): void {
  try {
    unlinkSync(p);
  } catch {
    /* already gone */
  }
}

const reviewPassphrase = 'Only the owner should check this locally. Stop all wallet processes and verify that the keystore is still absent. Remove the file only if it is a regular file known to be left over from this setup. Otherwise leave it alone and check the configuration. Never share its contents.';

/** A partial write cannot be identified by its contents. Check the exclusive open's identity instead. */
function unlinkOrReport(p: string, created: BigIntStats): string | null {
  try {
    const current = lstatSync(p, { bigint: true });
    if (current.dev !== created.dev || current.ino !== created.ino) return 'path changed';
    unlinkSync(p);
    return null;
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    return code === 'ENOENT' ? null : (code ?? 'unknown error');
  }
}

function phrasePage(address: string, mnemonic: string, verb: string): string {
  const words = mnemonic.split(' ');
  return (
    `<p>Your wallet <code>${escapeHtml(address)}</code> ${escapeHtml(verb)}.</p>` +
    `<p><b>Write these ${words.length} words down, in order, on paper.</b> They are the only way to recover the wallet. Close this page when you are done.</p>` +
    `<ol style="font:18px/1.6 ui-monospace,monospace;columns:2">${words.map((w) => `<li>${escapeHtml(w)}</li>`).join('')}</ol>` +
    `<p>Never paste them into a chat, an assistant, or a website.</p>`
  );
}

export function registerOnboardTools(server: McpServer, d: OnboardDeps): void {
  const { config, chain, gate, ledger, guard } = d;
  const statePath = join(config.stateDir, 'onboard.json');
  const pendingSteps = new Map<string, { kind: string; done: boolean; denied: boolean }>();
  const blockedNow = d.writesBlockedNow;
  /** The mode that buys. Its wallet signs nothing here, but a purchase needs the saved daily limit. */
  const buying = config.purchaseOnly === true && config.buyerWalletMode === 'keystore';
  /** The saved limit in words. A file that cannot be used counts as zero. */
  const savedLimit = (): string => {
    const os = ledger.userLimitOs();
    return os === null ? 'not set' : os === 0n ? '0 DEM, or its file cannot be read' : `${osToDem(os)} DEM`;
  };

  const readState = (): OnboardState => {
    try {
      return JSON.parse(readFileSync(statePath, 'utf8')) as OnboardState;
    } catch {
      return { version: 1 };
    }
  };
  const writeState = (st: OnboardState) => {
    mkdirSync(dirname(statePath), { recursive: true, mode: 0o700 });
    const tmp = `${statePath}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(st, null, 2) + '\n', { mode: 0o600 });
    renameSync(tmp, statePath);
  };

  /** The wallet address without decrypting anything: the keystore's public `address` field. */
  const walletAddress = (): string | null => {
    if (config.keystorePath && existsSync(config.keystorePath)) {
      try {
        const ks = JSON.parse(readFileSync(config.keystorePath, 'utf8')) as KeystoreFile;
        if (ks.address && /^0x[0-9a-f]{64}$/.test(ks.address)) return ks.address;
      } catch {
        /* fall through */
      }
      return readState().address ?? 'unknown (keystore has no public address field)';
    }
    return null;
  };

  const testnet = config.network === 'testnet' && config.rpcIsKnownTestnet;

  /**
   * Backup state is anchored in the keystore itself: a wallet created by onboarding carries an
   * `onboarding` marker, and counts as backed up only when onboard.json holds an
   * acknowledgement for THAT address. A crash between publishing the keystore and writing
   * onboard.json therefore still leads to the recovery page, never to "backed up".
   */
  const backupPending = (): boolean => {
    if (!config.keystorePath || !existsSync(config.keystorePath)) return false;
    let ks: KeystoreFile;
    try {
      ks = JSON.parse(readFileSync(config.keystorePath, 'utf8')) as KeystoreFile;
    } catch {
      return false;
    }
    if (!ks.onboarding) return false; // a keystore the user brought; its backup is theirs
    const st = readState();
    return !(st.backupAcknowledged === true && st.address === ks.address);
  };
  const acknowledge = () => {
    writeState({ ...readState(), address: walletAddress() ?? undefined, backupAcknowledged: true });
  };

  // -------------------------------------------------------------------------
  server.registerTool(
    'demos_onboard_status',
    {
      title: 'Onboarding status',
      description:
        'Bring your agent to Demos: shows what is set up (wallet, backup confirmed, testnet funds, linked identity, spending limit) and the single next step, with the tool to call. When everything is ready, returns a ready card. Read-only. Optional wait_seconds waits for a pending onboarding page step.',
      inputSchema: { wait_seconds: z.number().int().min(0).max(120).optional() },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    d.guarded(async (a: { wait_seconds?: number }) => {
      if (a.wait_seconds) {
        const until = d.now() + a.wait_seconds * 1000;
        while (d.now() < until && [...pendingSteps.values()].some((p) => !p.done && !p.denied)) await new Promise((r) => setTimeout(r, 250));
      }
      const st = readState();
      const address = walletAddress();
      let balanceOs: bigint | null = null;
      let identities: string[] = [];
      let chainNote: string | null = null;
      if (address && address.startsWith('0x')) {
        try {
          balanceOs = (await chain.addressInfo(address)).balanceOs;
          const ids = (await chain.identities(address)) as Record<string, any>;
          for (const [ctx, list] of Object.entries(ids?.web2 ?? {})) {
            for (const it of Array.isArray(list) ? list : []) {
              const u = it?.username;
              if (typeof u === 'string' && /^[A-Za-z0-9_.-]{1,64}$/.test(u)) identities.push(`${ctx}:${u}`);
            }
          }
        } catch (e) {
          chainNote = `chain lookup failed: ${printable((e as Error).message).slice(0, 120)}`;
        }
      }
      // read after the awaited chain lookups above, so a marker that appeared meanwhile is seen
      const blocked = blockedNow();
      const writes = blocked ? `disabled: ${blocked}` : 'enabled';
      const limitOs = ledger.userLimitOs();
      const steps = {
        writes_enabled: !blocked,
        wallet: address ? address : null,
        recovery_phrase_backed_up: !!address && !backupPending(),
        funded: balanceOs !== null ? balanceOs > 0n : null,
        identity_linked: identities.length ? identities : null,
        spending_limit_dem: limitOs !== null ? osToDem(limitOs) : null,
      };
      let next: { step: string; tool?: string; say: string };
      const pf = config.keystorePassphraseFile;
      if (buying && limitOs === null) next = { step: 'set daily limit', tool: 'demos_onboard_set_limit', say: 'A purchase needs a saved daily limit. Set it on your local page. That approves no payment.' };
      else if (buying) next = { step: 'purchase-only wallet', say: `Saved daily limit: ${savedLimit()}. This wallet only buys, with dacs_buy, and each purchase asks for its own approvals. demos_onboard_set_limit changes the limit.` };
      else if (blocked && blocked.startsWith('purchase-only wallet')) next = { step: 'wallet fenced', say: `Writes are off (${blocked}). This wallet is fenced for purchase-only use; enabling wallet writes does not lift that, so nothing more can be done here.` };
      else if (blocked && blocked.startsWith(MARKER_UNREADABLE)) next = { step: 'check wallet path', say: `Writes are off: the server ${blocked}. The person running the server should check the keystore path, its links and its permissions. Enabling wallet writes does not fix this.` };
      else if (blocked && /^this wallet (is|was) in use/.test(blocked)) next = { step: 'wallet in use', say: `Writes are off for now: ${blocked}` };
      else if (!address && config.keystorePath && pf && lexists(pf)) {
        const location = pf === join(config.stateDir, 'wallet.passphrase') ? '<state directory>/wallet.passphrase' : 'the path set by DEMOS_KEYSTORE_PASSPHRASE_FILE';
        next = {
          step: 'check passphrase file',
          say: `No keystore was found. A passphrase file at ${location} may contain plaintext from interrupted wallet creation. ${reviewPassphrase} Recheck status before retrying.`,
        };
      } else if (blocked) next = { step: 'enable writes', say: `Writes are off (${blocked}). In Claude Code: /config → demos plugin → "Enable wallet writes", then reconnect (/mcp).` };
      else if (!address) next = { step: 'create wallet', tool: 'demos_onboard_create_wallet', say: 'Create a wallet. The recovery phrase is shown once, on your local page, never in this chat.' };
      else if (!steps.recovery_phrase_backed_up) next = { step: 'confirm backup', tool: 'demos_onboard_create_wallet', say: 'The recovery phrase was not confirmed yet. Calling demos_onboard_create_wallet again opens a page where the human enters their passphrase to see it once more and confirm.' };
      else if (steps.funded === null) next = { step: 'check balance', tool: 'demos_onboard_status', say: 'The balance is unknown. Check the onboarding status again when the balance is available.' };
      else if (steps.funded === false) next = testnet ? { step: 'fund (testnet)', tool: 'demos_onboard_fund', say: 'Get free testnet DEM from the faucet.' } : { step: 'fund', say: 'Send DEM to this address from another wallet.' };
      else if (!steps.identity_linked)
        next = { step: 'link identity', tool: 'demos_identity_proof_payload', say: 'Link your GitHub (or X): get the proof text, post it publicly yourself, then check it with demos_onboard_check_proof and attest.' };
      else if (limitOs === null) next = { step: 'set spending limit', tool: 'demos_onboard_set_limit', say: 'Set a small daily spending limit on your approval page.' };
      else next = { step: 'ready', tool: 'demos_onboard_test_payment', say: 'You are ready. Optionally send yourself 1 DEM to see the full approval flow.' };
      return {
        network: config.network,
        writes,
        steps,
        next,
        ...(next.step === 'ready'
          ? {
              ready_card: {
                headline: `READY · ${config.network} · ${identities[0] ?? address}`,
                wallet: address,
                balance_dem: balanceOs !== null ? osToDem(balanceOs) : null,
                linked_identity: identities,
                daily_limit_dem: limitOs !== null ? osToDem(limitOs) : null,
                cap_left_today_dem: (() => { try { return osToDem(ledger.remainingToday()); } catch (e) { return `unavailable: ${(e as Error).message}`; } })(),
                every_write: 'prepared unsigned, approved by you on the local page, then signed',
              },
            }
          : {}),
        ...(chainNote ? { note: chainNote } : {}),
      };
    }),
  );

  // The limit page writes one local file and needs no wallet, so the mode that buys has it too, also while writes are off.
  if (buying) registerSetLimit();
  if (d.writesBlocked) return;

  // -------------------------------------------------------------------------
  /**
   * Finish an interrupted backup (lost page, expiry, restart, crash after creation): the human
   * proves knowledge of the passphrase on the local page; only then is the phrase shown again.
   */
  const revealForBackup = async (path: string) => {
    const id = randomBytes(12).toString('hex');
    const step = { kind: 'reveal-backup', done: false, denied: false };
    pendingSteps.set(id, step);
    const card = {
      headline: 'FINISH YOUR WALLET BACKUP',
      rows: [
        ['why', 'the recovery phrase of your existing wallet was never confirmed as written down'],
        ['wallet', walletAddress() ?? 'unknown'],
        ['what happens', 'enter your passphrase; the phrase is shown once more on this page'],
      ] as Array<[string, string]>,
      digest: id,
    };
    const { deliveredVia, expiresAt } = await gate.issueInteractive(id, card.headline, card.rows.map(([k, v]) => `${k}: ${v}`), card, {
      approveLabel: 'Show my recovery phrase',
      fields: [{ name: 'passphrase', label: 'Wallet passphrase', type: 'password' }],
      onApprove: async (form) => {
        const blocked = blockedNow();
        if (blocked) return { error: `${refusedBecause(blocked)}; the recovery phrase is not shown.` };
        let mnemonic: string;
        try {
          const ks = JSON.parse(readFileSync(path, 'utf8')) as KeystoreFile;
          guard.register(form.passphrase ?? '');
          mnemonic = decryptKeystore(ks, form.passphrase ?? '');
        } catch {
          return { error: 'That passphrase does not unlock this wallet.' };
        }
        guard.register(mnemonic);
        return { html: phrasePage(walletAddress() ?? '', mnemonic, 'exists; here is its recovery phrase again'), ackLabel: 'I have written the words down' };
      },
      onAck: () => {
        acknowledge();
        step.done = true;
      },
      onDeny: () => {
        step.denied = true;
      },
    });
    return {
      status: 'awaiting_human_on_local_page',
      step: 'finish backup of the existing wallet',
      delivered_via: deliveredVia,
      expires_at: new Date(expiresAt).toISOString(),
      instruction: 'A link to a local page was sent to the human out-of-band; they enter their passphrase there to see and confirm their recovery phrase. Do not ask for either. Then call demos_onboard_status with wait_seconds.',
    };
  };

  server.registerTool(
    'demos_onboard_create_wallet',
    {
      title: 'Create a wallet (onboarding)',
      description:
        'Create a new Demos wallet on this machine. A link to a local page goes to the human out-of-band; there they choose a passphrase, the keypair is generated locally and encrypted into a chmod-600 keystore, and the 12-word recovery phrase is shown ONCE on that page for them to write down. The phrase and passphrase never come back to you. Then poll demos_onboard_status (wait_seconds).',
      inputSchema: {},
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    },
    d.guarded(async () => {
      const path = config.keystorePath;
      if (!path) throw new Error('a mnemonic file is configured (DEMOS_MNEMONIC_FILE); onboarding wallet creation is not used');
      const fenced = blockedNow();
      if (fenced) throw new Error(`wallet onboarding is unavailable: ${fenced}`);
      if (existsSync(path)) {
        if (backupPending()) return await revealForBackup(path);
        return { status: 'wallet_exists', wallet: walletAddress(), note: 'A wallet already exists; nothing was created. Use demos_onboard_status for the next step.' };
      }
      const id = randomBytes(12).toString('hex');
      const step = { kind: 'create-wallet', done: false, denied: false };
      pendingSteps.set(id, step);
      let created = false;
      const card = {
        headline: `CREATE A NEW DEMOS WALLET · ${config.network}`,
        rows: [
          ['what happens', 'a new keypair is generated on this computer and encrypted with your passphrase'],
          ['keystore', path],
          ['recovery phrase', 'shown once on the next screen; write it down offline'],
        ] as Array<[string, string]>,
        digest: id,
      };
      const { deliveredVia, expiresAt } = await gate.issueInteractive(id, card.headline, card.rows.map(([k, v]) => `${k}: ${v}`), card, {
        approveLabel: 'Create wallet',
        fields: [
          { name: 'passphrase', label: 'Passphrase (at least 10 characters)', type: 'password' },
          { name: 'confirm', label: 'Repeat passphrase', type: 'password' },
          { name: 'remember', label: 'Remember the passphrase on this computer (chmod-600 file) so the assistant can use the wallet after a restart', type: 'checkbox', value: 'on' },
        ],
        onApprove: async (form) => {
          if (d.stopRequested()) return { error: 'A stop was requested; no wallet is created.' };
          const blocked = blockedNow();
          if (blocked) return { error: `${refusedBecause(blocked)}; no wallet is created.` };
          if (created || existsSync(path)) return { error: 'A wallet was already created. Check demos_onboard_status.' };
          const pass = form.passphrase ?? '';
          if (pass.length < 10) return { error: 'Passphrase must be at least 10 characters.' };
          if (pass !== pass.trim() || /[\r\n]/.test(pass)) return { error: 'Passphrase must not start or end with spaces or contain line breaks.' };
          if (pass !== form.confirm) return { error: 'The two passphrases differ.' };
          if (config.keystorePassphrase !== undefined && config.keystorePassphrase !== pass) {
            return { error: 'A different passphrase is configured for this server (DEMOS_KEYSTORE_PASSPHRASE). Use that one, or remove it from the configuration first.' };
          }
          const pf = config.keystorePassphraseFile;
          const remember = form.remember === 'on' && !!pf && config.keystorePassphrase === undefined;
          if (remember) {
            if (resolve(pf) === resolve(path)) return { error: 'The passphrase file path equals the keystore path; fix the configuration.' };
            if (lexists(pf)) return { error: `A passphrase file already exists at ${pf}. ${reviewPassphrase}` };
          }
          guard.register(pass);
          const mnemonic = d.walletFactory.newMnemonic();
          guard.register(mnemonic); // the guard covers the phrase from the moment it exists
          const address = (await d.walletFactory.addressOf(mnemonic)).toLowerCase();
          if (d.stopRequested()) return { error: 'A stop was requested; no wallet is created.' };
          const blockedSince = blockedNow(); // the address lookup awaited
          if (blockedSince) return { error: `${refusedBecause(blockedSince)}; no wallet is created.` };
          const ks: KeystoreFile = { ...encryptMnemonic(mnemonic, pass, { address }), onboarding: { createdAt: new Date(d.now()).toISOString() } };
          if (decryptKeystore(ks, pass) !== mnemonic) return { error: 'Internal check failed; nothing was created.' };
          const bytes = Buffer.from(JSON.stringify(ks, null, 2) + '\n', 'utf8');
          mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
          const tmp = `${path}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
          let passFile: BigIntStats | undefined;
          let savingPassphrase = remember;
          let tmpCreated = false;
          let fencedLate: string | null = null;
          try {
            if (remember) {
              // Establish ownership before writing any bytes. A failed exclusive open owns nothing.
              const fd = openSync(pf, 'wx', 0o600);
              try {
                passFile = fstatSync(fd, { bigint: true });
                writeFileSync(fd, pass + '\n');
              } finally {
                closeSync(fd);
              }
              savingPassphrase = false;
            }
            // Publish the verified private temp file with link() so an existing wallet is never replaced.
            const fd = openSync(tmp, 'wx', 0o600);
            tmpCreated = true;
            try {
              writeFileSync(fd, bytes); // writes the whole buffer (loops over short writes) or throws
              fsyncSync(fd);
            } finally {
              closeSync(fd);
            }
            // publish only what verifiably round-trips from disk
            const onDisk = readFileSync(tmp);
            if (!onDisk.equals(bytes) || decryptKeystore(JSON.parse(onDisk.toString('utf8')) as KeystoreFile, pass) !== mnemonic) {
              throw new Error('keystore did not verify after writing');
            }
            fencedLate = blockedNow();
            if (fencedLate) {
              throw new Error('fenced');
            }
            linkSync(tmp, path);
          } catch (e) {
            const removalError = passFile ? unlinkOrReport(pf!, passFile) : null;
            const retainedNote = removalError
              ? ` The remembered passphrase file could not be removed (${removalError}) at ${pf}. ${reviewPassphrase}`
              : '';
            if (savingPassphrase) {
              const detail = passFile ? retainedNote : ` Check the path at ${pf}. ${reviewPassphrase}`;
              return { error: `No wallet was created. Could not save the passphrase.${detail}` };
            }
            if (fencedLate) return { error: `${refusedBecause(fencedLate)}; no wallet is created.${retainedNote}` };
            if (removalError) return { error: `No wallet was created (${printable((e as Error).message).slice(0, 200)}).${retainedNote}` };
            throw e;
          } finally {
            if (tmpCreated) safeUnlink(tmp);
          }
          const stateBefore = readState();
          /**
           * A marker appeared after publication: take back what was just published (it was never shown), but only the
           * exact files. The keystore carries a fresh salt and IV, so equal bytes are the file this call wrote.
           */
          const takeBack = (reason: string): string => {
            const retained: string[] = [];
            const removeOwnFile = (file: string, expected: Buffer) => {
              try {
                if (readFileSync(file).equals(expected)) unlinkSync(file);
                else retained.push(file); // a replacement belongs to someone else
              } catch (e) {
                if ((e as NodeJS.ErrnoException).code !== 'ENOENT') retained.push(file);
              }
            };
            removeOwnFile(path, bytes);
            if (remember) removeOwnFile(config.keystorePassphraseFile!, Buffer.from(pass + '\n', 'utf8'));
            if (!remember) setSessionPassphrase(null);
            return retained.length
              ? `${refusedBecause(reason)}. Wallet rollback is incomplete; files may remain at: ${retained.join(', ')}. Check these paths before retrying.`
              : `${refusedBecause(reason)}; no wallet is created.`;
          };
          const blockedAfter = blockedNow();
          if (blockedAfter) return { error: takeBack(blockedAfter) };
          if (!remember) setSessionPassphrase(pass); // this session only
          created = true;
          writeState({ ...readState(), address, walletCreatedAt: new Date(d.now()).toISOString(), backupAcknowledged: false });
          // the last check: a marker written after this line, before the return, reads as "created, then fenced" (SECURITY.md)
          const blockedLast = blockedNow();
          if (blockedLast) {
            const error = takeBack(blockedLast);
            created = false;
            writeState(stateBefore);
            return { error };
          }
          return { html: phrasePage(address, mnemonic, 'was created'), ackLabel: 'I have written the words down' };
        },
        onAck: () => {
          acknowledge();
          step.done = true;
        },
        onDeny: () => {
          step.denied = true;
        },
      });
      return {
        status: 'awaiting_human_on_local_page',
        delivered_via: deliveredVia,
        expires_at: new Date(expiresAt).toISOString(),
        instruction:
          'A link to a local wallet page was sent to the human out-of-band. They set a passphrase there and write down the recovery phrase shown there. Do not ask them for either. Call demos_onboard_status with wait_seconds: 120 to see when it is done.',
      };
    }),
  );

  // -------------------------------------------------------------------------
  server.registerTool(
    'demos_onboard_fund',
    {
      title: 'Get testnet DEM from the faucet',
      description:
        'Testnet only: ask the Demos testnet faucet to send free test DEM to this wallet. Not available on mainnet. If the faucet is down, returns the faucet page URL for the human to try themselves. Faucet text in the response is untrusted.',
      inputSchema: { amount_dem: z.number().int().min(1).max(10_000).optional() },
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
    },
    d.guarded(async (a: { amount_dem?: number }) => {
      if (!testnet) throw new Error('the faucet is testnet only; this server is not on a known testnet RPC');
      const address = walletAddress();
      if (!address || !address.startsWith('0x')) throw new Error('no wallet yet: call demos_onboard_create_wallet first');
      const st = readState();
      const last = st.faucet?.[st.faucet.length - 1];
      if (last && d.now() - Date.parse(last.at) < FAUCET_MIN_INTERVAL_MS) {
        throw new Error(`the faucet was asked less than 5 minutes ago; wait, or open ${config.faucetPageUrl} yourself`);
      }
      const amount = a.amount_dem ?? config.faucetAmountDem;
      const manual = {
        faucet_page: config.faucetPageUrl,
        your_address: address,
        what_to_do: `Open ${config.faucetPageUrl}, paste your address ${address}, and request test DEM. Then call demos_onboard_status.`,
      };
      let status = 0;
      let body: any = null;
      let unread: string | null = null;
      try {
        const res = await d.fetchImpl(config.faucetApiUrl, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ address, amount }),
          signal: AbortSignal.timeout(30_000),
        });
        status = res.status;
        const text = await readCapped(res, FAUCET_MAX_REPLY_BYTES);
        try {
          body = JSON.parse(text);
        } catch {
          body = null;
        }
      } catch (e) {
        const cause = printable((e as Error).message).slice(0, 80);
        if (status === 0) {
          writeState({ ...st, faucet: [...(st.faucet ?? []), { at: new Date(d.now()).toISOString(), ok: false, status }].slice(-20) });
          return { ok: false, reason: 'faucet_unreachable', message: `The Demos testnet faucet could not be reached (${cause}).`, ...manual };
        }
        unread = cause; // the faucet answered, so its status still counts
      }
      const ok = status === 200 && body && typeof body === 'object' && body.status === 200;
      const txHash = ok && typeof body.body?.txHash === 'string' && /^(0x)?[0-9a-f]{64}$/i.test(body.body.txHash) ? body.body.txHash.replace(/^0x/, '').toLowerCase() : undefined;
      writeState({ ...st, faucet: [...(st.faucet ?? []), { at: new Date(d.now()).toISOString(), ok: !!ok, status, txHash }].slice(-20) });
      if (ok) {
        return { ok: true, amount_dem: amount, tx_hash: txHash ?? null, next: 'Funds can take a few seconds to land. Call demos_onboard_status to check the balance.' };
      }
      if (status >= 200 && status < 300 && typeof body?.status !== 'number') {
        return {
          ok: false,
          reason: 'outcome_unknown',
          message: `The faucet answered (HTTP ${status}), but its reply ${unread ? `could not be read (${unread})` : 'does not say whether it sent the test DEM'}. The request may have worked.`,
          your_address: address,
          what_to_do: 'Call demos_onboard_status and check the balance first. Ask the faucet again only if the test DEM has not arrived after a few minutes.',
        };
      }
      const faucetText = typeof body?.body === 'string' ? printable(body.body).slice(0, 200) : null;
      if (status >= 500) {
        return {
          ok: false,
          reason: 'faucet_down',
          message: `The Demos testnet faucet is down right now (HTTP ${status}). This is on the faucet's side, not yours.`,
          ...manual,
          ...(faucetText ? { untrusted_faucet_text: faucetText } : {}),
        };
      }
      return { ok: false, reason: status === 429 ? 'rate_limited' : 'refused', message: `The faucet refused the request (HTTP ${status}).`, ...manual, ...(faucetText ? { untrusted_faucet_text: faucetText } : {}) };
    }),
  );

  // -------------------------------------------------------------------------
  server.registerTool(
    'demos_onboard_check_proof',
    {
      title: 'Check a published identity proof',
      description:
        'Before attesting: check that the human published the exact proof text for THIS wallet, under the claimed username — a public GitHub gist (verified via the GitHub API) or an X post (best effort via the Demos node). You never post anything yourself. On success, call demos_identity_attest_prepare with the same kind and URL.',
      inputSchema: {
        kind: z.string().refine((v) => v === 'github' || v === 'twitter', { message: 'must be one of: github, twitter' }).describe('one of: github, twitter'),
        username: z.string().regex(/^[A-Za-z0-9_.-]{1,64}$/, 'plain username'),
        proof_url: z.string().max(500),
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    d.guarded(async (a: { kind: 'github' | 'twitter'; username: string; proof_url: string }) => {
      const w = await d.getWallet();
      // The proof text is a signature, so it needs the lock, and getWallet looks for the marker again under it.
      const { expected, ...unreleased } = await withKeystoreLock(config.keystorePath, async () => ({ expected: await (await d.getWallet()).proofPayload(a.kind, a.username) }));
      const result = (verified: boolean | 'indeterminate', detail: string) => ({
        kind: a.kind,
        username: a.username,
        wallet: w.address,
        verified,
        detail,
        ...unreleased,
        ...(verified === true ? { next: `Call demos_identity_attest_prepare with kind "${a.kind}" and proof "${a.proof_url}".` } : {}),
      });
      if (a.kind === 'github') {
        const m = /^https:\/\/gist\.github(?:usercontent)?\.com\/([A-Za-z0-9-]{1,39})\/([0-9a-f]{20,40})(?:[/#?].*)?$/i.exec(a.proof_url);
        if (!m) return result(false, 'not a public gist URL (https://gist.github.com/<user>/<id>)');
        if (m[1]!.toLowerCase() !== a.username.toLowerCase()) return result(false, 'the gist URL belongs to a different user than the claimed username');
        let gist: { owner: string; contents: string[] } | null;
        try {
          gist = await d.proofFetcher.gist(m[2]!);
        } catch (e) {
          return result('indeterminate', `could not fetch the gist: ${printable((e as Error).message).slice(0, 100)}`);
        }
        if (!gist) return result(false, 'gist not found (is it public?)');
        if (gist.owner.toLowerCase() !== a.username.toLowerCase()) return result(false, `the gist is owned by a different account`);
        if (!gist.contents.some((c) => c.includes(expected))) return result(false, 'the gist does not contain the exact proof text for this wallet; re-copy it from demos_identity_proof_payload');
        return result(true, 'gist found, owned by the claimed user, and it contains this wallet\'s exact proof text');
      }
      const m = /^https:\/\/(?:x|twitter)\.com\/([A-Za-z0-9_]{1,15})\/status\/([0-9]{5,25})/.exec(a.proof_url);
      if (!m) return result(false, 'not an X post URL (https://x.com/<user>/status/<id>)');
      if (m[1]!.toLowerCase() !== a.username.toLowerCase()) return result(false, 'the post URL belongs to a different user than the claimed username');
      let tw: { author: string; text: string } | null;
      try {
        tw = await d.proofFetcher.tweet(a.proof_url);
      } catch {
        tw = null;
      }
      if (!tw) return result('indeterminate', 'the post could not be read here; the Demos node verifies it again when you attest');
      if (tw.author.toLowerCase() !== a.username.toLowerCase()) return result(false, 'the post was written by a different account');
      if (!tw.text.includes(expected)) return result(false, 'the post does not contain the exact proof text for this wallet');
      return result(true, 'post found, by the claimed user, containing this wallet\'s exact proof text');
    }),
  );

  // -------------------------------------------------------------------------
  registerSetLimit();

  /** The one page that saves the daily limit, with the same confirmation in both modes. */
  function registerSetLimit(): void {
    server.registerTool(
      'demos_onboard_set_limit',
      {
        title: buying ? 'Set the daily limit for purchases' : 'Set a starter spending limit',
        description: buying
          ? 'Propose the daily limit that purchases need (default 100 DEM; it can only lower the operator cap). The human can edit the number and approves it on the local page. A limit approves no payment: each purchase still asks for its own approvals. Raise it only when the human asks for it.'
          : 'Propose a small daily spending limit (default 5 DEM; it can only lower the operator cap). The human can edit the number and approves it on the local page. It applies to every write, including fees.',
        inputSchema: { daily_limit_dem: z.number().int().min(0).max(100_000).optional() },
        annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
      },
      d.guarded(async (a: { daily_limit_dem?: number }) => {
        const maxDem = Number(osToDem(ledger.configuredCapOs));
        const proposed = Math.min(a.daily_limit_dem ?? (buying ? 100 : 5), Math.floor(maxDem));
        const capTooLow = buying && ledger.configuredCapOs <= PURCHASE_HOLD_OS
          ? `The operator cap of ${osToDem(ledger.configuredCapOs)} DEM is too low for a purchase. Raise it first: DEMOS_DAILY_CAP_DEM ("Daily spend cap (DEM)" in the plugin settings), for example to 100, then restart.`
          : null;
        const id = randomBytes(12).toString('hex');
        const step = { kind: 'set-limit', done: false, denied: false };
        pendingSteps.set(id, step);
        let applied: string | null = null;
        const card = {
          headline: `SET YOUR DAILY SPENDING LIMIT · ${config.network}`,
          rows: [
            ['applies to', 'every payment and fee this assistant can make, per UTC day'],
            ['proposed', `${proposed} DEM`],
            ['maximum allowed here', `${osToDem(ledger.configuredCapOs)} DEM (operator cap)`],
            ...(buying
              ? [
                  ['saved now', savedLimit()],
                  ['one purchase', 'first holds its price and up to about 39 DEM more'],
                  ['what this does not do', 'it approves no payment; each purchase still asks for its own approvals'],
                  ...(capTooLow ? [['too low', capTooLow]] : []),
                ]
              : []),
          ] as Array<[string, string]>,
          digest: id,
        };
        const { deliveredVia, expiresAt } = await gate.issueInteractive(id, card.headline, card.rows.map(([k, v]) => `${k}: ${v}`), card, {
          approveLabel: 'Set this limit',
          fields: [{ name: 'limit', label: 'Daily limit in DEM (whole number)', type: 'number', value: String(proposed), min: '0', max: String(Math.floor(maxDem)), step: '1' }],
          onApprove: async (form) => {
            const v = (form.limit ?? '').trim();
            if (!/^(0|[1-9][0-9]{0,6})$/.test(v)) return { error: 'Enter a whole number of DEM.' };
            const os = demToOs(v);
            if (os > ledger.configuredCapOs) return { error: `The limit cannot exceed the operator cap of ${osToDem(ledger.configuredCapOs)} DEM.` };
            try {
              ledger.setUserLimit(os);
            } catch (error) {
              // The refusal names the file with its path, which does not belong on the page.
              if (!(error instanceof SpendCapError)) throw error;
              return { error: 'The daily limit file is damaged or cannot be read, so your limit was not changed. Repair that file or move it aside on this machine, then try again.' };
            }
            applied = v;
            step.done = true;
            return { html: `<p>Your daily limit is now <b>${escapeHtml(v)} DEM</b>.${buying ? ' No payment was approved.' : ''} You can go back to the assistant.</p>` };
          },
          onDeny: () => {
            step.denied = true;
          },
        });
        return {
          status: 'awaiting_human_on_local_page',
          proposed_daily_limit_dem: proposed,
          delivered_via: deliveredVia,
          expires_at: new Date(expiresAt).toISOString(),
          instruction: 'A link to a local page was sent to the human out-of-band; they can change the number there. Call demos_onboard_status with wait_seconds to see the limit they set.',
          applied: applied,
          ...(capTooLow ? { note: capTooLow } : {}),
        };
      }),
    );
  }

  // -------------------------------------------------------------------------
  server.registerTool(
    'demos_onboard_test_payment',
    {
      title: 'Optional: send yourself 1 DEM',
      description:
        'Optional last onboarding step: prepare a 1 DEM payment from this wallet to itself, so the human sees the whole flow (card → approve on the page → signed → receipt). Uses the normal approval flow; submit with demos_tx_submit. Costs only the network fee.',
      inputSchema: {},
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
    },
    d.guarded(async () => {
      const w = await d.getWallet();
      return await d.prepareSelfPayment(w.address);
    }),
  );
}
