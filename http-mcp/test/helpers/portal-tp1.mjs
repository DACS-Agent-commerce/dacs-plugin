import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { TP1_IDENTITY_RECORD, TP1_IDENTITY_RECORD_DIGEST } from '../../public/portal/tp1-identity-record.mjs';
import { PURPOSES } from '../../src/wallet/challenges.mjs';
import { portalAuthChallenge } from './portal-auth-challenges.mjs';
import { approvalMessage, matchingPayment, saveApproval } from './approved-record.mjs';
import { createCleanupStack, freshPassword, launchTestChrome, openRecordedPage, uiCreate } from './embedded-wallet-fixtures.mjs';
import { tabStorage } from './portal-auto-harness.mjs';

const { network, chainIdentity, pinVersion } = TP1_IDENTITY_RECORD;
const RAIL = 'demos-native:DEM';
const AGREEMENT_PROFILE = 'dacs-chatgpt-plugin/sr2-wallet-agreement/v1';
const PRICED = { rail: RAIL, seller: { claim: 'did:demos:agent:' + '71'.repeat(32), payee: '0x' + '71'.repeat(32) }, price: { amount: '2.5', amountOs: '2500000000' } };
const pageOrigin = 'http://127.0.0.1:8080';
const assets = new URL('../../public/portal/', import.meta.url);

/** Full purchase terms matching the fields the server stores and repeats in `/view`. */
export function seededPurchaseTerms(h, { seller, listingId = 'fixture-report', version = 1, price = '3', amountOs = '3000000000', at = Date.now() } = {}) {
  const { network: chainNetwork, pinnedIdentity } = h.app.services.chain;
  return {
    profile: 'dacs-chatgpt-plugin/fixed-price-dem-purchase/v1',
    operation: 'purchase',
    network: chainNetwork,
    rail: RAIL,
    domain: { network: chainNetwork, rail: RAIL, mode: 'public-chain-read', chainIdentity: pinnedIdentity },
    seller: { claim: seller.claim, payee: seller.address },
    listing: { listingId, version, contentHash: 'a'.repeat(64), anchor: null },
    price: { amount: price, amountOs },
    preparedAt: new Date(at).toISOString(),
    approvalExpiresAt: new Date(at + 3_600_000).toISOString(),
  };
}

/** The `evidence.protocol` of a purchase at its first step, with the exact fields that the server gives one with a transport source. */
const protocolEvidence = ({ profile, jobId }) => ({
  profile, jobId, stage: 'identity', revision: 0, next: 'example',
  agreement: null, commitment: null, claim: null, paymentEvidence: null, delivery: null, bundle: null,
  layers: { transfer: 'not-observed', dacsPurchase: 'not-evidenced', service: 'not-delivered', completedCopies: 'not-exchanged', humanAcceptance: 'not-recorded' },
  limits: Object.fromEntries(['substrate', 'wallet', 'vet', 'railRegistry', 'commitment', 'payment', 'bundleFinalization', 'finality', 'humanAcceptance', 'agreementAnchor']
    .map((name) => [name, 'example'])),
  lastAttempt: null, historical: true,
});

/** Scripted `POST /portal/api/purchase/:id/view` answer carrying the exact fields of the server's `purchaseView`. */
export function scriptedPurchaseView({ id = 'example', status = 'awaiting_approval', termsHash = 'terms', terms = {}, evidence = {},
  expiresAt = '2026-01-01T01:00:00.000Z', linkExpiresAt = '2026-01-01T01:00:00.000Z', delivery = null, sellerSuspension = null, writesSuspended = false, agreementSignatureSaved = false, agreementWaitingForSeller = false } = {}) {
  const net = terms.network ?? network;
  const rail = terms.rail ?? RAIL;
  const preparedAt = terms.preparedAt ?? '2026-01-01T00:00:00.000Z', serverNow = Date.parse(preparedAt);
  const baseDomain = { network: net, rail, mode: 'public-chain-read', chainIdentity };
  const builtTerms = {
    profile: terms.profile ?? 'dacs-chatgpt-plugin/fixed-price-dem-purchase/v1',
    operation: terms.operation ?? 'purchase',
    network: net,
    rail,
    domain: { ...baseDomain, ...terms.domain },
    buyer: { accountId: 'acc_example', wallet: '', ...terms.buyer },
    seller: { ...PRICED.seller, ...terms.seller },
    listing: { listingId: 'example', version: 1, contentHash: 'a'.repeat(64), anchor: null, ...terms.listing },
    price: { ...PRICED.price, ...terms.price },
    preparedAt,
    approvalExpiresAt: terms.approvalExpiresAt ?? expiresAt,
    ...(['awaiting_approval', 'approved'].includes(status) ? { paymentPossibleUntil: serverNow + 60_000 } : {}),
    ...(terms.protocol ? { protocol: { profile: AGREEMENT_PROFILE, jobId: null, ...terms.protocol } } : {}),
  };
  const builtEvidence = {
    listingMode: 'public-chain-read',
    directoryMode: 'public-chain-read',
    paymentMode: null,
    simulated: false,
    reportedTxHash: null,
    networkIdentity: `genesis ${builtTerms.domain.chainIdentity}`,
    commitment: null,
    receipt: null,
    next: null,
    actionable: status === 'awaiting_approval' || status === 'approved',
    ...(builtTerms.protocol ? { protocol: protocolEvidence(builtTerms.protocol) } : {}),
    ...evidence,
  };
  return { id, status, serverNow, terms: builtTerms, termsHash, delivery, expiresAt, linkExpiresAt, sellerSuspension, writesSuspended, agreementSignatureSaved, agreementWaitingForSeller, evidence: builtEvidence };
}

/** The `terms` and `evidence` of a purchase prepared on the simulated fixture network, for `scriptedPurchaseView` and `openPortal`. */
export function simulatedPurchase({ seller, listingId, price, amountOs, commitment = null }) {
  return {
    terms: {
      domain: { mode: 'simulated-fixture', chainIdentity: null },
      seller: { claim: seller.claim, payee: seller.address },
      listing: { listingId, version: 1, contentHash: 'a'.repeat(64), anchor: null },
      price: { amount: price, amountOs },
    },
    evidence: {
      listingMode: 'simulated-fixture',
      directoryMode: 'simulated-fixture',
      simulated: true,
      networkIdentity: 'SIMULATED fixture (no real chain identity)',
      commitment,
    },
  };
}

/** Answers `POST /view` of purchase `id` on `origin` with a simulated purchase of `wallet`, in the status that `status()` returns. */
export async function routeSimulatedPurchaseView(page, { origin, id, status, wallet, ...purchase }) {
  const { terms, evidence } = simulatedPurchase(purchase);
  await page.route(`${origin}/portal/api/purchase/${id}/view`, (route) => {
    if (route.request().method() !== 'POST') return route.fallback();
    return route.fulfill({ json: scriptedPurchaseView({ id, status: status(), terms: { ...terms, buyer: { accountId: 'acc_simulated', wallet } }, evidence }) });
  });
}

/** Scripted `POST /portal/api/purchase/:id/challenge` answer carrying the exact fields of `challenges.issue`. */
export function scriptedPurchaseChallenge({ challengeId = 'example', message, address, expiresAt = new Date(8640000000000000).toISOString() }) {
  return { challengeId, message, address, expiresAt };
}

/** Returns the seven wallet transport fields for a page origin. */
export function transport(origin = pageOrigin) {
  return { profile: 'testnet-tp1', network, chainIdentity, pinVersion,
    rpcUrl: origin + '/portal/api/devnet-native-wallet-rpc', bindingUrl: origin + '/portal/api/devnet-native-wallet-binding',
    authorityUrl: origin + '/portal/api/tp1/authority' };
}

/** Returns a matching authority answer with optional field changes. */
export function authority(changes) {
  return { profile: 'testnet-tp1', network, chainIdentity, pinVersion, recordDigest: TP1_IDENTITY_RECORD_DIGEST, observedAt: Date.now(), ...changes };
}

/** Returns the wallet payload for one native send. */
export function payment(from) {
  return matchingPayment(PRICED, from);
}

/** Launches one browser for the test and closes it after all its cases. */
export async function testBrowser(t) {
  const cleanups = createCleanupStack();
  t.after(() => cleanups.run());
  return (await launchTestChrome(cleanups)).browser;
}

// Intent-enabled purchases open the wallet in intent/start.mjs. Both openers
// receive the transport and provider callback and use the bridge's session factory.
function recordWalletModule(source) {
  return source.replace(/^export async function openEmbeddedWallet\(.*\) \{$/m, `$&
    window.transport = transactionTransport;
    const ready = onProviderReady;
    onProviderReady = (provider) => { window.wallet = provider; ready(provider); };`).replace('return createSdkWalletSession(', `
    class RecordingDemos extends Demos {
      async connectWallet(...args) {
        await super.connectWallet(...args);
        const lookup = this.crypto.getIdentity.bind(this.crypto), sign = this.crypto.sign.bind(this.crypto);
        this.crypto.getIdentity = async (...input) => {
          if (window.pauseLookup) await new Promise(resolve => { window.releaseLookup = resolve; });
          return lookup(...input);
        };
        this.crypto.sign = (...input) => { window.primitives++; return sign(...input); };
      }
      async signMessage(message, options) {
        window.events.push(options.raw ? 'auth' : 'sign');
        return super.signMessage(message, options);
      }
    }
    class RecordingIdentities extends Identities {
      async createWeb2ProofPayload() { window.events.push('proof'); return 'demos:dw2p:ed25519:example'; }
    }
    const session = createSdkWalletSession(`).replace('DemosCtor: Demos, IdentitiesCtor: Identities, validateMnemonic, approve,', `
      DemosCtor: RecordingDemos, IdentitiesCtor: RecordingIdentities, validateMnemonic,
      approve: () => { window.events.push('approve'); return true; },`).replace('transactionTransport, anchorJournal });', `transactionTransport, anchorJournal });
    const request = session.request.bind(session);
    session.request = async (args) => {
      window.calls.push(args.method);
      if (args.effect) window.effect = args.effect;
      const result = await request(args);
      window.results.push(result);
      return result;
    };
    const profile = session.getWriteProfile.bind(session);
    session.getWriteProfile = () => window.profileChange ? { ...profile(), ...window.profileChange } : profile();
    return session;`);
}

/**
 * Opens the portal assets with scripted route answers, or uses the listening bin for the page and profile.
 * `approval` saves the buyer's approval of the unchanged domain in the page's storage. `respond(step, value)` returns the
 * answer to one purchase request. `changeOnAnswer` changes the wallet session's network profile while its `step` is being
 * answered.
 */
export async function openPortal(t, browser, { bin, flow = 'purchase', status = 'approved', profile, domain, source, answer, removeCall,
  approval = status === 'approved', respond = (_step, value) => value, changeOnAnswer, token = 'example', extension, terms: termsOverrides, evidence: evidenceOverrides } = {}) {
  const cleanups = createCleanupStack();
  t.after(() => cleanups.run());
  const { page, requests, consoleErrors } = await openRecordedPage(browser, cleanups);
  page.setDefaultTimeout(5000);
  const origin = bin ?? pageOrigin;
  // In the key order of the scripted view: the page compares two approvals as JSON text.
  const approvedDomain = { network, rail: RAIL, mode: 'public-chain-read', chainIdentity };
  const view = flow === 'purchase'
    ? scriptedPurchaseView({
        id: 'example',
        status,
        termsHash: 'terms',
        terms: {
          ...termsOverrides,
          ...(source !== undefined ? { protocol: { transportBinding: { source } } } : {}),
          domain: { ...approvedDomain, ...termsOverrides?.domain, ...domain },
          ...(extension ? { buyer: { accountId: 'acc_example', wallet: extension.address } } : {}),
        },
        evidence: evidenceOverrides,
      })
    : flow === 'authorize'
      ? { prompt: 'login', clientName: 'example', redirectOrigin: origin, resource: origin + '/mcp',
          scopes: [{ scope: 'dacs.account.read', description: 'example' }], resourceScopes: ['dacs.account.read'] }
      : { id: 'example', status, statusHelp: '', terms: { action: 'add', kind: 'github', wallet: '', network, username: null }, proofUrl: null, username: null,
          expiresAt: '2026-01-01T00:30:00.000Z', evidenceMode: 'public-chain-read', walletOutcome: null,
          history: [['created', { status: 'prepared' }], ['awaiting_wallet', { reason: 'portal opened' }], ['awaiting_public_proof', { connected: '' }]]
            .map(([type, data], i) => ({ seq: i + 1, at: '2026-01-01T00:00:00.000Z', type, data })) };
  const terms = view.terms;
  const headers = [];
  const extCalls = [];
  let address = extension?.address;
  if (extension) {
    await page.exposeFunction('__simExtension', async (method, params) => {
      extCalls.push(method);
      if (method === 'connect') return { success: true, data: { address: extension.address } };
      if (method === 'sign' && typeof params?.[0] === 'string' && extension.signHex) {
        return { success: true, data: { signature: extension.signHex(params[0]) } };
      }
      return { success: false, error: { message: 'unsupported' } };
    });
    await page.addInitScript(() => {
      const provider = { request: ({ method, params }) => window.__simExtension(method, params ?? []) };
      window.addEventListener('demosRequestProvider', () => window.dispatchEvent(new CustomEvent('demosAnnounceProvider', { detail: { provider } })));
    });
  }
  await page.addInitScript(() => {
    window.primitives = 0;
    window.events = [];
    window.calls = [];
    window.results = [];
    const send = window.fetch;
    window.fetch = (...args) => {
      if (String(args[0]).endsWith('/tp1/authority')) window.events.push('GET');
      return send(...args);
    };
  });
  const path = '/portal/' + flow + '/example';
  let reverted;
  if (removeCall) {
    const original = await readFile(new URL('portal.js', assets), 'utf8');
    // Approval and handoff share one call. An empty statement takes its place, because an else follows it.
    const call = 'provider.setRelayAccess?.(next.relayAccess?.capability);';
    const parts = original.split(call);
    assert.equal(parts.length, 2);
    assert.equal(original.match(/setRelayAccess\?\.\(/g).length, 1);
    reverted = parts.join(';');
  }
  await page.route('**/*', async (route) => {
    const req = route.request();
    const url = new URL(req.url());
    if (url.origin !== origin) return route.abort();
    const name = url.pathname;
    if (name === path) return bin ? route.continue() : route.fulfill({ path: new URL('index.html', assets).pathname });
    if (name.startsWith('/portal/assets/')) {
      const file = name.slice('/portal/assets/'.length);
      if (file === 'portal.js' && !bin) {
        const original = reverted ?? await readFile(new URL(file, assets), 'utf8');
        const body = original.replace('async function pay(view) {', 'async function pay(view) { window.payCalls++;')
          .replace('async function savedPlan()', `Object.assign(window, { purchaseFlow, walletSign, signAgreement, planAgreement, countersign,
            useProvider(value, source) { provider = value; walletSource = source; }, setPageSdk(value) { pageSdk = value; }, payCalls: 0 });
          async function savedPlan()`);
        return route.fulfill({ body, contentType: 'text/javascript' });
      }
      if (file === 'embedded-wallet-bridge.mjs' || file === 'intent/start.mjs') {
        const original = bin ? await (await route.fetch()).text() : await readFile(new URL(file, assets), 'utf8');
        return route.fulfill({ body: recordWalletModule(original), contentType: 'text/javascript' });
      }
      return bin ? route.continue() : route.fulfill({ path: new URL(file, assets).pathname });
    }
    const json = (value) => route.fulfill({ json: value });
    const step = name.split('/').at(-1);
    const purchase = async (value) => {
      if (changeOnAnswer?.step === step) await page.evaluate((change) => { window.profileChange = change; }, changeOnAnswer.change);
      return json(respond(step, structuredClone(value)));
    };
    if (name.endsWith('/embedded-wallet/profile')) return bin ? route.continue() : json(profile ?? { writes: 'testnet-tp1', ...transport(origin) });
    if (name.endsWith('/tp1/authority')) return answer === 'abort' ? route.abort() : json(authority(answer));
    if (name.endsWith('/stop-state')) return json({ stopped: false });
    if (name.endsWith('/view')) return purchase(view);
    if (flow === 'purchase' && name.endsWith('/wallet-check')) return json({ id: view.id, ready: true });
    if (name.endsWith('/challenge')) return purchase(scriptedPurchaseChallenge({
      challengeId: 'example',
      address,
      expiresAt: new Date(8640000000000000).toISOString(),
      message: flow === 'authorize'
        ? portalAuthChallenge({ purpose: PURPOSES.LOGIN, origin, address })
        : approvalMessage({ id: 'example', terms, termsHash: view.termsHash, address }),
    }));
    if (name.endsWith('/complete')) return json({ redirectTo: '#done' });
    if (name.endsWith('/approve') || name.endsWith('/handoff')) {
      return purchase({ ...view, paymentEnd: view.serverNow + 60_000, payload: payment(address), relayAccess: { capability: name.endsWith('/approve') ? 'approved' : 'handed' } });
    }
    if (name.endsWith('/report')) return purchase(view);
    // The server answers the wallet's connection probe without any access, as in `wallet-rpc.mjs`. Every other relay call needs it.
    if (name.endsWith('/devnet-native-wallet-rpc') && req.method() === 'GET') return json({ result: 200, response: { relay: 'dacs-native-only', profile: 'devnet-native' } });
    if (name.includes('devnet-native-wallet-')) {
      headers.push(req.headers()['x-dacs-relay-access']);
      return route.fulfill({ status: 403, json: { error: 'relay_access_denied' } });
    }
    return route.abort();
  });
  await page.goto(origin + path + '#t=' + token);
  let scope = null, password = null;
  if (!extension) {
    await page.locator('#use-embedded').click();
    scope = page.locator('#embedded-wallet');
    password = freshPassword();
    try {
      address = await uiCreate(scope, password);
      await page.locator('#connect').click();
      await page.waitForFunction(() => window.calls.includes('connect'));
    } catch (error) {
      throw new Error(consoleErrors.join('\n') || 'wallet connection failed', { cause: error });
    }
    if (flow === 'purchase' && !bin) {
      await page.waitForFunction(() => typeof window.walletSign === 'function');
      // The page was drawn before the wallet existed: draw it again with the buyer's address, and with the approval saved.
      terms.buyer.wallet = address;
      if (approval) {
        const storage = tabStorage();
        saveApproval({ storage, id: view.id, terms: { ...terms, domain: approvedDomain }, termsHash: view.termsHash, address });
        for (const key of storage.keys()) await page.evaluate(([name, value]) => localStorage.setItem(name, value), [key, storage.getItem(key)]);
      }
      await page.evaluate(() => window.purchaseFlow('example'));
    }
  }
  await page.evaluate(() => { window.calls.length = window.results.length = 0; });
  assert.equal(requests.some(({ url }) => url.includes('offline-agreement-broker')), false);
  return { page, scope, password, headers, requests, consoleErrors, extCalls,
    /**
     * Waits until `count` payments have ended. The relay here refuses its access to every call but the connection probe, so a payment that matches ends at the wallet's first node read, which names that refusal.
     * Each relay call carried exactly `access`. The page made `signatures` signatures, none of them for a payment, and asked for no binding,
     * which the wallet needs before it signs or sends a payment.
     */
    async paymentStopped({ access, count = 1, signatures = 0 }) {
      await page.waitForFunction((n) => window.results.filter((r) => r.error).length === n, count);
      const codes = await page.evaluate(() => window.results.filter((r) => r.error).map((r) => r.error.code));
      assert.deepEqual(codes, Array(count).fill('relay_access_denied'));
      assert.ok(headers.length > 0);
      assert.deepEqual([...new Set(headers)], [access]);
      assert.equal(await page.evaluate(() => window.primitives), signatures);
      assert.equal(requests.some(({ url }) => url.includes('devnet-native-wallet-binding')), false);
    },
    click: (name) => page.getByRole('button', { name }).click(),
    log: () => page.evaluate(() => ({ calls: window.calls, events: window.events, results: window.results })) };
}
