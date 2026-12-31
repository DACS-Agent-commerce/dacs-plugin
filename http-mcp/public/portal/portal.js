/* global purchaseAuto */
// Trusted signing portal client. Provider discovery and request shapes follow
// the Community DACS Directory wallet contract (useDemosWallet.ts @074f040):
// window.__demosProviderCaptured / window.demos / "demosAnnounceProvider"
// (CustomEvent detail.provider) with "demosRequestProvider" retries, and
// provider.request({method, params}) for connect, sign and sendTransaction.
// Purchase payments are never handed to an installed extension: this page
// cannot verify which network an extension would send on (needPaymentNetwork).
// The experimental embedded wallet (embedded-wallet-bridge.mjs) is an explicit
// opt-in alternative with the same provider envelope; it is loaded only on
// request and supports connect and sign. The server can enable simulated
// writes or pinned native testnet payments. The held profile refuses writes.
// All rendering uses textContent; server data is never parsed as HTML.

import { approvedPayment, approvedTerms, createApprovedPayments, matchApproved, matchTerms } from './approved-payment.mjs';
import { createPaymentNotes, neverLeftWallet } from './payment-notes.mjs';
import { renderShowcaseProgress } from './showcase-progress.mjs';
import { sellerNamePanel } from './seller-name.mjs';
import { sellerIdentityPanel } from './seller-identity.mjs';
import { checkSellerSessionDelegation, describeSellerSessionDelegation } from './seller-session-delegation.mjs';
import { renderPurchasedReport } from './purchased-report.mjs';
import { sellerTextLine } from './seller-text.mjs';

const showcaseReportView = document.body.dataset.showcaseReportView === '1';

const $ = (id) => document.getElementById(id);
const el = (tag, props = {}, ...children) => {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (k === 'class') node.className = v;
    else if (k.startsWith('on')) node.addEventListener(k.slice(2), v);
    else node.setAttribute(k, v);
  }
  for (const child of children) node.append(child instanceof Node ? child : document.createTextNode(String(child ?? '')));
  return node;
};
const log = (message, cls = '') => $('log').append(el('p', { class: cls }, `${new Date().toLocaleTimeString()} ${sellerTextLine(message)}`));

// SIMULATED offline profile: the server's embedded-wallet profile reports a
// local fixture chain (simulated-loopback). Page headings, the title and the
// primary approval labels then say SIMULATED and never present the page as
// Demos testnet. Every other profile keeps the existing wording.
let simulatedProfile = false;
// Whether this server buys through the SDK: false for a profile read at boot that does not, null while unknown.
let pageSdk = null;
let profileRead = null;
const sim = (text) => (simulatedProfile ? `${text} (SIMULATED fixture, not Demos testnet)` : text);
const simLabel = (text) => (simulatedProfile ? `${text} (SIMULATED fixture)` : text);
const flow = (...nodes) => $('flow').replaceChildren(...nodes);
const details = (pairs) => el('dl', {}, ...pairs.flatMap(([k, v]) => [el('dt', {}, k), el('dd', {}, v)]));

// ---------------- wallet provider ----------------
let provider = null;
let address = null;
// 'extension' (default: provider discovery) or 'embedded' (the person chose
// the experimental embedded wallet). Discovery never overrides that choice.
let walletSource = 'extension';
let embedded = null; // UI handle {ready, lock, getPublicState, destroy}
let embeddedWritesConfigured = false; // server profile is simulated-loopback
let embeddedTestnetHeld = false; // server profile is the held testnet profile
let offlineAgreementBroker = null; // explicit loopback public-envelope client
const canApproveCreate = undefined; // The automatic purchase flow supplies its own predicate.
const WRITE_METHODS = ['sendTransaction', 'addGithubIdentity', 'addTwitterIdentity', 'removeWeb2Identity'];
const paymentNotes = createPaymentNotes(() => localStorage, () => navigator.locks);
const approvedPayments = createApprovedPayments(() => localStorage);

function discoverProvider() {
  return new Promise((resolve) => {
    const found = window.__demosProviderCaptured || window.demos;
    if (found?.request) return resolve(found);
    let attempts = 0;
    const onAnnounce = (event) => {
      const p = event?.detail?.provider;
      if (p?.request) {
        window.removeEventListener('demosAnnounceProvider', onAnnounce);
        clearInterval(timer);
        resolve(p);
      }
    };
    window.addEventListener('demosAnnounceProvider', onAnnounce);
    const timer = setInterval(() => {
      attempts += 1;
      window.dispatchEvent(new Event('demosRequestProvider'));
      if (attempts >= 10) {
        clearInterval(timer);
        window.removeEventListener('demosAnnounceProvider', onAnnounce);
        resolve(null);
      }
    }, 300);
    window.dispatchEvent(new Event('demosRequestProvider'));
  });
}

// The server's wallet relay serves only the browser whose sign-in owns the purchase.
const OTHER_BROWSER = 'Open this purchase in the browser where you signed in. This browser cannot use your wallet for it.';
// The wallet's structured code (e.g. payment_cancelled) goes with its error.
function envelopeError(res) {
  if (res && typeof res === 'object' && res.success === false) {
    const code = res.error?.code;
    throw Object.assign(new Error(code === 'relay_access_denied' ? OTHER_BROWSER : res.error?.message || 'wallet rejected the request'),{code});
  }
}

// What the open purchase page does once a wallet is connected.
let onConnected = null, onWalletChange = null, clearLeaseNotice = null;
async function connect() {
  const res = await provider.request({ method: 'connect' });
  envelopeError(res);
  let value = typeof res?.data === 'string' ? res.data : res?.data?.address ?? res?.address;
  if (typeof value !== 'string') throw new Error('wallet did not return an address');
  if (!value.startsWith('0x')) value = `0x${value}`;
  if (address !== value.toLowerCase()) clearLeaseNotice?.();
  address = value.toLowerCase();
  walletState('connected', walletSource === 'embedded' ? `Connected: ${address} (experimental embedded wallet)` : `Connected: ${address}`);
  await onConnected?.();
  return address;
}

// Wallet presence as the portal can actually observe it: searching, unavailable
// (no provider answered), awaiting_wallet (provider found, not connected) or
// connected. It never reports which network the wallet uses.
function walletState(state, text) {
  const status = $('wallet-status');
  status.dataset.state = state;
  status.textContent = text;
  $('wallet-setup').hidden = state !== 'unavailable';
}

// On the extension path, account creation and import happen only inside the
// user's own wallet; the portal just explains that and looks for the provider
// again afterwards.
let connectBound = false;
function enableConnect() {
  const button = $('connect');
  button.disabled = false;
  if (!connectBound) {
    button.addEventListener('click', run(connect));
    connectBound = true;
  }
}

async function findWallet() {
  if (walletSource !== 'extension') return false;
  walletState('searching', 'Looking for a Demos wallet extension…');
  const found = await discoverProvider();
  // The person chose the embedded wallet while discovery was running: keep it.
  if (walletSource !== 'extension') return false;
  provider = found;
  if (!provider) {
    walletState('unavailable', 'No Demos wallet extension found. Set it up as shown below, then check again.');
    return false;
  }
  walletState('awaiting_wallet', 'Wallet found. Connect to continue.');
  enableConnect();
  return true;
}

// ---------------- experimental embedded wallet (explicit opt-in) ----------------
// Loaded only after a deliberate click. The portal sees the UI's public state
// and its local provider object; the recovery phrase and password stay inside
// the wallet UI. window.demos and an installed extension are left untouched.
function forgetConnection() {
  clearLeaseNotice?.();
  provider = null;
  address = null;
  $('connect').disabled = true;
}

function onEmbeddedState(state) {
  if (walletSource !== 'embedded' || !state?.locked) return;
  // Locked (or not yet unlocked): no provider, no connected address.
  forgetConnection();
  walletState('embedded_locked', 'Experimental embedded wallet selected. Create, import or unlock it below, then connect.');
  onWalletChange?.();
}

function onEmbeddedProvider(embeddedProvider) {
  if (walletSource !== 'embedded') return;
  clearLeaseNotice?.();
  provider = embeddedProvider;
  address = null;
  walletState('awaiting_wallet', 'Experimental embedded wallet unlocked. Connect to continue.');
  enableConnect();
  onWalletChange?.();
}

// Each optional publication block in a source binding, with its exact fields.
const SOURCE_PUBLICATIONS={settlementPublication:['policy','artifactKind','phase','railId','phaseIndex','authority'],
  deliveryPublication:['policy','artifactKind','phase','phaseIndex','authority'],demoArtifactPublication:['policy','artifactKinds','authority']};
function sameSourceBinding(a,b){
  const base=['source','bindingVersion','bindingId','network','chainIdentity','pinVersion','endpoint','transportAuthority'];
  const extensions=Object.keys(SOURCE_PUBLICATIONS).filter(k=>a?.[k]!==undefined||b?.[k]!==undefined),keys=[...base,...extensions];
  const sameValue=(x,y)=>Array.isArray(x)?Array.isArray(y)&&x.length===y.length&&x.every((v,i)=>v===y[i]):x===y;
  const samePublication=(x,y,fields)=>Boolean(x&&y&&Object.keys(x).length===fields.length&&Object.keys(y).length===fields.length&&fields.every(k=>Object.hasOwn(x,k)&&Object.hasOwn(y,k)&&sameValue(x[k],y[k])));
  return Boolean(a&&b&&Object.keys(a).length===keys.length&&Object.keys(b).length===keys.length&&base.every(k=>Object.hasOwn(a,k)&&Object.hasOwn(b,k)&&a[k]===b[k])
    &&extensions.every(k=>samePublication(a[k],b[k],SOURCE_PUBLICATIONS[k])));
}
// The wallet validates the entire testnet announcement, including unexpected
// fields. A malformed announcement must still select the testnet reader.
// Only `writes: 'off'` opens a wallet without a transport. A failed read or an
// answer this page does not recognize throws: an unpinned wallet still signs.
async function embeddedTransport() {
  const profile = await api('/portal/api/embedded-wallet/profile');
  if (profile?.writes === 'testnet-tp1') {
    const { writes, ...transport } = profile;
    return transport.profile === writes ? transport : { profile: writes };
  }
  if (profile?.testnet?.profile === 'held' && typeof profile.testnet.network === 'string' && profile.testnet.network) {
    return { profile: 'testnet-held', network: profile.testnet.network };
  }
  if (profile?.writes === 'off') return undefined;
  const rpc = profile?.writes === 'simulated-loopback' && typeof profile.rpcUrl === 'string' ? new URL(profile.rpcUrl) : null;
  if (rpc?.origin !== location.origin) throw new Error('The server’s embedded wallet settings were not recognized, so no wallet was opened.');
  return {
    profile: 'simulated-loopback',
    rpcUrl: rpc.href,
    network: String(profile.network ?? 'simulated'),
    resolveGithubUser: profile.githubLookup ? (username) => api('/portal/api/wallet-rpc/github-user', { username }) : undefined,
  };
}

const TP1_BOOT_KEYS = ['authorityUrl', 'bindingUrl', 'chainIdentity', 'network', 'pinVersion', 'profile', 'rpcUrl', 'writes'];
// Read once at boot, before any flow renders.
function detectSimulatedProfile() {
  profileRead = (async () => {
    const profile = await api('/portal/api/embedded-wallet/profile');
    if (profile?.writes === 'off' && profile?.testnet?.profile === 'held' && typeof profile.testnet.network === 'string' && profile.testnet.network) pageSdk = null;
    else if (profile?.writes === 'off' || profile?.writes === 'simulated-loopback') pageSdk = false;
    else if (profile?.writes === 'testnet-tp1') {
      const exact = typeof profile === 'object' && !Array.isArray(profile)
        && Reflect.ownKeys(profile).length === TP1_BOOT_KEYS.length && TP1_BOOT_KEYS.every((k) => Object.hasOwn(profile, k));
      if (exact) {
        const projected = Object.fromEntries(Object.entries(profile).filter(([k]) => k !== 'writes'));
        try {
          const { readTp1Transport } = await import('/portal/assets/embedded-wallet/tp1-pin.mjs');
          pageSdk = readTp1Transport(projected, location.origin).tp1 === true ? true : null;
        } catch {
          pageSdk = null;
        }
      } else pageSdk = null;
    } else throw new Error('The server’s embedded wallet settings were not recognized, so no wallet was opened.');
    const embeddedBase = 'This wallet runs only in this page. It is experimental, local-only and not security reviewed. Your recovery phrase and password stay in this page and are never sent to ChatGPT, an AI model or the DACS server.';
    const heldTestnet = profile?.writes === 'off' && profile?.testnet?.profile === 'held' && typeof profile.testnet.network === 'string' && profile.testnet.network;
    if (profile.writes === 'testnet-tp1') {
      $('wallet-network-note').textContent = pageSdk === true
        ? 'Payments on this Demos testnet server require the pinned embedded wallet below; this page refuses payments from an installed wallet extension.'
        : 'The server’s testnet wallet settings could not be verified, so no payment wallet is shown as ready.';
      $('embedded-wallet-note').textContent = pageSdk === true
        ? `${embeddedBase} Testnet purchases on this server require this embedded wallet for payments; this page refuses payments from an installed wallet extension. Sign-in and wallet linking work with either wallet.`
        : `${embeddedBase} The server’s testnet wallet settings could not be verified, so payments are not shown as available.`;
    } else if (heldTestnet) {
      $('wallet-network-note').textContent = 'Testnet payments are held on this server from both the wallet extension and the embedded wallet.';
      $('embedded-wallet-note').textContent = `${embeddedBase} It supports sign-in and wallet linking only. Testnet payments are held from both this wallet and any installed wallet extension.`;
    } else if (profile.writes === 'off') {
      $('embedded-wallet-note').textContent = `${embeddedBase} It supports sign-in and wallet linking only; payments are not enabled on this server, and this page never asks an installed wallet extension to pay.`;
    }
    simulatedProfile = profile.writes === 'simulated-loopback' && profile.evidenceMode === 'simulated-fixture';
    if (!simulatedProfile) return;
    const title = 'DACS wallet portal — SIMULATED offline fixture';
    document.title = title;
    $('portal-title').textContent = title;
    $('network-scope').textContent = 'SIMULATED offline fixture — not Demos testnet, no real funds, not ChatGPT.';
    $('wallet-network-note').textContent = 'This server uses a local SIMULATED fixture chain, not Demos testnet. A wallet extension’s network does not apply here; use the experimental embedded wallet below.';
    $('embedded-wallet-note').textContent = `${embeddedBase} This server uses a local SIMULATED fixture chain. The embedded wallet can simulate transfers. Purchases and listing publication are off.`;
  })();
  return profileRead.catch(() => {});
}

async function useEmbeddedWallet() {
  // Hidden while a wallet is opening or open; shown again after a failure.
  if ($('embedded-choice').hidden) return;
  walletSource = 'embedded';
  forgetConnection();
  onWalletChange?.();
  $('embedded-choice').hidden = true;
  $('embedded-panel').hidden = false;
  walletState('embedded_loading', 'Loading the experimental embedded wallet…');
  if (!document.querySelector('link[data-embedded-wallet]')) {
    document.head.append(el('link', { rel: 'stylesheet', href: '/portal/assets/embedded-wallet/embedded-wallet.css', 'data-embedded-wallet': 'true' }));
  }
  try {
    await profileRead;
    const transactionTransport = await embeddedTransport();
    embeddedWritesConfigured = transactionTransport?.profile === 'simulated-loopback';
    embeddedTestnetHeld = transactionTransport?.profile === 'testnet-held';
    const { openEmbeddedWallet } = await import('/portal/assets/embedded-wallet-bridge.mjs');
    if (walletSource !== 'embedded') return;
    embedded = await openEmbeddedWallet($('embedded-wallet'), { onPublicState: onEmbeddedState, onProviderReady: onEmbeddedProvider, transactionTransport, sdk: pageSdk });
    await embedded.ready;
  } catch (error) {
    // The person may have gone back to the extension while this was loading.
    if (walletSource === 'embedded') {
      walletState('embedded_unavailable', 'The experimental embedded wallet could not be loaded on this page.');
      $('embedded-choice').hidden = false;
    }
    throw error;
  }
}

async function useExtensionWallet() {
  if (walletSource !== 'embedded') return;
  embedded?.destroy();
  embedded = null;
  embeddedWritesConfigured = false;
  embeddedTestnetHeld = false;
  walletSource = 'extension';
  forgetConnection();
  onWalletChange?.();
  $('embedded-panel').hidden = true;
  $('embedded-choice').hidden = false;
  await findWallet();
}

const EMBEDDED_NO_WRITES = 'The experimental embedded wallet cannot send payments, publish listings or change identities.';
const EMBEDDED_HELD = 'Testnet writes from the experimental embedded wallet are held. The external security review is on hold. Nothing was signed or sent.';
// What else this page offers: the extension may publish or change identities,
// but its purchase payments are held (needPaymentNetwork).
const otherWallet = (writes) => (writes === 'payment'
  ? 'Payments from an installed wallet extension are held as well, so no wallet on this page can pay.'
  : 'Use the Demos wallet extension for this page.');
const EXTENSION_PAYMENT_HELD = 'Payments from an installed wallet extension are held: this page cannot verify which Demos network the extension would send on. Nothing was signed or sent.';

// Match the embedded session to the purchase before approval and again
// before sending. An installed extension reports no verifiable network.
function needPaymentNetwork(terms) {
  if (walletSource !== 'embedded' || provider?.isDacsEmbeddedWallet !== true) throw new Error(EXTENSION_PAYMENT_HELD);
  const session = provider.writeProfile?.() ?? null;
  const bound = terms?.domain ?? null;
  if (session?.profile === 'testnet-tp1') {
    if (session.evidenceMode === 'testnet-tp1-pinned' && bound?.mode === 'public-chain-read'
      && session.network === bound.network && session.chainIdentity === bound.chainIdentity) return;
    throw new Error('This wallet session does not match the testnet and chain in these terms. Nothing was signed or sent.');
  }
  if(terms?.protocol?.transportBinding?.source==='devnet-agreement-transport/v1'){
    if(bound?.mode==='public-chain-read'&&session?.profile==='devnet-agreement'&&session.evidenceMode==='explicit-pinned-transport-single-node'&&session.network===bound.network&&bound.chainIdentity===terms.protocol.transportBinding.chainIdentity&&sameSourceBinding(session.transportBinding,terms.protocol.transportBinding))return;
    throw new Error('This wallet source capability does not match the exact pin and domain in these approved terms. Nothing was signed or sent.');
  }
  if (bound?.mode !== 'simulated-fixture' || session?.profile !== 'simulated-loopback' || session.evidenceMode !== 'simulated-fixture' || session.network !== bound.network) {
    throw new Error(`This wallet session's network (${session?.network ?? 'unknown'}) is not the network this purchase is bound to (${bound?.network ?? 'unbound'}). Nothing was signed or sent.`);
  }
}

// The reviewed Demos wallet 0.5.7 source (pin cafb747) reads sign params[0] as
// the plain message string, so that is exactly what is sent. Source
// compatibility only: not confirmed against an installed wallet. Returns the
// signature string; with an effect, `{ signature }`, plus the server's answer as
// `submitted` when the embedded wallet has already submitted the signature.
async function walletSign(message, effect) {
  if (typeof message !== 'string') throw new Error('sign message must be a string');
  const embedded = walletSource === 'embedded' && provider.isDacsEmbeddedWallet === true;
  const res = await provider.request({ method: 'sign', params: [message], ...(embedded && effect && { effect }) });
  if (typeof res === 'string') return effect ? { signature: res } : res;
  envelopeError(res);
  const sig = res?.data?.signature ?? res?.data?.data ?? (typeof res?.data === 'string' ? res.data : null) ?? res?.signature;
  if (typeof sig !== 'string') throw new Error('wallet did not return a signature');
  if (!effect) return sig;
  return { signature: sig, ...(embedded && Object.hasOwn(res.data ?? {}, 'submitted') && { submitted: res.data.submitted }) };
}

// Only values under hash-named keys count; a bare 64-hex string elsewhere
// (for example an address in data) is never taken as a transaction hash.
function findHash(value, depth = 0) {
  // A bare string response, or {data: "<hash>"}, is accepted as a pointer too;
  // the server verifies it against the chain and rejects anything else.
  if (depth <= 1 && typeof value === 'string') return /^(0x)?[0-9a-fA-F]{64}$/.test(value) ? value : null;
  if (depth > 4 || value == null || typeof value !== 'object') return null;
  for (const key of ['hash', 'txHash', 'transactionHash']) {
    if (typeof value[key] === 'string' && /^(0x)?[0-9a-fA-F]{64}$/.test(value[key])) return value[key];
  }
  for (const key of ['data', 'response', 'result']) {
    const hit = findHash(value[key], depth + 1);
    if (hit) return hit;
  }
  return null;
}

// `recheck` says whether the page shows the button that the last sentence names.
const UNKNOWN_OUTCOME = {
  payment: (hash, order, recheck = false) => `Payment outcome unknown: the wallet may have sent transaction ${hash}. It was not retried. Do not start another payment. Keep your order number: ${order}.${recheck ? ' Use “Re-check DACS steps” to check again.' : ''}`,
};

// The pinned wallet answers these before it signs anything.
const NOTHING_SIGNED = new Set(['user_rejected', 'held_for_review']);
// A wallet that was locked, signed something else, timed out waiting or could not save never proves that nothing was sent.
const NEVER_PROVES = /^(?:locked|payload_mismatch|tp1_fence_timeout)$|^eb_/;
const senderFor = (proof, evidence) => (tx, options) => walletSend(tx, { ...options, proof, evidence });
async function emptyHistory(wallet, lane) {
  try {
    const res = await wallet.request({ method: 'readEffectHistory', params: [{ lane }] });
    return res?.success === true && res.data?.lane === lane && !res.data.hash && !findHash(res.data)
      && Array.isArray(res.data.records) && res.data.records.length === 0;
  } catch { return false; }
}

// The pinned wallet keeps a record of each send, so this browser must be able to note the payment before asking it.
const notesPayments = () => provider?.writeProfile?.()?.profile === 'testnet-tp1';
const walletChanged = (expected, embedded = true) => Object.assign(new Error(
  `The wallet was changed before it was asked, so no wallet was asked. Connect the ${embedded ? 'embedded wallet' : 'wallet'}${expected ? ` ${expected}` : ' for this purchase'} to continue.`
), { code: 'wallet_changed', notAsked: true });
function requireSameWallet(checked, checkedAddress, expected, terms, embedded = true) {
  if (!checked || provider !== checked || !checkedAddress || address !== checkedAddress) throw walletChanged(expected, embedded);
  if (terms) { try { needPaymentNetwork(terms); } catch { throw walletChanged(expected, true); } }
}

const NO_APPROVAL = 'This browser has no record of the terms you approved, so the payment cannot be checked.';
const OTHER_NETWORK = 'The connected wallet cannot be matched to the network of the purchase you approved.';
const CHECK_STATUS = 'Your wallet was not asked for the payment this time. A payment for this purchase may already have been sent. Do not buy it again. Check the purchase status in ChatGPT. Also look in your wallet\'s history for this payment; if it is there, keep its transaction hash. Start a new purchase only if the purchase status tells you to.';
// The statuses in which a purchase ends: no payment follows, so its approval record is removed.
const ENDED = new Set(['settled_verified', 'payment_failed', 'payment_mismatch', 'expired', 'terms_changed', 'cancelled', 'superseded', 'agreement_rejected']);

// Stops an attempt before the wallet is asked for the payment. This page cannot know whether another tab or an earlier
// attempt already asked for one, so every refusal sends the buyer to the purchase status.
function refuse(reason, code) {
  const firstBrowser = reason === NO_APPROVAL ? ' You can also open this purchase in the browser where you approved it.' : '';
  throw Object.assign(new Error(`${reason} ${CHECK_STATUS}${firstBrowser}`), code ? { code } : {});
}

async function walletSend(tx, { kind = 'payment', effect, proof, beforeAsk, evidence } = {}) {
  const checked = provider, checkedAddress = address;
  let approved = null;
  if (kind === 'payment') {
    try { approved = approvedPayments.read(effect?.operationId); matchApproved(approved, tx, checkedAddress); } catch (error) { refuse(error.message); }
  }
  const request = { method: 'sendTransaction', params: [tx] };
  if (effect && walletSource === 'embedded' && checked?.isDacsEmbeddedWallet === true) request.effect = effect;
  const id = effect?.operationId, nonce = tx.content?.nonce;
  // This page may close before the wallet answers, so the payment is noted before the wallet is asked.
  const noted = notesPayments();
  const check = () => {
    requireSameWallet(checked, checkedAddress, approved?.payer ?? checkedAddress, approved && approvedTerms(approved));
    try { beforeAsk?.(); } catch (error) { throw Object.assign(error, { notAsked: true }); }
  };
  const refresh = async () => {
    if (noted && kind === 'payment') {
      if (typeof effect?.approvalRefresh !== 'function' || await effect.approvalRefresh() !== true) {
        throw Object.assign(new Error('Payment stays held. Check the saved purchase. Do not pay again.'), { notAsked: true });
      }
      requireSameWallet(checked, checkedAddress, approved.payer, approvedTerms(approved));
    }
  };
  const send = async () => {
    if (proof && noted) proof.pending = () => {
      const note = paymentNotes.read(id);
      return note && note.nonce === nonce && note.txHash === null;
    };
    if (proof) proof.asked = true;
    const res = await checked.request(request);
    if (proof && noted && res?.success === false && res.data?.lease) proof.lease = { state: res.data.lease, nonce };
    // An answer with another nonce names another transfer that the wallet keeps, so its hash is not noted.
    const named = res?.data?.nonce ?? null, own = named === nonce, other = named !== null && !own;
    // The embedded wallet's broadcast may have reached the node: never retried.
    // The hash is noted and shown, and it goes to the server with the report of this error. Without a nonce it is `unconfirmed`: the page
    // never reports it by itself. One that is not known to be this payment's own is kept apart from `txHash` as `reportedHash`.
    if (res?.success === false && res.error?.code === 'outcome_unknown') {
      const hash = typeof res.data?.hash === 'string' ? res.data.hash : 'unknown', found = other ? null : findHash(res.data);
      paymentNotes.write(id, { nonce, txHash: found, ...(found && !own && { unconfirmed: true }) });
      const error = Object.assign(new Error(UNKNOWN_OUTCOME[kind](hash, id)), { txHash: hash === 'unknown' ? null : hash }, { outcomeUnknown: true });
      if (error.txHash && (other || (noted && !own))) Object.assign(error, { txHash: null, reportedHash: hash });
      throw error;
    }
    // Any other failure keeps the note this call made: it may name an earlier attempt, or come after the confirm request.
    if (proof && res?.success === false) {
      const code = res.error?.code, state = res.data?.state;
      const held = state === undefined || state === 'held';
      const empty = noted && await emptyHistory(checked, JSON.stringify(['pay', id, nonce]));
      proof.empty = !proof.blocked && empty && held && typeof code === 'string' && !NEVER_PROVES.test(code) && !findHash(res);
      proof.local = proof.empty && code !== 'busy';
      proof.busyBeforeSign = proof.empty && walletSource === 'embedded' && checked?.isDacsEmbeddedWallet === true && res.data === null && code === 'busy';
      if (proof.local && proof.pending?.()) paymentNotes.clear(id);
    } else if (noted && res?.success === false && NOTHING_SIGNED.has(res.error?.code)) paymentNotes.clear(id);
    envelopeError(res);
    const txHash = other ? null : findHash(res);
    if (noted) paymentNotes.write(id, { nonce, txHash });
    return txHash;
  };
  if (noted) return paymentNotes.once(id, nonce, send, check, evidence, refresh);
  paymentNotes.refuseNoted(id);
  check();
  return send();
}

// ---------------- server API ----------------
const viewReceivedAt = new WeakMap();
const steadyNow = () => (typeof globalThis.performance?.now === 'function' ? performance.now() : NaN);
const readableServerTime = (value) => Number.isSafeInteger(value) && value > 0;
const copyViewClock = (from, to) => { if (from && viewReceivedAt.has(from)) viewReceivedAt.set(to, viewReceivedAt.get(from)); return to; };
async function signatureRead(path, body) {
  const clock = typeof globalThis.performance?.now === 'function' ? steadyNow : Date.now;
  const started = clock();
  const signal = globalThis.AbortSignal?.timeout?.(10_000);
  let timer, stop;
  const late = new Promise((_, reject) => {
    stop = () => reject(new Error('Purchase status is unknown. Check the purchase before trying again.'));
    if (signal) signal.addEventListener('abort', stop, { once: true });
    else timer = setTimeout(stop, 10_000);
  });
  try {
    const answer = await Promise.race([api(path, body, signal), late]);
    const elapsed = clock() - started;
    if (signal?.aborted || !(elapsed >= 0 && elapsed < 10_000)) throw new Error('Purchase status is unknown. Check the saved purchase.');
    return answer;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', stop);
  }
}
async function api(path, body, signal) {
  const purchaseRead = /^\/portal\/api\/purchase\/[^/]+\/view$/.test(path);
  const reportRead = showcaseReportView && /^\/portal\/api\/purchase\/[^/]+\/(view|report|protocol\/recheck|auto\/recheck)$/.test(path);
  try {
    const response = await fetch(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body ?? {}), ...(signal && { signal }), credentials: 'same-origin' });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw Object.assign(new Error([data.message || `request failed (${response.status})`, data.buyerFunding?.message].filter(Boolean).join(' ')), { code: data.error });
    if (path.endsWith('/wallet-check') && response.status !== 200) throw new Error('The signature check is incomplete.');
    // The ledger is drawn as it is, so each of its texts becomes one plain line here.
    if (data.showcaseProgress) data.showcaseProgress = JSON.parse(JSON.stringify(data.showcaseProgress), (_key, value) => (typeof value === 'string' ? sellerTextLine(value) : value));
    // Every purchase status read carries evidence; an unreadable body (read as {} above) is a failed read.
    if (purchaseRead && (typeof data?.status !== 'string' || !data.status)) throw new Error('The response carried no purchase status.');
    if (reportRead && !data.evidence) throw new Error('the response carried no purchase status');
    if (reportRead && $('purchased-report')) renderPurchasedReport($('purchased-report'), data.evidence?.protocol);
    if (data && typeof data === 'object' && readableServerTime(data.serverNow)) {
      const at = steadyNow();
      if (Number.isFinite(at)) viewReceivedAt.set(data, at);
    }
    return data;
  } catch (error) {
    if (reportRead && signal?.reason !== 'recheck_timeout' && $('purchased-report')) renderPurchasedReport($('purchased-report'), null, `Fresh purchase status read failed: ${error.message}`);
    if (purchaseRead) {
      const message = sellerTextLine(error.message);
      const text = error.code === 'buyer_access_closed' ? message : `Purchase status is unknown. ${message}`;
      throw Object.assign(new Error(text), { code: error.code, status: error.status, indeterminate: error.indeterminate });
    }
    throw error;
  }
}

// Re-check DACS steps in short polls. The server answers within about a
// second with the settled result or the current pending view; each pending
// view goes to onPending as it arrives. Polling stops at the deadline (about
// the old 70 s long-poll bound, inside a tunnel's 100 s response limit) and
// returns the latest view marked deadlineReached. The server runs one
// workflow per purchase. A recheck may continue an order that was already started.
async function recheckPurchase(id, token, { onPending = null, deadlineMs = 90000, now = () => Date.now(), resume = false, resumeSuspensionId } = {}) {
  const deadline = now() + deadlineMs;
  let first = true, last = null;
  for (;;) {
    const remaining = deadline - now();
    if (remaining <= 0) return copyViewClock(last, { ...(last ?? {}), poll: { ...(last?.poll ?? {}), pending: true, deadlineReached: true } });
    const body = first && resume ? { token, resume: true, ...(resumeSuspensionId ? { resumeSuspensionId } : {}) } : { token };
    first = false;
    const controller = typeof AbortController === 'function' ? new AbortController() : null;
    let timer;
    const timedOut = Symbol('timeout');
    const request = Promise.resolve().then(() => api(`/portal/api/purchase/${id}/protocol/recheck`, body, controller?.signal));
    request.catch(() => {});
    const view = await Promise.race([
      request,
      new Promise((resolve) => { timer = setTimeout(() => { controller?.abort('recheck_timeout'); resolve(timedOut); }, remaining); }),
    ]).finally(() => clearTimeout(timer));
    if (view === timedOut) return copyViewClock(last, { ...(last ?? {}), poll: { ...(last?.poll ?? {}), pending: true, deadlineReached: true } });
    last = view;
    if (!view.poll?.pending) return view;
    if (now() >= deadline) return copyViewClock(view, { ...view, poll: { ...view.poll, deadlineReached: true } });
    onPending?.(view);
    await new Promise((resolve) => setTimeout(resolve, Math.max(0, Math.min(1000, deadline - now()))));
  }
}

const fragment = new URLSearchParams(location.hash.slice(1));
// Remove the handoff token from the address bar and history.
if (location.hash) history.replaceState(null, '', location.pathname);
const path = location.pathname.split('/').filter(Boolean); // ['portal', kind, id]

// The simulated wallet can pay and change identities. The pinned testnet
// wallet supports native payments only.
function needWallet({ writes = false } = {}) {
  if (writes && walletSource === 'embedded') {
    // Locked: no session yet, so the server profile decides; unlocked: the
    // session's own write profile must agree.
    const profile = provider ? provider.writeProfile?.() : null;
    if (profile?.held || (!provider && embeddedTestnetHeld)) throw new Error(`${EMBEDDED_HELD} ${otherWallet(writes)}`);
    const methods = provider ? profile?.methods : embeddedWritesConfigured ? WRITE_METHODS : null;
    const allowed = (writes === 'payment' && methods?.includes('sendTransaction'))
      || (writes === 'identity' && methods?.includes('removeWeb2Identity'));
    if (!allowed) throw new Error(`${EMBEDDED_NO_WRITES} ${otherWallet(writes)}`);
  }
  if (!address) throw new Error('connect your wallet first');
}

const run = (fn) => async () => {
  try {
    await fn();
  } catch (error) {
    log(error.message, 'bad');
  }
};

// Action buttons lock every portal action while a request or wallet prompt is
// in flight (no double signature prompts) and unlock after ordinary failures.
// Secondary actions (cancel) never reach the wallet; they are marked apart
// from the step actions but share the same lock.
let busy = false;
let onClickError = null;
const LOCKABLE = 'button[data-action], button[data-secondary-action]';
function action(label, fn, { cls = 'primary', step, secondary = false, id } = {}) {
  const button = el('button', { class: cls, type: 'button', [secondary ? 'data-secondary-action' : 'data-action']: 'true', ...(step ? { 'data-publish-step': step } : {}), ...(id ? { id } : {}) }, label);
  button.addEventListener('click', locked(fn));
  return button;
}
// Runs `fn` under that lock, for a click or for the page itself.
function locked(fn) {
  return async () => {
    if (busy) return;
    busy = true;
    const all = [...document.querySelectorAll(LOCKABLE)];
    for (const b of all) b.disabled = true;
    try {
      await fn();
    } catch (error) {
      log(error.message, 'bad');
      if (typeof error?.bootstrapCode === 'string' && error.bootstrapCode) log(`Bootstrap code: ${sellerTextLine(error.bootstrapCode)}`, 'bad');
      await onClickError?.(error);
    } finally {
      busy = false;
      // Re-enable only buttons still on the page; a re-render replaces them.
      for (const b of document.querySelectorAll(LOCKABLE)) b.disabled = false;
    }
  };
}

// Evidence labels come only from what the server recorded; a configured
// network name alone never implies live evidence.
const MODE_TEXT = {
  'simulated-fixture': 'SIMULATED fixture (not live Demos testnet)',
  'public-chain-read': 'public Demos chain read',
  'public-directory-read': 'public directory read',
};
const modeText = (mode) => (mode ? MODE_TEXT[mode] ?? mode : 'no chain evidence recorded yet');
function simulatedBanner(simulated) {
  return simulated
    ? el('p', { class: 'warn', role: 'status' }, 'SIMULATED: this evidence comes from local fixture services, not the live Demos testnet. No real funds or chain writes are involved.')
    : null;
}
const compact = (...nodes) => nodes.filter(Boolean);
const fmtTime = (ms) => (Number.isFinite(ms) ? new Date(ms).toLocaleString() : '(not set)');

// ---------------- flows ----------------
async function authorizeFlow(uid) {
  const view = await api(`/portal/authorize/${uid}/api/view`);
  const go = action(simLabel('Sign in and allow'), async () => {
    needWallet();
    const challenge = await api(`/portal/authorize/${uid}/api/challenge`, { address });
    log('Sign the login challenge in your wallet.');
    const signature = await walletSign(challenge.message);
    const done = await api(`/portal/authorize/${uid}/api/complete`, { challengeId: challenge.challengeId, signature });
    log('Signed in. Returning to ChatGPT…', 'ok');
    location.assign(done.redirectTo);
  });
  flow(
    el('h2', {}, sim('Link your DACS account')),
    details([['Requesting app', view.clientName], ...(view.clientNote ? [['Warning', view.clientNote]] : []), ['Returns to', view.redirectOrigin], ['Resource', view.resource]]),
    el('p', {}, 'Requested permissions:'),
    el('ul', {}, ...view.scopes.map((s) => el('li', {}, `${s.description} (${s.scope})`))),
    el('p', { class: 'muted' }, 'Signing proves you control this wallet. It does not move funds.'),
    go,
  );
}

async function linkFlow() {
  // The fragment is stripped from the address bar on first load, so keep the
  // link for this tab to render its true state after a reload.
  let body = null;
  const opened = Boolean(fragment.get('n'));
  if (opened) {
    body = { accountId: fragment.get('a'), expires: Number(fragment.get('e')), nonce: fragment.get('n'), token: fragment.get('t') };
    sessionStorage.setItem('dacs:link', JSON.stringify(body));
  } else {
    try {
      body = JSON.parse(sessionStorage.getItem('dacs:link') ?? 'null');
    } catch {
      body = null;
    }
  }
  const ended = (title, text) => flow(el('h2', {}, sim(title)), el('p', {}, text));
  if (!body) return ended('Wallet link unavailable', 'This page was opened without a complete link. Ask ChatGPT for a new wallet link (start_wallet_link).');
  const show = (state) => {
    if (state.state === 'used') return ended('Wallet link already used', 'This one-time link has already linked a wallet. Ask ChatGPT for a new link to add another wallet.');
    if (state.state === 'expired') return ended('Wallet link expired', `This link expired at ${new Date(state.expiresAt).toLocaleString()}. Ask ChatGPT for a new link.`);
    return flow(
      el('h2', {}, sim('Link a wallet to your account')),
      details([['Account', state.accountId], ['Wallets on this account', state.accountWallets], ['Link expires', new Date(state.expiresAt).toLocaleString()]]),
      el('p', { class: 'muted' }, 'Only continue if you started this from your own ChatGPT conversation. This link works once.'),
      action(simLabel('Sign and link'), async () => {
        needWallet();
        const challenge = await api('/portal/api/link/challenge', { ...body, address });
        const signature = await walletSign(challenge.message);
        const done = await api('/portal/api/link/complete', { ...body, challengeId: challenge.challengeId, signature });
        log(done.alreadyLinked ? 'This wallet was already linked.' : `Linked ${done.address}.`, 'ok');
        ended('Wallet linked', 'This one-time link is now used. You can return to ChatGPT.');
      }),
    );
  };
  // Without a code the server answers only a browser that gave this link's code before; null asks for the code.
  const viewLink = (proof) => api('/portal/api/link/view', { ...body, ...proof }).catch((error) => {
    if (error.code !== 'not_found') throw error;
    return null;
  });
  const known = opened ? null : await viewLink();
  if (known) return show(known);
  // The code goes only into this one request: never into the address, the tab's storage or a log.
  const code = el('input', { id: 'link-code', type: 'text', autocomplete: 'off', autocapitalize: 'none', spellcheck: 'false' });
  const submit = action('Continue', async () => {
    const state = await viewLink({ proofCode: code.value.trim().toLowerCase() });
    if (!state) throw new Error('This link and code do not match. Check the code, or ask ChatGPT for a new link.');
    show(state);
  });
  code.addEventListener('keydown', (event) => {
    // Key code 229 is a key that an input method still composes with, also where isComposing is already false.
    if (event.key !== 'Enter' || event.isComposing || event.keyCode === 229 || event.repeat || submit.disabled) return;
    event.preventDefault();
    submit.click();
  });
  flow(
    el('h2', {}, sim('Link a wallet to your account')),
    el('p', {}, 'Enter the link code that ChatGPT showed with this link.'),
    el('label', { for: 'link-code' }, 'Link code'),
    code,
    submit,
  );
}

// DACS protocol purchase (offline fixture builds): what each layer means is
// stated separately; none of them is shown as "done" for another.
const LAYER_TEXT = {
  transfer: { 'observed-by-one-rpc-tuple-only': 'Observed by one RPC node (tuple-only; finality not established)', 'not-observed': 'Not observed' },
  dacsPurchase: { 'payment-evidence-verified': 'Evidenced: seller-signed DACS-4 payment evidence verified at its canonical address for your transaction, block and amount', 'not-evidenced': 'Not evidenced yet' },
  service: { 'test-report-delivered-and-verified': 'Delivered: the test report verifies on chain', 'not-delivered': 'Not delivered yet', 'not-confirmed': 'Paid, delivery not confirmed yet' },
  completedCopies: { 'both-copies-verified': 'Both completed DACS-5 copies verified (yours and the seller\'s)', 'not-exchanged': 'Not exchanged yet' },
  humanAcceptance: { 'not-recorded': 'Not recorded: your counter-signature records protocol completion, not satisfaction with the service' },
};
// The seller's delivery evidence is a separate, later write: the report can
// verify while its evidence is still pending, did not verify, or is not
// published by this profile. Shown apart so "Delivered" never implies it.
const EVIDENCE_TEXT = {
  'native-read-back': 'Verified: the seller\'s delivery evidence read back on chain',
  'pending-readback': 'Not read back yet; checking the purchase again re-reads it',
  'held-evidence-rejected': 'Did not verify against the delivered report',
  'deferred-to-explicit-sdk-finaliser': 'Not published in this purchase profile',
};
// "Delivered", and that a report verifies, stand only with a report that verified.
const reportFailed = (delivery) => !delivery || delivery.reportOmitted === 'hash-mismatch';
const serviceText = (p) => (p.layers.service === 'test-report-delivered-and-verified' && reportFailed(p.delivery) ? 'Not confirmed: there is no report that verifies' : LAYER_TEXT.service[p.layers.service]);
// The first sentence of the client's next step when it says that the report verifies.
const REPORT_VERIFIES = /^(?:The (?:purchased )?report|Payment evidence and the delivered test report)\b.*?\bverif(?:y|ies)\b[^.]*\.\s*/;
const nextText = (next, p) => (next && p && reportFailed(p.delivery) ? next.replace(REPORT_VERIFIES, 'There is no report that verifies. ') : next);
function deliveryEvidenceText(delivery) {
  const text = EVIDENCE_TEXT[delivery?.evidencePublication] ?? 'Unknown';
  return delivery?.evidenceHold?.reason ? `${text} (${sellerTextLine(delivery.evidenceHold.reason)})` : text;
}
// Complete-profile stage ledger: achieved (simulated) and held stages apart.
const DEVNET_STAGE_TEXT = { 'achieved-simulated': 'Achieved (SIMULATED loopback fixture only)', pending: 'Not reached yet', stopped: 'Stopped' };
function devnetNodes(d) {
  const t = d.target ?? {};
  return el('div', { id: 'dacs-devnet' },
    el('p', { class: 'warn', role: 'note' }, `Target ${t.label} (${t.rpcOrigin}): live execution held. Its observed chain identity is not a trusted pin. This purchase ran on the ${d.execution} fixture.`),
    details(d.stages.map((s) => [s.stage, s.status === 'held' ? `Held: ${s.reason}` : DEVNET_STAGE_TEXT[s.status] ?? s.status])));
}
function nativeSourceLabels(p, evidence, termsProtocol) {
  const nativeCommit = p?.commitment?.substrate === 'source-native-one-node' || termsProtocol?.sellerCommitment === 'dacs-chatgpt-plugin/devnet-native-seller-commitment/v1';
  const fixtureCommit = p?.commitment?.substrate === 'simulated-fixture', fixtureDir = evidence?.directoryMode === 'simulated-fixture';
  const badReport = reportFailed(p?.delivery) || (p?.layers?.service !== undefined && p.layers.service !== 'test-report-delivered-and-verified');
  const completed = p?.stage === 'completed' && !badReport, evidenceSaved = (p?.delivery?.evidencePublication === 'native-read-back' || p?.stage === 'delivered') && !badReport;
  const deliveryReady = (p?.stage === 'delivery-ready' || p?.stage === 'awaiting-countersignature' || p?.stage === 'bundle-rejected') && !badReport;
  const reportClaimed = badReport && (['completed', 'delivered', 'delivery-ready', 'awaiting-countersignature', 'bundle-rejected'].includes(p?.stage) || p?.delivery?.evidencePublication === 'native-read-back');
  const copyFact = p?.layers?.completedCopies === 'both-copies-verified' ? ' Both completed copies verified.' : '';
  const stageNote = completed ? 'Delivery and both completed copies verified.' : evidenceSaved ? 'Delivery and its evidence are saved on one node; completion is deferred.' : deliveryReady ? 'Report delivered. Both completed copies have not been verified.' : reportClaimed ? `This view cannot verify the report.${copyFact}` : 'Delivery and completion are not yet verified.';
  const saved = [p?.agreement && 'Agreement', p?.commitment && 'seller commitment'].filter(Boolean);
  const savedNote = saved.length ? `Saved: ${saved.join(' and ')}.` : 'No order record is saved yet.';
  const anchors = nativeCommit ? `Planned: native Agreement CREATE and native seller commitment on pinned source (one node). ${savedNote}` : fixtureCommit ? `Planned: native Agreement CREATE on pinned source; seller commitment on SIMULATED fixture. ${savedNote}` : `Planned: native Agreement CREATE on pinned source; separate seller commitment. ${savedNote}`;
  const lead = nativeCommit ? 'Source-pinned native Agreement, native seller commitment and DEM transport.' : fixtureCommit ? 'Source-pinned native Agreement and DEM transport; mixed SIMULATED seller commitment.' : 'Source-pinned native Agreement and DEM transport.';
  const fixtures = fixtureDir && fixtureCommit ? '; directory and seller commitment are TEST fixtures' : fixtureDir ? '; directory is a TEST fixture' : fixtureCommit ? '; seller commitment is a TEST fixture' : nativeCommit ? ', native seller commitment' : '';
  const tail = completed ? 'finality and human acceptance are not established. Delivery and completion verified.' : evidenceSaved ? 'finality and human acceptance are not established. Delivery evidence is saved; completion is not established.' : deliveryReady ? 'finality and human acceptance are not established. Report delivered; both completed copies are not verified.' : reportClaimed ? `finality and human acceptance are not established. This view cannot verify the report.${copyFact}` : 'finality, delivery, completion and human acceptance are not established.';
  return { anchors, limits: `${lead} Single-node inclusion is not consensus finality. ${stageNote} Source capability is not supplied live authority or independent review.`, heading: fixtureCommit ? 'Native payment observation (mixed fixture commitment)' : 'Native payment observation (single RPC node, tuple-only)', banner: `Explicit source-pinned native Agreement and DEM transport${fixtures}. One node observed the tuple; ${tail}` };
}
function protocolNodes(p, showNext = true, sourceBinding = null, evidence = null, termsProtocol = null) {
  if (!p) return [];
  const sourceLabels = sourceBinding ? nativeSourceLabels(p, evidence, termsProtocol) : null;
  const rows = [
    ['DACS job', p.jobId],
    ['DACS step', p.stage],
    ['Seller agent', `${p.sellerAgent} (seller acts as phase orchestrator)`],
    ['Anchors', sourceLabels ? sourceLabels.anchors : `${p.substrate} — SIMULATED fixture substrate, not Demos storage`],
  ];
  if (p.agreement) rows.push(['Agreement', `${p.agreement.hash} (signed by you and the seller)`], ['Committed payee', p.agreement.payee], ['Committed amount', `${p.agreement.price.amount} DEM (${p.agreement.price.amountOs} OS)`]);
  if (p.deliveryDeadline) rows.push(['Delivery deadline', p.deliveryDeadline.deadlineIso], ['Deadline elapsed', `${Math.floor(p.deliveryDeadline.pastDueMs / 1000)} seconds`]);
  if (p.commitment) rows.push(['Seller commitment', `${p.commitment.contentHash} by ${p.commitment.signer}, read back independently`]);
  const layers = [
    ['Transfer', LAYER_TEXT.transfer[p.layers.transfer]],
    ['DACS purchase', LAYER_TEXT.dacsPurchase[p.layers.dacsPurchase]],
    ['Service', serviceText(p)],
    ...(p.delivery ? [['Delivery evidence', deliveryEvidenceText(p.delivery)]] : []),
    ['Completed bundle', LAYER_TEXT.completedCopies[p.layers.completedCopies]],
    ['Human acceptance', LAYER_TEXT.humanAcceptance[p.layers.humanAcceptance]],
  ];
  return [
    el('h3', {}, 'DACS purchase'),
    details(rows),
    p.deliveryDeadline?.message ? el('p', { id: 'delivery-deadline-observation', class: 'warn', role: 'note' }, p.deliveryDeadline.message) : null,
    p.deliveryDeadline?.laterDelivery ? el('p', { id: 'delivery-deadline-later-delivery', role: 'note' }, p.deliveryDeadline.deliveryMessage) : null,
    el('div', { id: 'dacs-layers' }, details(layers)),
    el('p', { id: 'dacs-limits', class: 'warn', role: 'note' }, sourceLabels ? sourceLabels.limits : 'Offline fixture only: anchors are a SIMULATED substrate, DACS-2 vetting is not performed, and finality is not independently established.'),
    p.devnet ? devnetNodes(p.devnet) : null,
    p.lastAttempt && p.lastAttempt.outcome !== 'verified' && p.lastAttempt.outcome !== 'anchored' && p.lastAttempt.outcome !== 'accepted' && p.lastAttempt.outcome !== 'ready'
      ? el('p', { class: 'muted' }, `Last DACS step: ${p.lastAttempt.step} ${p.lastAttempt.outcome}${p.lastAttempt.causeCode ? ` (${p.lastAttempt.causeCode})` : ''}.${p.lastAttempt.reason ? ' Its saved reason is not shown, because the seller or the operator may have written it.' : ''}`)
      : null,
    showNext && p.next ? el('p', {}, sellerTextLine(nextText(p.next, p))) : null,
  ].filter(Boolean);
}

async function purchaseFlow(id) {
  const token = fragment.get('t') || sessionStorage.getItem(`dacs:${id}`);
  if (token) sessionStorage.setItem(`dacs:${id}`, token);
  // Only the wallet bound to this purchase signs any of its DACS messages.
  const needBoundWallet = (t) => {
    if (address !== t.buyer.wallet) throw new Error('connect the wallet bound to this purchase');
  };
  const purchaseTime = (view) => {
    const received = view && viewReceivedAt.get(view);
    if (!readableServerTime(view?.serverNow) || !Number.isFinite(received)) return NaN;
    const elapsed = steadyNow() - received;
    return Number.isFinite(elapsed) && elapsed >= 0 ? view.serverNow + elapsed : NaN;
  };
  const signatureTime = view => view.serverNow === undefined && view.terms?.protocol?.wireProfile === undefined ? Date.now() : purchaseTime(view);
  const agreementCurrent = (view) => {
    const agreement = view.evidence?.protocol?.agreement;
    if (!agreement && view.terms?.protocol?.wireProfile === undefined) return true;
    return Number.isSafeInteger(agreement?.deadline) && purchaseTime(view) < agreement.deadline;
  };
  const needAgreementTime = (view) => {
    if (!agreementCurrent(view)) throw Object.assign(new Error('The Agreement deadline has passed or cannot be verified. Check the purchase status.'), { code: 'approval_consumed' });
  };
  const sameSigner = (t, network = false) => {
    const checked = provider, checkedAddress = address;
    let asked = false;
    return () => {
      try { requireSameWallet(checked, checkedAddress, t.buyer.wallet, network ? t : null, network); asked = true; }
      catch (error) { throw asked ? Object.assign(error, { message: 'The wallet was changed, so it was not asked for the next signature.' }) : error; }
    };
  };
  // The Agreement broker waits before each of its requests, so the wallet is compared again at the request itself.
  const brokerSign = (sameWallet) => (message) => signStep(message, sameWallet, 'brokerSession');
  const brokerWallet = (sameWallet) => ({ request: (request) => { sameWallet(); return provider.request(request); } });
  // Step-by-step signing is for purchases without the SDK, on a page that knows its profile.
  const needStepByStep = (t) => {
    if (typeof pageSdk !== 'boolean') throw Object.assign(new Error('This page could not read its wallet profile, so nothing is signed. Reload the page to try again.'), { code: 'profile_unknown' });
    if (pageSdk || t.protocol?.wireProfile !== undefined) throw Object.assign(new Error('This purchase cannot be signed step by step. It needs the one purchase start in the embedded wallet.'), { code: 'sdk_purchase_start_only' });
  };
  // The saved approval of this purchase, for a wallet session on the approved network.
  function approvedRecord() {
    const record = approvedPayments.read(id);
    if (!record) throw new Error(NO_APPROVAL);
    try { needPaymentNetwork(approvedTerms(record)); } catch { throw new Error(OTHER_NETWORK); }
    return record;
  }
  // Compares the text to sign with the terms on the page and with an approval this browser already holds.
  function newApproval(terms, termsHash, message) {
    const record = approvedPayment({ id, terms, termsHash, address, message }), earlier = approvedPayments.read(id);
    if (earlier && JSON.stringify(earlier) !== JSON.stringify(record)) throw new Error('The text to sign does not match the terms shown (earlier approval).');
    return record;
  }
  // The plan step can outlive its request (seller approvals can hold it past a
  // tunnel's response limit; the server then answers 202 plan_in_progress),
  // and the server runs one per purchase. Every attempt, after an error or a
  // reload alike, reads the purchase status before anything is signed, and
  // continues from a plan saved meanwhile: the server returns a saved plan as
  // it is, without a signature.
  const unsignedAgreement = view => view.agreementSignatureSaved === false && view.agreementWaitingForSeller === false && view.delivery === null
    && !view.evidence?.outcomeUnknown && view.evidence?.protocol?.stage === 'agreement-signing'
    && !view.evidence.protocol.notSaved && Number.isSafeInteger(view.agreementSigningRevision)
    && view.agreementSigningRevision > 0 && view.agreementSigningRevision === view.evidence.protocol.revision;
  async function savedPlan() {
    return readPlan({ clicked: true });
  }
  async function readPlan({ clicked = false, refusal }) {
    const view = await signatureRead(`/portal/api/purchase/${id}/view`, { token });
    const p = view.evidence?.protocol, pending = view.status === 'agreement_pending' && !view.evidence?.outcomeUnknown;
    // A token-only plan request resumes a saved pause. Leave that step to the next click.
    const paused = !clicked && (STOP_REFUSALS.has(refusal) || refusal === 'seller_suspended'
      || view.writesSuspended === true || view.writesStopped === true || view.sellerSuspension);
    if (paused || !pending || view.agreementSignatureSaved === true) {
      render(view);
      return false;
    }
    if (p?.stage === 'agreement-signing') {
      if (!unsignedAgreement(view)) { render(view); return false; }
      log('The Agreement plan is saved; continuing from it. Nothing before the Agreement is signed again.');
      return api(`/portal/api/purchase/${id}/agreement/plan`, { token });
    }
    return null;
  }
  async function planAgreement(t, sameWallet = sameSigner(t, true)) {
    needStepByStep(t);
    const identity = await api(`/portal/api/purchase/${id}/agreement/identity`, { token, address });
    // Check the delegation against these purchase terms before the wallet
    // signs anything; a mismatch throws and nothing is signed.
    const delegation = identity.signRequest.delegation ? checkSellerSessionDelegation(identity.signRequest.delegation, t) : null;
    log('Sign your identity presentation in your wallet (no funds move).');
    sameWallet();
    const presentation = await signStep(identity.signRequest.message, sameWallet, 'identity');
    let delegationSignature;
    if (delegation) {
      log(describeSellerSessionDelegation(delegation));
      log('Sign this app-session authorization in your wallet.');
      sameWallet();
      delegationSignature = await signStep(identity.signRequest.delegation.message, sameWallet, 'delegation');
    }
    try {
      const planned = await api(`/portal/api/purchase/${id}/agreement/plan`, { token, signature: presentation, delegationSignature });
      // 202: the step is still running on the server.
      if (!planned.signRequest) throw Object.assign(new Error(planned.message || 'the Agreement plan step is still running'), { code: planned.error ?? 'plan_in_progress', indeterminate: true });
      return planned;
    } catch (error) {
      const saved = await readPlan({ refusal: error.code }).catch(() => null);
      if (saved === false) return false;
      if (saved) return saved;
      // Only a 202 or an answer that never arrived can leave the step
      // running; a refusal the server gave (it carries a code) is final.
      const unsettled = error.code === 'plan_in_progress' || error.indeterminate === true || !error.code;
      if (saved === null && unsettled) log('The Agreement plan step may still be running for this purchase. Nothing new was sent. Use “Review the DACS purchase” to check its status and continue from a saved plan.', 'warn');
      throw error;
    }
  }
  async function confirmSignature(view, step, request) {
    const t = view.terms, bound = { id, termsHash: view.termsHash, contentHash: t.listing.contentHash, wallet: t.buyer.wallet, ...request };
    let code;
    try {
      const body = step === 'agreement' ? { token, agreement: bound } : step === 'approval' ? { token, approval: bound }
        : { token, signature: { ...bound, step } };
      const answer = await signatureRead(`/portal/api/purchase/${id}/wallet-check`, body);
      if (answer?.id === id && answer.ready === true && Object.keys(answer).length === 2) return;
    } catch (error) { code = error.code; }
    const state = code === 'recovery_held' ? 'This purchase is on hold. Check the linked wallet.'
      : code === 'writes_stopped' ? 'This purchase is paused. Writes are stopped.'
      : code === 'seller_suspended' || STOP_REFUSALS.has(code) ? 'This purchase is paused.'
        : code === 'invalid_state' ? 'The saved step changed or expired.' : 'The purchase status is unknown.';
    throw Object.assign(new Error(`${state} The wallet was not asked to sign. Check the purchase before trying again.`), { code, state, notAsked: true, viewRead: true });
  }
  async function signStep(message, sameWallet, step, request = { message }, view = lastView) {
    let held = null, active = true;
    const approval = () => {
      sameWallet();
      return active && (view.expiresAt === undefined || Date.parse(view.expiresAt) > signatureTime(view)
        || (view.status === 'settled_verified' && (step === 'bundle' || step === 'bundleAnchor')
          && Number.isFinite(Date.parse(view.expiresAt)) && view.linkExpiresAt !== undefined))
        && (view.linkExpiresAt === undefined || Date.parse(view.linkExpiresAt) > signatureTime(view));
    };
    const check = async () => {
      await confirmSignature(view, step, request);
      if (!approval()) throw new Error('The saved step expired. Check the purchase status.');
    };
    const approvalRefresh = async () => {
      try { await check(); return true; } catch (error) {
        active = false;
        held = new Error(`${error.state ?? error.message} Signing is on hold. Check the saved purchase.`);
        return false;
      }
    };
    sameWallet();
    await check();
    sameWallet();
    try {
      const signed = await walletSign(message, { operationId: id, purpose: step, approval, approvalRefresh });
      if (held) throw held;
      return signed.signature;
    } catch (error) { throw held ?? error; }
    finally { active = false; }
  }
  async function signAgreement(t) {
    // Only a wallet that could later pay on the bound network signs anything.
    needWallet({ writes: 'payment' });
    needPaymentNetwork(t);
    const sameWallet = sameSigner(t, true);
    const reviewed = lastView;
    needBoundWallet(t);
    let planned = await savedPlan();
    needStepByStep(t);
    if (planned === false) return;
    planned ??= await planAgreement(t, sameWallet);
    if (planned === false) return;
    const latest = await signatureRead(`/portal/api/purchase/${id}/view`, { token });
    if (latest.agreementSignatureSaved === true || latest.status !== 'agreement_pending' || latest.evidence?.outcomeUnknown) {
      render(latest);
      return;
    }
    if (latest.writesSuspended === true || latest.writesStopped === true || latest.sellerSuspension) {
      render(latest);
      throw new Error(`This purchase is paused, so your wallet was not asked to sign the Agreement; nothing was paid, and you can go on ${latest.sellerSuspension ? 'after “Re-check DACS steps”' : 'after the pause'}.`);
    }
    const revision = latest.agreementSigningRevision;
    if (!unsignedAgreement(latest) || !planned.signRequest || planned.agreementSigningRevision !== revision
      || (reviewed.evidence?.protocol?.stage === 'agreement-signing' && reviewed.agreementSigningRevision !== revision)) {
      render(latest);
      throw new Error('The saved Agreement changed. Signing is on hold. Check the saved purchase.');
    }
    const { agreementHash, agreementMessage, anchorMessage } = planned.signRequest;
    if (latest.id !== id || latest.evidence?.protocol?.stage !== 'agreement-signing' || !reviewed.termsHash || latest.termsHash !== reviewed.termsHash
      || latest.terms?.buyer?.wallet !== t.buyer.wallet || latest.terms?.listing?.contentHash !== t.listing.contentHash
      || (latest.expiresAt !== undefined && !(Date.parse(latest.expiresAt) > signatureTime(latest)))
      || (latest.linkExpiresAt !== undefined && !(Date.parse(latest.linkExpiresAt) > signatureTime(latest)))
      || latest.delivery || latest.linkChanged || latest.recoveryHeld || latest.linkReadbackOnly || latest.evidence?.protocol?.notSaved) {
      throw new Error('The saved purchase or wallet link changed. Signing is on hold. Check the purchase before trying again.');
    }
    const request = { agreementHash, agreementMessage, anchorMessage, revision };
    const s = planned.signRequest.summary;
    log(`Agreement ${planned.signRequest.agreementHash}: ${s.amount} (${s.amountOs} OS) to ${s.payee}, deadline ${s.deadline}.`);
    log('Sign the Agreement in your wallet (no funds move).');
    sameWallet();
    const agreementSignature = await signStep(agreementMessage, sameWallet, 'agreement', request, reviewed);
    let anchorSignature;
    if (planned.signRequest.anchorMessage) {
      log('Sign the Agreement anchor authorization in your wallet (SIMULATED fixture write; no funds move).');
      sameWallet();
      anchorSignature = await signStep(anchorMessage, sameWallet, 'agreement', request, reviewed);
    } else {
      if (offlineAgreementBroker) {
        log('Authenticate this exact Agreement browser session with your linked wallet. Payment remains held.');
        sameWallet();
        await offlineAgreementBroker.authenticate({ address, sign: brokerSign(sameWallet) });
      } else log('The explicitly injected packaged wallet must approve the exact simulated storage CREATE and its network debit. Payment remains held.');
    }
    let next = await api(`/portal/api/purchase/${id}/agreement/sign`, { token, agreementSignature, anchorSignature, revision }).catch(afterSignature);
    if (offlineAgreementBroker && !planned.signRequest.anchorMessage && next.evidence?.protocol?.stage === 'agreement-signing') {
      log('Review and deliberately approve the exact Agreement CREATE and complete simulated debit in the packaged wallet.');
      await offlineAgreementBroker.approveOne(brokerWallet(sameWallet));
      next = await recheckUntilSettled();
    }
    log(`DACS step: ${next.evidence?.protocol?.stage ?? next.status}.`, next.status === 'awaiting_approval' ? 'ok' : '');
    render(next);
  }
  async function countersign(t) {
    needStepByStep(t);
    needWallet();
    needBoundWallet(t);
    const sameWallet = sameSigner(t);
    let request;
    try {
      request = await api(`/portal/api/purchase/${id}/completion/request`, { token });
    } catch (error) {
      // Counter-signed already (another tab or an earlier attempt): re-check reads the copy back; nothing is signed again.
      if (error.code !== 'already_countersigned') throw error;
      log(error.message);
      render(await api(`/portal/api/purchase/${id}/protocol/recheck`, { token }));
      return;
    }
    log(`Counter-sign the completed bundle ${request.signRequest.bundleHash} in your wallet. This records protocol completion, not satisfaction with the service.`);
    sameWallet();
    const bundleSignature = await signStep(request.signRequest.bundleMessage, sameWallet, 'bundle');
    log('Sign the anchor authorization for your bundle copy (SIMULATED fixture write; no funds move).');
    sameWallet();
    const anchorSignature = await signStep(request.signRequest.anchorMessage, sameWallet, 'bundleAnchor');
    const next = await api(`/portal/api/purchase/${id}/completion/countersign`, { token, bundleSignature, anchorSignature }).catch(afterSignature);
    log(`DACS step: ${next.evidence?.protocol?.stage ?? next.status}.`, next.evidence?.protocol?.stage === 'completed' ? 'ok' : '');
    render(next);
  }
  // Show each new pending view while the server is still checking; actions
  // stay locked until polling ends. At the deadline the latest view stays
  // on screen with its Re-check action.
  // A refusal of the seller can be saved with a suspension, which the next click must name.
  const STOP_REFUSALS = new Set(['writes_stopped', 'writes_suspended', 'stop_check_failed', 'stop_check_invalid', 'stop_check_timeout', 'seller_refused']);
  // The payment may already be out, in another tab or an earlier page.
  const GIVEN_OUT_REFUSALS = new Set(['signed_relay_recovery_unavailable', 'native_payment_already_issued']);
  // A signature went out and its request failed. The purchase may hold it already, so the page reads the saved state once before it offers anything.
  const afterSignature = (error) => { throw Object.assign(error, { signatureSent: true }); };
  // These refusals carry no view, so the saved state is drawn. A Start brings the view that it read itself (`viewRead`).
  const refreshOn = (codes) => async (error) => {
    if (error?.viewRead || !(error?.signatureSent || codes.has(error?.code))) return;
    error.viewRead = true;
    try { render(await api(`/portal/api/purchase/${id}/view`, { token })); } catch { /* Keep the refusal. */ }
  };
  // After a stop, a saved pause or a suspension the next click resumes. A payment that may be out is not offered again.
  const refreshIfStopped = refreshOn(STOP_REFUSALS), refreshIfGivenOut = refreshOn(GIVEN_OUT_REFUSALS);
  onClickError = refreshOn(new Set(['invalid_state']));
  // Asks the server for the payment of an approved purchase, by the route `action`.
  const askPayment = async (action, body) => {
    try { return await api(`/portal/api/purchase/${id}/${action}`, { token, ...body }); }
    catch (error) { await refreshIfGivenOut(error); throw error; }
  };
  let lastSuspensionId = null, writesSuspended = false, explicitRecheck = false;
  let recheckShown = false; // Whether the drawn page has the Re-check button. Texts name it only then.
  function clearPendingCheck() {
    if (!lastView?.writesSuspended) return;
    if (lastView.poll?.pending || (lastView.evidence?.protocol?.nativePayment && UNKNOWN_STATUSES.has(lastView.status))) {
      render(copyViewClock(lastView, { ...lastView, poll: undefined, checkFailed: true }));
    }
  }
  // After a restart only the buyer's own click lets the server save an order that a wallet already recorded and go on from it.
  const heldRequest = () => lastView?.recoveryHeld === true && lastView.status === 'agreement_pending' && lastView.delivery?.state === 'claimed';
  async function recheckUntilSettled() {
    const resume = explicitRecheck && (writesSuspended || Boolean(lastSuspensionId) || heldRequest());
    explicitRecheck = false;
    // The click's pause stays saved until its check finishes. Keep the next click available if a poll fails.
    const pendingView = resume ? view => (view.writesSuspended || writesSuspended ? copyViewClock(view, { ...view, writesSuspended: true, resumePending: Boolean(view.poll?.pending && !view.poll?.noAnswer) }) : view) : view => view;
    let shown = '';
    const view = await recheckPurchase(id, token, { resume, resumeSuspensionId: lastSuspensionId, onPending: (pending) => {
      const next = JSON.stringify({ ...pending, poll: undefined });
      if (next === shown) return;
      shown = next;
      render(pendingView(pending));
      for (const b of document.querySelectorAll(LOCKABLE)) b.disabled = true;
    } });
    if (view.poll?.deadlineReached) {
      // Drawn before the text is logged: this view has the button, also where the pending one had none.
      const unanswered = !view.status;
      const pending = pendingView(view.status ? view : copyViewClock(lastView, { ...lastView, poll: { ...view.poll, noAnswer: true } }));
      render(pending);
      const started = Boolean(pending.evidence?.reportedTxHash || paymentNotes.read(id) || keptPayment || (UNKNOWN_STATUSES.has(pending.status) && pending.paymentNotSent !== true) || pending.status === 'settled_verified');
      const status = unanswered ? `The check timed out before any answer. The page does not know the state.${started ? ' Do not pay again.' : ''}` : pending.writesSuspended && !pending.resumePending ? 'The check reached its time limit.' : 'Still checking the DACS steps. The server keeps checking.';
      const next = pending.writesSuspended && !pending.resumePending ? 'to continue' : 'to look again';
      log(`${status}${recheckShown ? ` Use “Re-check DACS steps” ${next}.` : ''}`, 'warn');
      return pending;
    }
    return view;
  }
  const recheckAction = () => {
    recheckShown = true;
    return el('div', {}, action('Re-check DACS steps', async () => {
      if (keptPayment?.held) {
        const kept = keptPayment, saved = await answerSoon('view');
        if (keptPayment !== kept) return;
        if (saved.status === 'payment_handoff' && !saved.linkChanged && !saved.recoveryHeld && !saved.linkReadbackOnly && !saved.linkClosed) {
          keptPayment = { view: kept.view, reason: 'Your wallet was not asked. Review the saved payment before continuing.' };
        }
        render(saved);
        return;
      }
      explicitRecheck = !lastView?.linkReadbackOnly;
      try { render(await recheckUntilSettled()); } catch (error) {
        clearPendingCheck();
        endProof(error);
        await refreshIfStopped(error);
        throw error;
      } finally { explicitRecheck = false; }
      await giveKnownHash();
    }, { cls: 'secondary', id: 'dacs-recheck' }),
    el('p', { id: 'dacs-recheck-note', class: 'muted' }, lastView?.linkReadbackOnly
      ? 'Rechecking does not ask your wallet to sign or send a payment.'
      : 'Pressing “Re-check DACS steps” may continue an order that was already started. It does not send a payment, and your wallet asks you before it signs anything.'));
  };
  // Check only the transaction named by this purchase. A saved return never asks the wallet to sign.
  let leaseNotice = null;
  clearLeaseNotice = () => {
    if (!leaseNotice) return;
    leaseNotice = null;
    render(lastView);
  };
  const leaseLane = nonce => JSON.stringify(nonce === undefined ? ['create', id] : ['pay', id, nonce]);
  const cancelled = view => view?.id === id && view.status === 'cancelled' && view.evidence && !view.evidence.outcomeUnknown;
  async function checkLease(nonce, readOnly = false, explainMissing = false) {
    const checked = provider, buyer = lastView?.terms?.buyer?.wallet;
    if (!buyer || address !== buyer || walletSource !== 'embedded' || !notesPayments()) return;
    const current = () => {
      if (checked !== provider || buyer !== address || walletSource !== 'embedded') return false;
      try { needPaymentNetwork(lastView.terms); return true; }
      catch { clearLeaseNotice(); log(OTHER_NETWORK, 'warn'); return false; }
    };
    if (!current()) return;
    const lane = leaseLane(nonce);
    const work = async () => {
      const note = paymentNotes.read(id);
      if (nonce !== undefined && (note?.nonce !== nonce || note.txHash)) return;
      const params = [{ lane }];
      let state = 'unknown', lost = false;
      try {
        const history = await checked.request({ method: 'readEffectHistory', params });
        const data = history?.success === true && history.data;
        if (data?.lane === lane && Array.isArray(data.records)) {
          if (data.records.length !== 1 || data.records[0]?.kind !== 'signing-started' || data.hash !== null) return;
          if (!current()) return;
          if (cancelled(lastView)) {
            params[0].cancelledPurchase = id;
            readOnly = true;
          }
          const reply = await checked.request({ method: readOnly ? 'readLease' : 'giveBackLease', params });
          if (reply?.success === true && ['missing', 'held', 'ended', 'key-called', 'not-requested', 'refused', 'unsaved'].includes(reply.data?.state)) state = reply.data.state;
          lost = state === 'unknown' && reply?.success === true && reply.data?.lost === true;
        }
      } catch { /* An unreadable history or decision leaves the wallet held. */ }
      if (!current()) return;
      if (state === 'missing') {
        if (explainMissing) log(`This wallet has no record of the permission. Do not ${nonce !== undefined ? 'pay' : 'send'} again. You can ask to cancel this purchase in ChatGPT.`, 'warn');
        return;
      }
      leaseNotice = { nonce, state, ...(lost ? { lost: true } : {}) };
      if (state === 'ended' && nonce !== undefined) paymentNotes.clear(id);
      render(lastView);
    };
    if (nonce === undefined) await work();
    else await paymentNotes.alone(id, work);
  }
  async function recoverLease() {
    if (!lastView || walletSource !== 'embedded' || !provider?.writeProfile?.()?.pinVersion) return;
    const note = paymentNotes.read(id);
    if (note && note.nonce !== null && !note.txHash) await checkLease(note.nonce, true);
    else if (lastView.status === 'agreement_pending' || cancelled(lastView)) await checkLease(undefined, true);
  }

  // Reads the wallet's own record of a payment this page got no answer for. Nothing is signed or sent. Only the wallet and network
  // of this purchase are asked: another wallet's record says nothing about this payment.
  async function checkPayment(nonce) {
    needWallet();
    const { terms } = lastView;
    if (address !== terms.buyer.wallet) throw new Error(`Connect the wallet of this purchase (${terms.buyer.wallet}) to check this payment.`);
    if (walletSource === 'embedded') try { needPaymentNetwork(terms); } catch { throw new Error(OTHER_NETWORK); }
    const res = await paymentNotes.alone(id, () => provider.request({ method: 'readEffectHistory', params: [{ lane: JSON.stringify(['pay', id, nonce]) }] }));
    envelopeError(res);
    const kinds = res?.data?.records?.map((record) => record.kind);
    let noRecord = false;
    if (!kinds) throw new Error('This wallet keeps no payment record. Connect the embedded wallet that was asked to pay.');
    if (kinds.length === 1 && kinds[0] === 'signing-started' && res.data.hash === null) return checkLease(nonce, true, true);
    if (neverLeftWallet(kinds)) {
      paymentNotes.clear(id);
      log('The wallet record shows that this payment never left the wallet.');
    } else if (kinds.length) paymentNotes.write(id, { nonce, txHash: findHash(res.data) });
    else noRecord = true;
    try { render(await api(`/portal/api/purchase/${id}/view`, { token })); } finally {
      if (noRecord) log(`This wallet has no record of this payment, but it may already have been sent. Do not start another payment. Keep your order number: ${id}.${recheckShown ? ' Use “Re-check DACS steps” to check again.' : ''}`, 'warn');
    }
    await giveKnownHash();
  }
  // The hash that the server answered for, also with a final refusal: this page does not give it again. After a passing refusal,
  // a timeout, an unknown code or a report without an answer, the hash stays to be given by the buyer's next connect or re-check click.
  const FINAL_REPORT_CODES = new Set([
    'agreement_payment_held',
    'buyer_access_closed',
    'hash_conflict',
    'invalid_report',
    'invalid_state',
    'invalid_tx_hash',
    'not_found',
  ]);
  let givenHash = null;
  const bareHash = (hash) => findHash(hash)?.toLowerCase().replace(/^0x/, '') ?? null;
  async function sendReport(body) {
    // Only a standalone hash counts as the browser's separate payment report.
    const answered = () => { if (body.txHash && !body.walletError) givenHash = bareHash(body.txHash); };
    let reported;
    // The report of a stopped server takes a hash only in its bare form.
    const given = body.txHash ? { ...body, txHash: bareHash(body.txHash) ?? body.txHash } : body;
    try { reported = await api(`/portal/api/purchase/${id}/report`, { token, ...given }); } catch (error) {
      if (FINAL_REPORT_CODES.has(error.code)) answered();
      throw error;
    }
    answered();
    return reported;
  }
  // Gives the server a payment's hash that it does not have: the one this browser noted, also from the wallet's own record. It goes out
  // alone, under this page's link, and only with the wallet and network of this purchase, until the server has answered for it. A final
  // refusal is told and not repeated. The wallet is asked for nothing.
  const hashToGive = () => {
    if (!['payment_handoff', 'payment_uncertain'].includes(lastView?.status) || lastView.evidence?.reportedTxHash || address !== lastView.terms.buyer.wallet) return null;
    try { needPaymentNetwork(lastView.terms); } catch { return null; }
    const note = paymentNotes.read(id), hash = note?.unconfirmed ? null : bareHash(note?.txHash);
    return hash === givenHash ? null : hash;
  };
  async function giveKnownHash() {
    const txHash = hashToGive();
    if (!txHash) return;
    let reported;
    try { reported = await sendReport({ txHash }); } catch (error) {
      log(`The payment's transaction hash could not be reported to the server.${error.code && error.message ? ` (${error.message})` : ''}`, 'warn');
      return;
    }
    render(reported);
    await followPendingReport(reported);
  }
  // Shown in place of every payment action while a payment may have been sent.
  const paymentWarning = ({ nonce, txHash, unconfirmed }) => compact(
    el('p', { class: 'warn', role: 'alert' }, txHash ? UNKNOWN_OUTCOME.payment(txHash, id, recheckShown)
      : `This payment may have been sent, and this page has no answer from the wallet. ${nonce === null ? CHECK_STATUS : 'Unlock the wallet that was asked and check its record before doing anything else.'}`),
    // The wallet's record settles whether a hash without a nonce is this payment's. It is asked by the payment's nonce, so not without one.
    nonce !== null && (!txHash || unconfirmed) ? action('Check this payment in your wallet', () => checkPayment(nonce)) : null);
  let lastSellerIdentity;
  const UNSENT_OUTCOMES = new Set(['no_transaction_reported', 'not_broadcast', 'hash_required']);
  const UNKNOWN_STATUSES = new Set(['payment_handoff', 'payment_uncertain', 'broadcast_reported']);
  let unsent = null, lastView = null, keptPayment = null;
  const checkedPayment = (view, work) => async () => {
    needWallet({ writes: 'payment' });
    try {
      const noted = notesPayments();
      paymentNotes.refuseNoted(id, noted);
      if (noted) return await paymentNotes.requireNotes(id, view.status, work);
      return await work();
    } catch (error) {
      if (error.code === 'payment_noted' && lastView) render(lastView);
      throw error;
    }
  };
  const retryKept = async () => {
    const kept = keptPayment;
    if (!kept || kept.held) return;
    if (!provider || !address) throw new Error(kept.reason);
    return checkedPayment(kept.view, () => sendKept(kept))();
  };
  // An answer that a waiting payment needs. After 10 seconds without one the page goes on, and a later one counts for nothing.
  const answerSoon = (step) => {
    let timer;
    const late = new Promise((_, refuse) => { timer = setTimeout(() => refuse(new Error('The server did not answer in time, so your wallet was not asked for the payment; you can try again.')), 10_000); });
    return Promise.race([api(`/portal/api/purchase/${id}/${step}`, { token }), late]).finally(() => clearTimeout(timer));
  };
  const sendKept = async (kept) => {
    if (keptPayment !== kept) return;
    // The purchase may have ended elsewhere: render drops the kept payment unless the server still waits for it.
    const now = await answerSoon('view');
    render(now);
    if (keptPayment !== kept) return;
    try { const record = approvedRecord(); matchTerms(record, kept.view.terms); matchApproved(record, kept.view.payload, address); }
    catch (error) { if (error.message === NO_APPROVAL) missingApproval(error, now); throw new Error(kept.reason); }
    // The old reason stops being true once the wallet is asked. A new refusal keeps the payment again.
    keptPayment = null;
    render(now);
    // Only the payment, its end and its relay access come from the answer that handed it out; the rest is what was just read.
    await payHanded(copyViewClock(now, { ...now, payload: kept.view.payload, paymentEnd: kept.view.paymentEnd, relayAccess: kept.view.relayAccess }));
  };
  // The server's word right before the wallet is asked for a payment. Without its yes the wallet is not asked and nothing is noted or
  // reported. A native payment, which the server gives out once, is kept for the next click; for any other one (`again`) that click asks the server again.
  const confirmPayment = async (view) => {
    const checked = provider, checkedAddress = address, native = Boolean(view.evidence?.protocol?.nativePayment);
    let failure = null;
    // Kept before the server is asked, so that no answer leaves the page without the payment.
    keptPayment = { view, reason: 'The server has not confirmed yet that this purchase still waits for its payment, so your wallet was not asked for it.', again: !native };
    try {
      await confirmSignature(view, 'payment', { payload: view.payload });
    } catch (error) { failure = error; }
    if (!failure && provider === checked && address === checkedAddress) { keptPayment = null; return; }
    return keepUnasked(view, failure, checkedAddress);
  };
  const keepUnasked = async (view, failure, checkedAddress) => {
    const native = Boolean(view.evidence?.protocol?.nativePayment);
    const saved = await answerSoon('view').catch(() => null);
    const code = failure?.code ?? 'wallet_check_failed', paused = code === 'seller_suspended' || (code !== 'seller_refused' && STOP_REFUSALS.has(code));
    // The re-check lifts a saved pause of a native payment. The request that hands any other payment out lifts it itself.
    const byRecheck = code === 'seller_suspended' || (native && code === 'writes_suspended');
    const held = code === 'recovery_held';
    const error = !failure || code === 'wallet_changed' ? walletChanged(checkedAddress) : Object.assign(new Error(failure.message === NO_APPROVAL
      ? missingApprovalMessage(saved ?? view)
      : paused
      ? `This purchase is paused, so your wallet was not asked for the payment; keep this page open: the payment stays ready here, and you can send it ${byRecheck ? 'after “Re-check DACS steps”' : 'after the pause'}.`
      : code === 'approval_consumed' ? failure.message
      : held ? 'This purchase is on hold, so your wallet was not asked for the payment. Do not pay again. Check the purchase status in ChatGPT.'
      : 'The server did not confirm that this purchase still waits for its payment, so your wallet was not asked for it; you can try again.'), { code, notAsked: true, viewRead: true });
    keptPayment = { view, reason: error.message, held, byRecheck: byRecheck && !saved, again: !held && !native && failure !== null };
    render(saved ?? view);
    throw error;
  };
  // When the wallet changed during the request that hands an approved payment out, it is kept for the right one. pay() refuses any other payment.
  const payHanded = async (next, checked = provider, checkedAddress = address) => {
    if (next.payload && !readableServerTime(next.paymentEnd)) {
      try { render(next); } catch { /* Missing terms must not hide the refusal. */ }
      refuse('The payment end time cannot be verified.', 'approval_consumed');
    }
    if (provider === checked && address === checkedAddress) {
      if (agreementCurrent(next)) provider.setRelayAccess?.(next.relayAccess?.capability);
    } else if (next.payload && matchesApproval(next, checkedAddress)) {
      const error = walletChanged(checkedAddress);
      keptPayment = { view: next, reason: error.message };
      render(next);
      throw error;
    }
    await pay(next);
  };
  const matchesApproval = (view, payer) => {
    try { const record = approvedPayments.read(id); matchTerms(record, view.terms); matchApproved(record, view.payload, payer); return true; } catch { return false; }
  };
  const endProof = (error) => {
    if (error?.code !== 'payment_recovery_uncertain' || typeof unsent !== 'object' || !unsent || unsent.ended || !lastView) return;
    unsent = { ended: true };
    render(lastView);
  };
  const unsentPrice = 'The price was not sent to the seller. Recording the order may already have cost storage and network fees.';
  const unsentText = (status, readOnly) => {
    const terms = unsent.kind === 'terms' ? ' This payment has the same terms as a cancelled payment.' : '';
    const message = status === 'cancelled' ? `This purchase was cancelled. ${unsentPrice}`
      : `${unsent.walletBusy ? 'Your wallet was busy, so it was not asked to sign this payment. ' : ''}${unsentPrice}${terms}${readOnly ? '' : ' You can ask to cancel this purchase.'}`;
    return `${message} Keep your order number: ${id}.`;
  };
  const termsRows = (view) => {
    const t = view.terms;
    return [
      ['Status', view.status],
      ['Listing', `${t.listing.listingId} v${t.listing.version}`],
      ['Listing hash', t.listing.contentHash],
      ['Seller', view.sellerIdentity ? el('div', {}, el('p', {}, t.seller.claim), view.sellerName ? sellerNamePanel(view.sellerName, el) : null, sellerIdentityPanel(view.sellerIdentity, el)) : t.seller.claim],
      ['Pay to', t.seller.payee],
      ['Amount', `${t.price.amount} DEM (${t.price.amountOs} OS)`],
      ['Network', simulatedProfile ? `${t.network} · ${t.rail} (configured label; SIMULATED fixture chain, not Demos testnet)` : `${t.network} · ${t.rail} (configured)`],
      ['Network identity', view.evidence?.networkIdentity ?? 'unbound'],
      ['Your wallet', t.buyer.wallet],
      ['Terms hash', view.termsHash],
      ['Purchase commitment', `${view.evidence?.commitment ?? '(none)'} (signed in your approval only; a DEM transfer cannot carry it)`],
      ['Listing evidence', modeText(view.evidence?.listingMode)],
    ];
  };
  const render = (view) => {
    const recheckingApproval = view === lastView && view.status === 'approved';
    recheckShown = false;
    lastSuspensionId = view.sellerSuspension?.id ?? null;
    writesSuspended = view.writesSuspended === true;
    if (view.sellerIdentity) lastSellerIdentity = view.sellerIdentity;
    else if (lastSellerIdentity) view = copyViewClock(view, { ...view, sellerIdentity: lastSellerIdentity });
    if (ENDED.has(view.status)) { approvedPayments.remove(id); keptPayment = null; }
    const ev = view.evidence ?? {};
    if (typeof unsent === 'object') {
      const justCancelled = lastView && !cancelled(lastView) && cancelled(view);
      lastView = view;
      if (justCancelled) recoverLease().catch(() => {});
      const outcome = view.verification?.outcome;
      if (unsent && !unsent.ended && (paymentNotes.read(id) || ev.reportedTxHash || ev.outcomeUnknown || (view.status !== unsent.status && view.status !== 'cancelled') || (outcome != null && !UNSENT_OUTCOMES.has(outcome)))) unsent = { ended: true };
      else if (unsent && !unsent.ended && view.status === 'cancelled') unsent.status = 'cancelled';
    }
    const t = view.terms;
    const readOnly = view.linkReadbackOnly || view.linkClosed;
    const paid = view.status === 'settled_verified';
    const stage = ev.protocol?.stage;
    const pending = UNKNOWN_STATUSES.has(view.status) || (paid && stage && !['delivered', 'awaiting-countersignature', 'completed'].includes(stage)
      && !/-(rejected|failed)$/.test(stage) && (stage !== 'delivery-ready' || ev.protocol.delivery?.report));
    const proven = typeof unsent === 'object' && !!unsent && !unsent.ended;
    // The server's saved facts prove it. What this page saw itself, a payment note, a reported hash or an unknown outcome comes first.
    const notSent = view.paymentNotSent === true && !(typeof unsent === 'object' && unsent) && !paymentNotes.read(id) && !ev.reportedTxHash && !ev.outcomeUnknown;
    const linkReminder = view.linkClosed ? el('p', { class: 'warn' }, 'This link has closed. Save or print this result now.')
      : view.linkReadbackOnly ? el('p', { class: 'warn' },
        'You cannot approve anything new with this link. ',
        paid && (writesSuspended || view.sellerSuspension) ? 'Payment verified. The pending delivery is paused. This link can only read the saved status.'
          : paid ? nextText(ev.next, ev.protocol) ?? 'Payment verified. Save your report when it appears.'
          : 'Use “Re-check DACS steps” to check the payment.',
        !paid && !proven && !notSent && !ev.reportedTxHash && ['payment_handoff', 'payment_uncertain'].includes(view.status)
          ? ' With the matching wallet and network connected, this browser can report a payment automatically from a saved transaction hash.' : '')
      : view.linkExpiresAt ? el('p', { class: 'warn' }, pending
        ? `Link deadline: ${new Date(view.linkExpiresAt).toLocaleString()}. ` +
          (paid ? '' : 'You can check this payment but cannot approve it again. ') +
          'You may still be able to check a pending payment or delivery after that. Save your report when it appears.'
        : `This link works until ${new Date(view.linkExpiresAt).toLocaleString()}. Save or print your report before then: after that this page no longer opens.`) : null;
    if (view.paymentReview) return flow(...compact(
      el('h2', {}, 'Payment review'),
      el('p', { class: 'warn', role: 'alert' }, view.paymentReview),
      simulatedBanner(ev.simulated), details(termsRows(view)),
    ));
    const report = showcaseReportView ? el('section', { id: 'purchased-report', class: 'purchased-report' }) : null;
    if (report) renderPurchasedReport(report, ev.protocol);
    if (view.status === 'settled_verified' && ev.receipt) {
      const r = ev.receipt;
      // The heading names the simulated page as before; what the evidence is
      // (and is not) is stated below it.
      const sourceLabels = t.protocol?.transportBinding ? nativeSourceLabels(ev.protocol, ev, t.protocol) : null;
      flow(...compact(
        el('h2', {}, sourceLabels ? sourceLabels.heading : ev.simulated || simulatedProfile ? 'Simulated purchase receipt' : 'Payment observation (single RPC node, tuple-only)'),
        linkReminder,
        sourceLabels ? el('p', { class: 'warn' }, sourceLabels.banner) : simulatedBanner(ev.simulated),
        details([
          ['Status', 'settled_verified'],
          ['Transaction', r.txHash],
          ['Block', r.blockNumber ?? '(not reported)'],
          ['Included at', r.includedAt ? new Date(r.includedAt).toLocaleString() : '(not reported)'],
          ['Amount', `${t.price.amount} DEM (${r.amountOs ?? t.price.amountOs} OS)`],
          ['Paid to', t.seller.payee],
          ['From', t.buyer.wallet],
          ['Listing', `${t.listing.listingId} v${t.listing.version} · ${t.listing.contentHash}`],
          ...(view.sellerIdentity ? [termsRows(view).find(([key]) => key === 'Seller')] : []),
          ['Payment evidence', modeText(r.chainMode)],
          ['Network identity', ev.networkIdentity ?? 'unbound'],
          ['Observed by', `one RPC node${r.rpcOrigin ? ` (${r.rpcOrigin})` : ''}; finality not established`],
          ['Matched on', 'payer, payee, amount and the reserved nonce slot only (tuple-only)'],
          ['Purchase commitment', `${ev.commitment ?? '(none)'} (in your signed approval, not in the transfer)`],
          ['Verified at', new Date(r.verifiedAt).toLocaleString()],
          ['Terms hash', view.termsHash],
        ]),
        view.verification?.outcome === 'chain_unproven' && view.paymentStatus && !ev.protocol?.next?.includes(view.paymentStatus) ? el('p', { role: 'status' }, view.paymentStatus) : null,
        el('p', { id: 'payment-observation-limits', class: 'warn', role: 'note' }, 'This is one RPC node’s view of a transfer that matches your approved payer, payee, amount and reserved nonce slot. It is not finality, it is not a purchase-specific receipt (a DEM transfer carries no purchase commitment), and it does not start or confirm delivery of the service.'),
        renderShowcaseProgress(view.showcaseProgress, el),
        ...protocolNodes(ev.protocol, !readOnly, t.protocol?.transportBinding, ev, t.protocol),
        report,
        // A notSaved view is one check that lost to newer saved progress, and a
        // saved counter-signature is only read back: re-check, never sign again.
        readOnly ? null : ev.protocol?.stage === 'awaiting-countersignature' && !ev.protocol.notSaved && !ev.protocol.bundle?.counterSigned ? action(simLabel('Counter-sign completed bundle'), () => countersign(t), { id: 'dacs-countersign' }) : null,
        view.linkClosed ? null : view.linkReadbackOnly || view.poll?.deadlineReached || (ev.protocol && (ev.protocol.notSaved || ev.protocol.bundle?.counterSigned || !['completed', 'awaiting-countersignature'].includes(ev.protocol.stage))) ? recheckAction() : null,
      ));
      return;
    }
    // Simulated profile: own headings. The status heading keeps the phrase
    // "DEM testnet purchase status" only in negated form, and one muted line
    // names the "Approve DEM testnet purchase" step it stands in for, because
    // existing tests outside core find these pages by those phrases.
    let heading;
    const asked = readOnly || ev.outcomeUnknown ? null : view.status; // With an unknown outcome the buyer is asked for no step.
    const agreementOnly = ev.protocol?.limits?.payment === 'held';
    const claimed = view.status === 'agreement_pending' && view.delivery?.state === 'claimed';
    const agreementSignedSigning = asked === 'agreement_pending' && !claimed && ev.protocol?.stage === 'agreement-signing' && view.agreementSignatureSaved === true;
    const agreementCreateIssued = agreementSignedSigning && !ev.protocol?.notSaved && view.delivery?.state === 'issued';
    const agreementWaiting = agreementSignedSigning && !ev.protocol?.notSaved && view.delivery === null && view.agreementWaitingForSeller === true;
    const agreementWaitUnknown = agreementSignedSigning && !ev.protocol?.notSaved && !agreementCreateIssued && !agreementWaiting
      && (view.delivery !== null || typeof view.agreementWaitingForSeller !== 'boolean');
    const agreementSignedAnswered = agreementSignedSigning && !ev.protocol?.notSaved && !agreementCreateIssued && !agreementWaiting && !agreementWaitUnknown;
    // The server takes no new Start of this purchase since its restart.
    const noStart = asked === 'agreement_pending' && view.startPossible === false;
    const startContinue = null;
    const canContinueSigned = Boolean(startContinue?.can) && !noStart;
    // Here a saved order request goes on with a Start alone: the re-check only reads it.
    const startOnly = Boolean(startContinue) && !view.autoAdvance && !view.sellerSuspension;
    const createAsked = typeof purchaseAuto !== 'undefined' && Boolean(purchaseAuto?.asked('create'));
    // A Start resumes a purchase that this server paused, so its button stays. A pause of the seller is lifted by the re-check only.
    const issuedCanAct = view.writesStopped !== true && (view.autoAdvance ? view.writesSuspended !== true && Boolean(offlineAgreementBroker) && !createAsked : canContinueSigned && !view.sellerSuspension);
    const canReview = !noStart && !(leaseNotice && leaseNotice.nonce === undefined) && !ev.protocol?.notSaved && !claimed;
    const canSignAgreement = canReview && unsignedAgreement(view);
    const beforePlan = canReview && ev.protocol?.stage === 'identity' && view.agreementSignatureSaved === false && view.delivery === null;
    if (asked === 'agreement_pending') heading = agreementWaiting ? sim("Waiting for the seller's answer")
      : agreementCreateIssued && issuedCanAct ? sim('Agreement signed — record your order')
      : agreementSignedAnswered && canContinueSigned && !view.sellerSuspension && view.writesSuspended !== true && view.writesStopped !== true ? sim('Agreement signed — continue your order')
      : agreementWaitUnknown || agreementSignedSigning || view.agreementSignatureSaved === true ? sim('DACS Agreement status')
      : beforePlan ? sim('Review the DACS purchase')
      : canSignAgreement ? sim('Review and sign the DACS Agreement')
      : sim('DACS Agreement status');
    else if (simulatedProfile) heading = asked === 'awaiting_approval' ? 'Approve simulated DEM purchase (SIMULATED fixture, not Demos testnet)' : 'Simulated DEM purchase status (SIMULATED fixture, not a DEM testnet purchase status)';
    else heading = asked === 'awaiting_approval' ? 'Approve DEM testnet purchase' : 'DEM testnet purchase status';
    const paymentStage = asked === 'awaiting_approval' || asked === 'approved';
    const heldState = view.recoveryHeld === true || view.linkChanged === true;
    const nodeChangedText = "This purchase is only read back, because the server's node or its settings were changed. Do not pay again.";
    const holdText = view.recoveryHeld === true
      ? (view.nodeChanged ? nodeChangedText
        : paymentStage && !view.linkChanged && view.canDecline === true ? 'This purchase is on hold after a restart. The order was recorded, and the price was not paid. You can end this purchase here.'
        : 'This purchase is on hold after a restart. A payment may still be open. Do not pay again.')
      : view.linkChanged === true
        ? 'This purchase is on hold because the wallet link has changed. Do not pay again.'
        : null;
    const readableTime = Number.isSafeInteger(t.paymentPossibleUntil) && t.paymentPossibleUntil > 0 && Number.isFinite(new Date(t.paymentPossibleUntil).getTime());
    const serverNow = Number.isSafeInteger(view.serverNow) && view.serverNow > 0 ? view.serverNow : Date.now();
    const timeOver = paymentStage && readableTime && serverNow >= t.paymentPossibleUntil;
    const newPurchase = view.writesSuspended === true || view.writesStopped === true ? '' : ' Cancel this purchase in ChatGPT and prepare a new one if you still want to buy.';
    const paymentTime = !paymentStage || notSent || paymentNotes.read(id) ? []
      : holdText ? [['Payment time', holdText]]
      : ev.reportedTxHash || view.paymentStatus ? []
      : timeOver ? [['Payment time', `The payment time is over.${newPurchase}`]]
      : readableTime ? [['Payment possible until', fmtTime(t.paymentPossibleUntil) + (ev.protocol?.agreement ? '' : ' at the latest. The Agreement may set an earlier deadline.')]]
      : [['Payment time', `The payment time cannot be read.${newPurchase}`]];
    const nodeChangedShown = Boolean(paymentTime.length && view.recoveryHeld === true && view.nodeChanged);
    const protocolForNodes = nodeChangedShown && typeof ev.protocol?.next === 'string' && ev.protocol.next.includes(nodeChangedText)
      ? { ...ev.protocol, next: ev.protocol.next.replace(nodeChangedText, '').replace(/\s{2,}/g, ' ').trim() }
      : ev.protocol;
    const nodes = [
      el('h2', {}, heading),
      linkReminder,
      simulatedBanner(ev.simulated),
      simulatedProfile && asked === 'awaiting_approval'
        ? el('p', { class: 'muted' }, 'This simulated step stands in for “Approve DEM testnet purchase” on a real server: the seller, chain and payment here are local fixtures, and no real DEM moves.')
        : null,
      details([...termsRows(view), ...paymentTime]),
      renderShowcaseProgress(view.showcaseProgress, el),
      ...protocolNodes(protocolForNodes, !proven && !notSent && !(paymentStage && view.writesSuspended !== true && (heldState || timeOver || !readableTime)) && ['agreement_pending', 'awaiting_approval', 'approved', 'payment_handoff'].includes(asked), t.protocol?.transportBinding, ev, t.protocol),
      report,
    ];
    // Before payment, or once the server has read it back, a note says nothing new.
    const noteless = ['agreement_pending', 'broadcast_reported', 'settled_verified', 'payment_failed', 'payment_mismatch'];
    const note = noteless.includes(view.status) ? null : paymentNotes.read(id);
    if (keptPayment && (view.linkReadbackOnly || note || ev.reportedTxHash || ev.outcomeUnknown || !['approved', 'payment_handoff'].includes(view.status))) keptPayment = null;
    if (leaseNotice && !ev.reportedTxHash && !ev.outcomeUnknown && (leaseNotice.nonce === undefined
      ? view.status === 'agreement_pending' : !note?.txHash && (!note || note.nonce === leaseNotice.nonce) && ['payment_handoff', 'payment_uncertain', 'cancelled'].includes(view.status))) {
      const { state, nonce, lost } = leaseNotice;
      const next = view.status === 'cancelled' ? ' You can start again in ChatGPT.' : nonce !== undefined || view.canDecline ? ' You can ask to cancel this purchase.' : '';
      const message = state === 'ended' ? `The unused permission was given back. Nothing was signed or sent.${next}`
        : state === 'key-called' ? 'The wallet may have signed. The wallet stays held. Do not send this request again.'
        : state === 'not-requested' ? `No permission was requested. Nothing was signed or sent. This purchase can't go on.${next}`
        : state === 'refused' ? `The server refused permission. Nothing was signed or sent. This purchase can't go on.${next}`
        : cancelled(view) && ['held', 'unsaved', 'unknown'].includes(state) ? `This purchase was cancelled. The wallet cannot confirm the permission return here. The wallet may still be held. Do not send this request again. Once the wallet is free, you can start again in ChatGPT.${lost ? ' Another open tab of this purchase may still know. Look there first.' : ''}`
        : state === 'held' ? 'The wallet stays held. The server has not confirmed that the permission was given back.'
        : state === 'unsaved' ? 'The wallet could not save the permission for signing. Nothing was signed or sent. The return is unconfirmed. The wallet stays held.'
        : lost ? 'This page cannot find out whether permission was granted. Another open tab of this purchase may still know; look there first. The wallet stays held. Do not send this request again.'
        : 'The wallet cannot tell yet whether permission was granted. The wallet stays held. Do not send again.';
      nodes.push(el('p', { class: 'warn', role: 'alert' }, message));
      if (!cancelled(view) && !lost && ['held', 'unsaved', 'unknown'].includes(state)) nodes.push(action('Ask again', () => checkLease(nonce, state === 'unknown', true)));
      if (nonce !== undefined) {
        if (view.paymentStatus) nodes.push(el('p', { role: 'status' }, view.paymentStatus));
        return flow(...compact(...nodes, recheckAction()));
      }
    }
    const noteAt = nodes.length;
    if (proven || notSent) nodes.push(el('p', { class: 'warn', role: 'alert' }, proven ? unsentText(view.status, readOnly) : `${unsentPrice} This page will not send the payment.${readOnly ? '' : ' You can ask to cancel this purchase.'} Keep your order number: ${id}.`));
    // A native payment in an unknown status offers the manual re-check click, also when paused by a stop. One that no wallet was
    // asked for, or that is proven not sent, is not unknown and offers it only while paused.
    const resumable = !readOnly && !ev.outcomeUnknown && !!ev.protocol?.nativePayment && (UNKNOWN_STATUSES.has(view.status) || (recheckingApproval && note)) && (view.writesSuspended === true || !(proven || notSent || keptPayment));
    let stale = false;
    const decline = () => action('No, end this purchase', async () => !stale && render(await api(`/portal/api/purchase/${id}/decline`, { token, page: ev.protocol?.stage === 'identity' ? 'start' : 'agreement' })), { cls: 'secondary', id: 'dacs-decline' });
    if (view.linkClosed) {
      nodes.push(el('p', { role: 'status' }, `Final status: ${view.status}.`));
      if (ev.reportedTxHash || ev.paymentMode || ev.blockNumber != null || ev.includedAt) nodes.push(details([
        ...(ev.reportedTxHash ? [['Reported transaction', ev.reportedTxHash]] : []),
        ...(ev.blockNumber != null ? [['Block', ev.blockNumber]] : []),
        ...(ev.includedAt ? [['Included at', new Date(ev.includedAt).toLocaleString()]] : []),
        ...(ev.paymentMode ? [['Payment evidence', modeText(ev.paymentMode)]] : []),
      ]));
      if (ev.next) nodes.push(el('p', {}, nextText(ev.next, ev.protocol)));
    } else if (view.linkReadbackOnly) {
      if (!paid && !proven && !notSent) nodes.push(el('p', { class: 'warn' }, 'Payment status is unknown. Do not pay again.'));
      if (ev.reportedTxHash) nodes.push(details([['Reported transaction', ev.reportedTxHash], ...(ev.paymentMode ? [['Payment evidence', modeText(ev.paymentMode)]] : [])]));
      if (ev.outcomeUnknown && ev.next) nodes.push(el('p', {}, ev.next));
      if (!recheckShown) nodes.push(recheckAction());
    } else if (ev.outcomeUnknown) nodes.push(el('p', { class: 'warn', role: 'alert' }, ev.next), recheckAction()); else
    if (view.status === 'expired' && writesSuspended && typeof view.canDecline === 'boolean') {
      const notice = ev.next ?? (view.walletHeld ? 'This paused purchase has expired. This purchase still holds your wallet.' : 'This paused purchase has expired.');
      const actionText = view.canDecline
        ? (view.walletHeld ? ' Choose “No, end this purchase” to request release.' : '')
        : ' You cannot end this expired purchase while writes are stopped.';
      nodes.push(el('p', { class: 'warn', role: 'alert' }, notice + actionText));
      if (view.canDecline) nodes.push(decline());
    } else
    if (view.status === 'agreement_pending') {
      nodes.push(el('p', { class: 'muted' }, agreementOnly ? 'Payment remains held. Agreement storage approval includes only the exact simulated CREATE and the network debit displayed by the packaged wallet.' : 'Total debit when you pay later: the amount above plus the network fee your wallet shows before sending; the wallet refuses a different debit.'));
      const start = async () => {
        if (stale) return;
        let unread = null;
        try { await signAgreement(t); } catch (error) { if (!error?.signatureSent) throw error; unread = error; }
        // A completed Start, or a signature sent without an answer, leaves only the status check usable while there is no fresh view.
        if (lastView !== view) { if (unread) throw unread; return; }
        stale = true;
        for (const buttonId of ['dacs-sign-agreement', 'dacs-decline']) {
          const button = $('flow').querySelector(`[id="${buttonId}"]`);
          if (button) {
            button.hidden = true;
            button.removeAttribute?.('data-action');
            button.disabled = true;
          }
        }
        if (unread) throw unread;
      };
      if (claimed) {
        const buyerWallet = t.buyer?.wallet ? `wallet ${t.buyer.wallet}` : 'the buyer wallet';
        const retirementNote = view.delivery.retirement === 'retired'
          ? ' That request can no longer be included.'
          : view.delivery.retirement === 'pending-retirement'
            ? ' A withdrawal check for that request is still waiting.'
            : '';
        const nextStep = view.delivery.retirement === 'retired'
          ? view.delivery.canReleaseRetired === false ? 'Check this page again to see the recorded status. The wallet stays locked.' : 'Check this page again.'
          : view.delivery.canProveUnused === true
            ? view.delivery.canReleaseRetired === true
              ? `Another transaction from ${buyerWallet} uses up the account number of that request. Once that happens, check this page again.`
              : `If the request was never recorded, this version cannot free the wallet yet. Do not pay a fee to try to free it. Another transaction from ${buyerWallet} uses up the account number of that request. Once that happens, check this page again. If the request was never recorded, the check only records that it can no longer be used and the wallet stays locked.`
          : `${leaseNotice?.nonce === undefined && ['ended', 'refused', 'not-requested', 'unsaved'].includes(leaseNotice?.state) ? '' : `${t.buyer?.wallet ? `Wallet ${t.buyer.wallet}` : 'The buyer wallet'} may have signed the request. `}Check this page again, and send no other transaction from ${buyerWallet} meanwhile.`;
        nodes.push(el('p', { class: 'warn', role: 'alert' }, `A wallet already fetched the Agreement request for this purchase.${retirementNote} Nothing new is offered to sign here. ${nextStep}`));
      } else if (agreementWaiting) {
        nodes.push(el('p', { role: 'status' }, view.writesSuspended === true
          ? 'Your Agreement signature is saved, this purchase is paused, and nothing was paid; use “Re-check DACS steps” to resume or check its saved status.'
          : view.autoAdvance && typeof purchaseAuto !== 'undefined' && purchaseAuto && !purchaseAuto.stopped
            ? 'Your Agreement signature is saved, the seller has not answered yet, and nothing was paid. This page checks automatically; you can also use “Re-check DACS steps”.'
            : 'Your Agreement signature is saved, the seller has not answered yet, and nothing was paid; use “Re-check DACS steps” to check again.'));
      } else if (agreementWaitUnknown) {
        nodes.push(el('p', { role: 'status' }, 'Your Agreement signature is saved, and nothing was paid. The current step status is unavailable; use “Re-check DACS steps” to check again.'));
      } else if (agreementSignedSigning && ev.protocol?.notSaved) {
        nodes.push(el('p', { role: 'status' }, view.writesSuspended === true
          ? 'Your Agreement signature is saved and this purchase is paused. This copy was not saved because newer progress exists; use “Re-check DACS steps” to check the saved status.'
          : 'Your Agreement signature is saved. This copy was not saved because newer progress exists; use “Re-check DACS steps” to read the saved status.'));
      } else if (noStart && typeof canApproveCreate === 'function' && canApproveCreate(view)) {
        nodes.push(el('p', { role: 'status' }, 'The plugin restarted. Your saved order request is ready and nothing was paid. Use “Approve Agreement CREATE” to record the order or “Re-check DACS steps” to check its status.'));
      } else if (noStart && !ev.protocol?.notSaved && (agreementCreateIssued || agreementSignedAnswered || view.agreementSignatureSaved !== true)) {
        nodes.push(el('p', { role: 'status' }, `${view.agreementSignatureSaved === true ? `Your Agreement signature is saved${agreementCreateIssued ? ' and the order request is ready' : ''}, but the` : 'The'} plugin was restarted during this purchase, so it cannot be started again here, and nothing was paid. ${view.canDecline && view.writesStopped !== true ? 'Use “No, end this purchase” to end it, or “Re-check DACS steps” to check its saved status.' : 'Use “Re-check DACS steps” to check its saved status.'}`));
      } else if (agreementCreateIssued && !issuedCanAct) {
        nodes.push(el('p', { role: 'status' }, (view.writesSuspended === true || view.sellerSuspension) && !startOnly
          ? `Your Agreement signature is saved and the order request is ready, but this purchase is paused and nothing was paid. Nothing needs to be signed again; use “Re-check DACS steps” to ${view.sellerSuspension ? 'resume or ' : ''}check its saved status.`
          : view.writesStopped === true
            ? 'Your Agreement signature is saved and the order request is ready, but writes are stopped and nothing was paid. Nothing needs to be signed again; use “Re-check DACS steps” to check its saved status.'
            : createAsked
              ? 'Your Agreement signature is saved and the order request is ready. This tab already asked your wallet to record the order, and nothing needs to be signed again; use “Re-check DACS steps” to check its saved status.'
              : startOnly && view.writesSuspended === true && (!startContinue.open || startContinue.other)
                ? `Your Agreement signature is saved and the order request is ready, but this purchase is paused and nothing was paid. ${startContinue.open ? 'Connect the wallet bound to this purchase' : 'Open the embedded wallet'} to resume it and record the order, or use “Re-check DACS steps” to check its saved status.`
              : startOnly && startContinue.other
                ? 'Your Agreement signature is saved and the order request is ready. Nothing needs to be signed again, and nothing was paid; connect the wallet bound to this purchase to record the order, or use “Re-check DACS steps” to check its saved status.'
              : startContinue && !view.autoAdvance && !startContinue.open
                ? 'Your Agreement signature is saved and the order request is ready. Nothing needs to be signed again, and nothing was paid; open the embedded wallet to record the order, or use “Re-check DACS steps” to check its saved status.'
                : 'Your Agreement signature is saved and the order request is ready. Nothing needs to be signed again, and nothing was paid. This page cannot record the order; use “Re-check DACS steps” to check its saved status.'));
      } else if (agreementSignedAnswered && (!canContinueSigned || view.sellerSuspension || view.writesSuspended === true || view.writesStopped === true)) {
        nodes.push(el('p', { role: 'status' }, view.writesSuspended === true || view.sellerSuspension
          ? 'Your Agreement signature is saved and the seller has answered, but this purchase is paused and nothing was paid. Nothing needs to be signed again; use “Re-check DACS steps” to resume or check its saved status.'
          : view.writesStopped === true
            ? 'Your Agreement signature is saved and the seller has answered, but writes are stopped and nothing was paid. Nothing needs to be signed again; use “Re-check DACS steps” to check its saved status.'
            : startContinue && !startContinue.open
              ? 'Your Agreement signature is saved and the seller has answered. Nothing needs to be signed again, and nothing was paid; open the embedded wallet to continue this order, or use “Re-check DACS steps” to check this purchase again.'
              : 'Your Agreement signature is saved and the seller has answered. Nothing needs to be signed again, and nothing was paid; use “Re-check DACS steps” to check this purchase again.'));
      } else {
        if (agreementCreateIssued) nodes.push(el('p', { role: 'status' }, view.writesSuspended === true
          ? `Your Agreement signature is saved and the order request is ready, but this purchase is paused and nothing was paid. “${simLabel('Record the DACS Agreement order')}” resumes this purchase, and your wallet then records the order.`
          : 'Your Agreement signature is saved and the order request is ready. Your wallet must now record the order; nothing was paid yet.'));
        if (agreementSignedAnswered) nodes.push(el('p', { role: 'status' }, 'Your Agreement signature is saved and the seller has answered. Nothing needs to be signed again, and nothing was paid yet.'));
        if (!(leaseNotice && leaseNotice.nonce === undefined) && (agreementCreateIssued || agreementSignedAnswered || beforePlan || canSignAgreement)) {
          if (!ev.protocol?.notSaved && (!agreementOnly || ['identity', 'agreement-signing'].includes(ev.protocol.stage))) nodes.push(action(simLabel(agreementCreateIssued ? 'Record the DACS Agreement order' : agreementSignedAnswered ? 'Continue the DACS Agreement order' : beforePlan ? 'Review the DACS purchase' : 'Sign the DACS Agreement'), () => start().finally(() => recoverLease().catch(() => {})), { id: 'dacs-sign-agreement' }));
        }
      }
      nodes.push(recheckAction());
      // Until the Agreement is planned this is the start page's No, afterwards the Agreement page's.
      if (view.canDecline && (!claimed || view.delivery.retirement === 'retired' || (leaseNotice && leaseNotice.nonce === undefined))) nodes.push(decline());
    } else if (note && view.status !== 'payment_uncertain') {
      nodes.push(el('p', {}, 'No resend is offered. With the wallet of this purchase connected, this page reports the payment\'s transaction hash to the server once it knows it. verify_deal only reads the saved purchase and cannot save a new hash.'));
    } else if (proven || notSent || (paymentStage && (heldState || timeOver || !readableTime))) {
      // The message replaces the payment actions and next step.
      if (paymentStage && view.recoveryHeld === true && !view.nodeChanged && !view.linkChanged && view.canDecline === true) {
        nodes.push(el('p', { class: 'warn', role: 'alert' }, holdText), decline());
      } else if (paymentStage && view.recoveryHeld === true && !view.nodeChanged && !view.linkChanged && view.writesSuspended === true && view.writesStopped !== true) nodes.push(recheckAction());
    } else if (view.status === 'awaiting_approval') {
      nodes.push(action(simLabel('Approve exact terms'), checkedPayment(view, async () => {
        const checked = provider, checkedAddress = address;
        needPaymentNetwork(t);
        needBoundWallet(t);
        let challenge;
        try {
          needAgreementTime(view);
          challenge = await api(`/portal/api/purchase/${id}/challenge`, { token, address });
        } catch (error) {
          // The pre-signature listing or network re-check found different
          // terms: show the persisted state instead of asking for a signature.
          if (['terms_changed', 'network_identity_mismatch', 'network_identity_unpinned', 'network_identity_unverified'].includes(error.code)) {
            render(await api(`/portal/api/purchase/${id}/view`, { token }));
          }
          throw error;
        }
        const sameWallet = () => requireSameWallet(checked, checkedAddress, t.buyer.wallet, t);
        sameWallet();
        let approved;
        try { approved = newApproval(t, view.termsHash, challenge.message); } catch (error) { refuse(error.message); }
        if (t.domain?.mode !== 'simulated-fixture' && typeof provider.setRelayAccess !== 'function') throw new Error('The embedded wallet cannot accept payment access.');
        const { challengeId, message, expiresAt } = challenge;
        let current = true, held = null;
        const approval = () => (current && provider === checked && address === checkedAddress && Date.parse(expiresAt) > signatureTime(view) && agreementCurrent(view)) || 'approval_consumed';
        const check = async () => {
          const valid = () => {
            sameWallet();
            needAgreementTime(view);
            if (!challengeId || approval() !== true) throw new Error('The approval expired or is unavailable. Try again to review fresh terms.');
          };
          valid();
          await confirmSignature(view, 'approval', { challengeId, message, expiresAt });
          valid();
          return true;
        };
        const approvalRefresh = async () => {
          if (!current) return 'approval_consumed';
          try {
            const fresh = await signatureRead(`/portal/api/purchase/${id}/view`, { token });
            if (fresh.writesStopped || fresh.writesSuspended || fresh.sellerSuspension) throw new Error('This purchase is paused. Check the saved purchase.');
            if (fresh.evidence?.outcomeUnknown) throw new Error('Purchase status is unknown. Check the saved purchase.');
            if (fresh.linkChanged || fresh.recoveryHeld || fresh.linkReadbackOnly || fresh.terms?.buyer?.wallet !== t.buyer.wallet)
              throw new Error('Approval is on hold. Check the linked wallet.');
            if (fresh.id !== id || fresh.status !== 'awaiting_approval' || fresh.termsHash !== view.termsHash || fresh.terms?.listing?.contentHash !== t.listing.contentHash)
              throw new Error('The saved purchase changed. Check the purchase before trying again.');
            if (!agreementCurrent(fresh) || (fresh.expiresAt !== undefined && !(Date.parse(fresh.expiresAt) > signatureTime(fresh)))
              || (fresh.linkExpiresAt !== undefined && !(Date.parse(fresh.linkExpiresAt) > signatureTime(fresh))))
              throw new Error('The purchase or wallet link expired or could not be verified. Check the saved purchase.');
            await check();
          } catch (error) {
            current = false;
            held = error.state ? new Error(`${error.state} Approval is on hold. Check the saved purchase.`) : error;
          }
          return approval();
        };
        // The wallet passes on a failed request as an error of its own, so the request's error is remembered here.
        let unanswered = null;
        const post = async (signature) => {
          needAgreementTime(view);
          if (approval() !== true) throw held ?? new Error('The approval expired or was already used. Check the saved purchase.');
          current = false;
          approvedPayments.save(id, approved);
          const next = await askPayment('approve', { challengeId: challenge.challengeId, signature }).catch((error) => { unanswered = error; return afterSignature(error); });
          return next;
        };
        await check();
        sameWallet();
        needAgreementTime(view);
        log('Sign the exact purchase terms in your wallet.');
        const signed = await walletSign(challenge.message, { operationId: id, approvalRevision: challenge.challengeId, purpose: 'approval', approval, approvalRefresh, submit: post })
          // The server's refusal over the fee limit is an answer: no payment was handed out, and the buyer reads why.
          .catch((error) => { throw unanswered?.code === 'write-fee-cap' ? unanswered : unanswered ? Object.assign(error, { signatureSent: true, viewRead: unanswered.viewRead }) : held ?? error; });
        const next = Object.hasOwn(signed, 'submitted') ? signed.submitted : await post(signed.signature);
        log('Approval recorded.', 'ok');
        await payHanded(next, checked, checkedAddress);
      })));
    } else if (keptPayment && !keptPayment.again) {
      nodes.push(el('p', { class: 'warn', role: 'alert' }, keptPayment.reason));
      if (!keptPayment.held) nodes.push(action(simLabel('Send payment from wallet'), retryKept));
      if ((keptPayment.held || view.sellerSuspension || keptPayment.byRecheck) && !resumable) nodes.push(recheckAction());
    } else if (view.status === 'payment_handoff' && ev.protocol?.nativePayment) {
      nodes.push(el('p', {}, 'This payment was given to the purchase page once, and this page cannot tell whether a wallet sent it. The purchase stays held, and the payment will not be given out again. Do not pay again. If your wallet shows a transaction hash, keep it. verify_deal only reads the saved purchase and cannot save a new hash.'));
    } else if (view.status === 'approved' || view.status === 'payment_handoff') {
      nodes.push(action(simLabel('Send payment from wallet'), checkedPayment(view, async () => {
        // A handoff gives a native payment out only once, so the approval and the wallet's network are checked before it.
        try { approvedRecord(); } catch (error) { refuse(error.message); }
        const checked = provider, checkedAddress = address;
        needAgreementTime(view);
        const next = await askPayment('handoff');
        await payHanded(next, checked, checkedAddress);
      })));
      if (view.sellerSuspension && !resumable) nodes.push(recheckAction());
    } else {
      if (ev.reportedTxHash) nodes.push(details([['Reported transaction', ev.reportedTxHash], ['Payment evidence', modeText(ev.paymentMode)]]));
      nodes.push(el('p', {}, nextText(ev.next, ev.protocol) ?? 'Nothing more to do here. Check status in ChatGPT.'));
      if (view.verification?.outcome && !view.paymentStatus) nodes.push(el('p', { class: 'muted' }, `Verification: ${view.verification.outcome}`));
    }
    if (resumable) nodes.push(...compact(
      view.writesSuspended === true && UNKNOWN_STATUSES.has(view.status) && (!(proven || notSent) || view.poll?.pending || view.checkFailed) ? el('p', {}, view.poll?.pending && !view.poll.noAnswer && (!view.poll.deadlineReached || view.resumePending)
        ? 'Checking this payment is in progress. No payment is sent again.'
        : keptPayment ? 'This payment stays on this page while the purchase is paused. Use “Re-check DACS steps” to continue.'
        : `Checking this payment was paused${view.checkFailed ? '' : ' while writes were stopped'}. Use “Re-check DACS steps” to continue. No payment is sent again.`) : null,
      recheckAction(),
    ));
    else if (!view.linkClosed && view.poll?.deadlineReached && !recheckShown) nodes.push(recheckAction());
    const statusText = readOnly && view.verification?.outcome !== 'chain_unproven' ? null
      : view.paymentStatus || (typeof unsent === 'object' && unsent?.ended && UNKNOWN_STATUSES.has(view.status) ? 'Payment status: unknown. Do not pay again.' : null);
    const waitSeconds = (ms) => { const s = Math.max(1, Math.ceil(ms / 1000)); return s === 1 ? '1 second' : `${s} seconds`; };
    const nextCheckText = Number.isFinite(view.verification?.retryAfterMs) && view.verification.retryAfterMs > 0
      ? `${view.verification.outcome === 'recheck_limit' ? 'Re-check limit reached; ' : view.verification.outcome === 'recheck_paused' ? 'Re-check is paused; ' : ''}next check is available in ${waitSeconds(view.verification.retryAfterMs)}.`
      : null;
    for (const text of [view.ended?.text, proven || notSent ? null : statusText, nextCheckText]) if (text) nodes.push(el('p', { role: 'status' }, text));
    if (note && !readOnly) nodes.splice(noteAt, 0, ...paymentWarning(note));
    flow(...compact(...nodes));
  };
  // Reports a wallet error and returns the last view the server answered, or `view` when no report of an unknown
  // outcome got through. The server keeps the hash given with an error only for a native payment. For any other payment
  // the hash goes first and on its own: the server stores it and reads it back, also if the error text is lost.
  async function reportWalletError(view, error) {
    if (error.notAsked) return view;
    const native = view.evidence?.protocol?.nativePayment;
    let latest = view, pending = null;
    const report = async (body) => {
      try {
        latest = await sendReport(body);
        if (latest.poll?.pending) pending = latest.poll;
      } catch (failure) {
        if (!error.outcomeUnknown && !native) throw failure;
        if (failure.code === 'payment_recovery_uncertain') error.unsure = true;
        const reason = native && Object.hasOwn(failure, 'code') && failure.message ? ` (${failure.message})` : '';
        log(`The wallet result could not be reported to the server.${reason}`, 'warn');
      }
    };
    if (error.outcomeUnknown && error.txHash && !native) await report({ txHash: error.txHash });
    const txHash = error.txHash ?? error.reportedHash;
    await report({ walletError: error.message, ...(native && txHash ? { txHash } : {}), ...(native && error.code ? { walletErrorCode: error.code } : {}) });
    return pending && !latest.poll && !ENDED.has(latest.status) ? { ...latest, poll: pending } : latest;
  }
  async function followPendingReport(reported) {
    if (!reported.poll?.pending) return;
    try {
      render(await recheckUntilSettled());
    } catch (error) {
      clearPendingCheck();
      await refreshIfStopped(error);
      throw error;
    }
  }
  function missingApprovalMessage(view) {
    const otherBrowser = view.evidence?.protocol?.nativePayment ? '' : ' You can also open this purchase in the browser where you approved it.';
    return `${NO_APPROVAL} ${paymentNotes.requestStatus(id, view.evidence)}${otherBrowser}`;
  }
  function missingApproval(error, view) {
    error.message = missingApprovalMessage(view);
    throw error;
  }
  async function pay(view) {
    if (!view.payload) {
      render(view);
      // A handoff the server refused before signing says why (the server's explanation of the refusal code).
      if (view.refusal) throw new Error(view.refusal.message);
      log(`No transaction to send (status ${view.status}).`);
      return;
    }
    if (!view.terms) {
      try { matchTerms(approvedRecord(), view.terms); }
      catch (error) {
        if (error.message === NO_APPROVAL) missingApproval(error, view);
        refuse(error.message, error.code);
      }
    }
    await confirmPayment(view);
    // Right before the wallet is asked, the wallet's network and the exact handoff are compared with the approval. A
    // refusal is not a wallet error: nothing is reported or noted.
    try {
      needAgreementTime(view);
      const record = approvedRecord();
      matchTerms(record, view.terms);
      matchApproved(record, view.payload, address);
    } catch (error) {
      try { render(view); } catch { /* An answer without terms cannot be drawn. The refusal is still shown. */ }
      if (error.message === NO_APPROVAL) missingApproval(error, view);
      refuse(error.message, error.code);
    }
    log('Confirm the transfer in your wallet.');
    unsent = null;
    const proof = view.evidence?.protocol?.nativePayment ? { blocked: !!view.evidence.reportedTxHash } : null;
    const walletSend = senderFor(proof, view.evidence), asked = provider, askedAddress = address;
    let held = null;
    const approvalRefresh = async () => {
      try {
        await confirmSignature(view, 'payment', { payload: view.payload });
        requireSameWallet(asked, askedAddress, view.terms.buyer.wallet, view.terms);
        needAgreementTime(view);
        matchApproved(approvedRecord(), view.payload, address);
        return true;
      } catch (error) {
        if (proof?.asked) proof.blocked = true;
        held = error;
        return false;
      }
    };
    let txHash = null, walletAsked = false;
    try {
      if (view.evidence?.protocol?.nativePayment) offlineAgreementBroker?.useNativePaymentLane();
      const timed = { payBy: steadyNow() + view.paymentEnd - purchaseTime(view) };
      txHash = await walletSend(view.payload, { effect: { operationId: id, purpose: 'payment', approvalRefresh, ...timed }, beforeAsk() { needAgreementTime(view); walletAsked = true; } });
    } catch (error) {
      if (held && !walletAsked) return keepUnasked(view, held, askedAddress);
      const reported = await reportWalletError(view, error);
      if (proof?.lease) {
        // The notice speaks of the wallet that was asked.
        if (provider === asked && address === askedAddress) leaseNotice = proof.lease;
        if (proof.lease.state === 'ended') await paymentNotes.alone(id, () => {
          if (proof.pending?.()) paymentNotes.clear(id);
        });
        render(reported);
        return;
      }
      if (error.code === 'wallet_changed' && error.notAsked && !proof?.asked && !paymentNotes.read(id)) {
        keptPayment = { view, reason: error.message };
        render(reported);
        throw error;
      }
      keptPayment = null;
      if (proof?.asked && !error.outcomeUnknown && !error.notAsked) {
        if (error.code === 'relay_access_denied') log(OTHER_BROWSER, 'bad');
        const answered = reported !== view; // false after a lost report: only the wallet's own proof counts
        const handoff = answered && reported.status === 'payment_handoff';
        const server = handoff && reported.verification?.outcome === 'no_transaction_reported';
        if (proof.empty && !error.unsure && !reported.evidence?.reportedTxHash && ['payment_handoff', 'payment_uncertain', 'cancelled'].includes(reported.status)) {
          if (server && !proof.local && proof.pending?.()) paymentNotes.clear(id);
          if ((proof.local || server) && !paymentNotes.read(id))
            // A report kept while writes are stopped or paused has no verification either, and says nothing about the terms.
            unsent = { kind: handoff && reported.verification === null && !reported.walletReports ? 'terms' : 'wallet', status: reported.status, ...(proof.busyBeforeSign ? { walletBusy: true } : {}) };
        }
        render(reported);
        if (unsent && !unsent.ended) return;
        throw new Error(`Your wallet stopped with an error. This payment may have been sent. Do not pay again. Keep your order number: ${id}.`);
      }
      render(reported);
      if (reported.poll?.pending) {
        // This page goes on checking by itself, so the text names no button.
        log(error.message, 'bad');
        return followPendingReport(reported);
      }
      if (error.outcomeUnknown && !error.notAsked) error.message = UNKNOWN_OUTCOME.payment(error.txHash ?? error.reportedHash ?? 'unknown', id, recheckShown);
      throw error;
    }
    keptPayment = null;
    let reported;
    try { reported = await sendReport({ txHash }); }
    catch (error) { if (paymentNotes.read(id)) render(view); throw error; } // The noted hash is shown.
    log(`Wallet result reported${reported.paymentStatus ? `. ${reported.paymentStatus}` : `; verification: ${reported.verification?.outcome ?? 'pending'}.`}`, reported.status === 'settled_verified' ? 'ok' : '');
    render(reported);
    // The server saved the hash and still reads the payment: this check joins that read and sends nothing.
    await followPendingReport(reported);
  }
  window.addEventListener('storage', (event) => {
    if (((unsent && !unsent.ended) || keptPayment) && lastView && event.key === `dacs:payment:${id}` && (!event.storageArea || event.storageArea === localStorage)) render(lastView);
  });
  render(await api(`/portal/api/purchase/${id}/view`, { token }));
  onConnected = async () => {
    if (hashToGive()) await locked(giveKnownHash)();
    else if (walletSource === 'embedded' && provider?.writeProfile?.()?.pinVersion) await locked(recoverLease)();
  };
  await onConnected();
}

// ---------------- identity add/remove (offline candidate) ----------------
// Provider methods follow the reviewed Demos wallet 0.5.7 source; they are not
// verified against an installed wallet. The portal asks the wallet exactly
// once, with the request the server recorded, and never retries.
async function sha256HexOf(value) {
  const bytes = new TextEncoder().encode(JSON.stringify(value ?? null));
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

// Which wallet answered, reported with its outcome: the server closes the
// action on the embedded wallet's own stopped-before-broadcast codes only
// when that wallet answered; an extension's codes keep the outcome unknown.
const answeringWallet = () => (walletSource === 'embedded' && provider?.isDacsEmbeddedWallet === true ? 'embedded' : 'extension');

async function walletOutcome(req) {
  const wallet = answeringWallet();
  let res;
  try {
    res = await provider.request({ method: req.method, params: req.params });
  } catch (error) {
    return { success: false, code: null, message: String(error?.message ?? error), wallet };
  }
  if (res && typeof res === 'object' && res.success === true) return { success: true, dataSha256: await sha256HexOf(res.data), wallet };
  if (res && typeof res === 'object' && res.success === false) return { success: false, code: res.error?.code ?? null, message: res.error?.message ?? null, wallet };
  return { success: false, code: null, message: 'unrecognized wallet response', wallet };
}

// Embedded wallet error codes whose contract (embedded-wallet/sdk-provider.mjs)
// is "failed before anything was signed or broadcast". Display only: the
// server decides the status (src/identities.mjs).
const EMBEDDED_PRE_SEND_CODES = new Set(['user_rejected', 'locked', 'invalid_params', 'not_configured', 'unsupported', 'upstream_unavailable', 'identity_mismatch', 'sdk_error', 'payload_mismatch', 'confirm_rejected', 'busy', 'held_for_review', 'invalid_request']);
// GitHub usernames: letters, digits and single inner hyphens, at most 39.
const GITHUB_USERNAME = /^[A-Za-z0-9](?:[A-Za-z0-9]|-(?=[A-Za-z0-9])){0,38}$/;
// Recovery as src/identities.mjs implements it: once the wallet was asked and
// its answer does not show that nothing was sent, the action stays in flight
// (wallet_requested / readback_pending / outcome_unknown) until readback shows
// the change, and new identity actions for the same wallet are refused
// meanwhile. Cancelling is possible only before the wallet is asked.
const IN_FLIGHT_NEXT = 'What happens next: this server keeps the action open until chain readback shows the change; “Check chain again” re-reads the chain. Until then, a new identity action for this wallet, whether started from ChatGPT or from the tester dashboard, is refused (identity_operation_in_progress), and that stays so after this one turns “outcome unknown” 10 minutes after the wallet was asked. An identity action can be cancelled only before your wallet is asked; this one was already asked. Other linked wallets, purchases are not affected.';
const CLOSED_NEXT = {
  rejected_before_send: 'This action is closed. You can start a new identity action for this wallet, from ChatGPT or from the tester dashboard.',
  failed_before_send: 'This action is closed and nothing was retried. Fix what the wallet reported (for example, publish the proof first or use your real handle), then start a new identity action for this wallet, from ChatGPT or from the tester dashboard.',
};

// The wallet's own answer for this action, from the server's persisted record.
function walletAnswer(view, tabSource) {
  const w = view.walletOutcome;
  if (!w || w.success !== false) return null;
  const source = w.wallet ?? tabSource;
  const said = w.message ? `Your wallet answered: ${w.message}` : 'Your wallet answered with an error and no message';
  let sent = 'The wallet did not say whether anything was sent.';
  if (source === 'embedded' && EMBEDDED_PRE_SEND_CODES.has(w.code)) sent = 'Nothing was signed or sent.';
  else if (source === 'embedded' && w.code === 'outcome_unknown') sent = 'The request may or may not have reached the node. It was not retried.';
  else if (source === 'embedded' && w.code === 'broadcast_rejected') sent = 'The node answered the request with a refusal.';
  let next = CLOSED_NEXT[view.status] ?? null;
  if (['wallet_requested', 'readback_pending', 'outcome_unknown'].includes(view.status)) next = IN_FLIGHT_NEXT;
  return el('div', { id: 'wallet-answer', class: 'bad', role: 'alert', 'data-wallet-code': w.code ?? '' },
    ...compact(el('p', {}, `${said}${w.code ? ` (${w.code})` : ''}. ${sent}`), next ? el('p', { class: 'muted' }, next) : null));
}

async function identityFlow(id) {
  const token = fragment.get('t') || sessionStorage.getItem(`dacs:${id}`);
  if (token) sessionStorage.setItem(`dacs:${id}`, token);
  // Which wallet answered, kept for this tab so a reload still explains it.
  const sourceKey = `dacs:${id}:wallet`;
  const rows = (view) => {
    const t = view.terms;
    return [
      ['Status', view.status],
      ['Action', t.action === 'add' ? `Add a ${t.kind} link` : `Remove a ${t.kind} link`],
      ['Handle', view.username ?? '(from the proof URL you provide)'],
      ['Your wallet', t.wallet],
      ['Network', simulatedProfile ? `${t.network} (configured label; SIMULATED fixture chain, not Demos testnet)` : `${t.network} (configured on this server; this page cannot see your wallet's network)`],
      ['Evidence', modeText(view.evidenceMode)],
    ];
  };
  const render = (view) => {
    const simulated = view.evidenceMode === 'simulated-fixture';
    const t = view.terms;
    const head = [el('h2', {}, sim('Demos identity link')), simulatedBanner(simulated), details(rows(view)), el('p', { class: 'muted' }, view.statusHelp ?? '')];
    // Before the wallet is asked the person can close the action here; the
    // server refuses once the wallet was asked.
    const cancel = () => action('Cancel this identity action', async () => {
      const cancelled = await api(`/portal/api/identity/${id}/cancel`, { token });
      log(cancelled.status === 'cancelled' ? 'Identity action cancelled. Nothing was sent to your wallet.' : `This identity action is ${cancelled.status}.`, 'ok');
      render(cancelled);
    }, { cls: '', secondary: true, id: 'identity-cancel' });
    if (view.status === 'awaiting_wallet') {
      return flow(...compact(...head, action('Use my connected wallet', async () => {
        needWallet({ writes: 'identity' });
        render(await api(`/portal/api/identity/${id}/connected`, { token, address }));
      }), cancel()));
    }
    if (view.status === 'awaiting_public_proof') {
      const proofBox = el('pre', { id: 'proof-text' }, '(not requested yet)');
      const urlInput = el('input', { id: 'proof-url', type: 'url', placeholder: t.kind === 'github' ? 'https://gist.github.com/<handle>/<id>' : 'https://x.com/<handle>/status/<id>', 'aria-label': 'Public proof URL' });
      return flow(...compact(...head,
        el('p', {}, `Step 1: get the proof text from your wallet. Step 2: publish it yourself ${t.kind === 'github' ? 'as a public gist' : 'as a public post'}. Publishing is public and permanent, and links that handle to your wallet address. Step 3: paste its public URL here.`),
        action('Get proof text from my wallet', async () => {
          needWallet({ writes: 'identity' });
          const res = await provider.request({ method: 'getWeb2IdentityProofPayload', params: [] });
          envelopeError(res);
          const proof = typeof res?.data === 'string' ? res.data : null;
          if (!proof) throw new Error('wallet did not return proof text');
          proofBox.textContent = proof;
        }, { cls: '' }),
        proofBox,
        urlInput,
        action('Use this proof URL', async () => {
          render(await api(`/portal/api/identity/${id}/proof`, { token, proofUrl: urlInput.value }));
        }),
        cancel(),
      ));
    }
    if (view.status === 'review') {
      const what = t.action === 'add'
        ? `Add the ${t.kind} handle ${view.username} (proof: ${view.proofUrl}) to wallet ${t.wallet}.`
        : `Remove the ${t.kind} handle ${view.username} from wallet ${t.wallet}.`;
      // Before the wallet is asked: a handle GitHub cannot have can never be
      // looked up (the server already refuses characters GitHub never allows;
      // this covers its stricter hyphen rules).
      const impossibleGithub = t.action === 'add' && t.kind === 'github' && typeof view.username === 'string' && !GITHUB_USERNAME.test(view.username);
      return flow(...compact(...head,
        el('p', {}, what),
        impossibleGithub
          ? el('p', { id: 'identity-handle-warning', class: 'warn', role: 'note' }, `“${view.username}” cannot be a GitHub username (GitHub allows letters, digits and single hyphens, at most 39 characters), so the wallet cannot look it up and nothing would be linked. Use “Cancel this identity action” below (or let it expire at ${fmtTime(Date.parse(view.expiresAt))}), then start again with a gist under your real GitHub username.`)
          : null,
        el('p', { class: 'muted' }, 'Your wallet shows the transaction and asks you to confirm before anything is sent. The amount is 0; any network fee is whatever your wallet shows. No points or rewards are promised.'),
        t.action === 'remove' ? el('p', { class: 'muted' }, 'Removing unlinks it on chain. It does not delete your public post or gist or past transactions, and it does not disconnect your wallet or delete your account.') : null,
        action(simLabel('Approve in my wallet'), async () => {
          needWallet({ writes: 'identity' });
          const asked = await api(`/portal/api/identity/${id}/request`, { token });
          log('Asking your wallet once. Nothing is retried automatically.');
          sessionStorage.setItem(sourceKey, walletSource);
          const outcome = await walletOutcome(asked.walletRequest);
          const reported = await api(`/portal/api/identity/${id}/report`, { token, outcome });
          log(`Wallet result recorded: ${reported.walletOutcome?.classification ?? 'unknown'}.`, reported.walletOutcome?.classification === 'wallet_reported_success' ? 'ok' : '');
          render(reported);
        }),
        cancel(),
      ));
    }
    const done = ['association_observed', 'removal_observed'].includes(view.status);
    return flow(...compact(...head,
      walletAnswer(view, sessionStorage.getItem(sourceKey)),
      done ? el('p', { class: 'ok' }, view.status === 'association_observed' ? 'Association observed on chain.' : 'Association no longer observed on chain.') : null,
      ['wallet_requested', 'readback_pending', 'outcome_unknown'].includes(view.status)
        ? action('Check chain again', async () => render(await api(`/portal/api/identity/${id}/view`, { token })), { cls: '' })
        : null,
    ));
  };
  if (!token) return flow(el('h2', {}, 'Identity link unavailable'), el('p', {}, 'This page was opened without its link token. Ask ChatGPT for a new identity action (start_identity_action).'));
  render(await api(`/portal/api/identity/${id}/view`, { token }));
}

function showLoadError(error) {
  flow(el('p', { class: 'bad' }, sellerTextLine(error.message)));
}

// ---------------- boot ----------------
(async () => {
  $('recheck').addEventListener('click', run(async () => {
    $('recheck').disabled = true;
    try {
      if (!(await findWallet())) log('Still no Demos wallet extension found.', 'bad');
    } finally {
      $('recheck').disabled = false;
    }
  }));
  $('use-embedded').addEventListener('click', run(useEmbeddedWallet));
  $('use-extension').addEventListener('click', run(useExtensionWallet));
  await Promise.all([findWallet(), detectSimulatedProfile()]);
  try {
    if (path[1] === 'authorize') await authorizeFlow(path[2]);
    else if (path[1] === 'link') await linkFlow();
    else if (path[1] === 'purchase') await purchaseFlow(path[2]);
    else if (path[1] === 'identity') await identityFlow(path[2]);
    else flow(el('p', {}, 'Unknown portal page.'));
  } catch (error) {
    showLoadError(error);
  }
})();
