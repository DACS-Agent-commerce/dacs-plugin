import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { TP1_IDENTITY_RECORD, TP1_IDENTITY_RECORD_DIGEST } from '../../public/portal/tp1-identity-record.mjs';
import { approvalMessage, matchingPayment, saveApproval } from './approved-record.mjs';
import { createCleanupStack, freshPassword, launchTestChrome, openRecordedPage, uiCreate } from './embedded-wallet-fixtures.mjs';
import { tabStorage } from './portal-auto-harness.mjs';

const { network, chainIdentity, pinVersion } = TP1_IDENTITY_RECORD;
const PRICED = { rail: 'demos-native:DEM', seller: { payee: '0x' + '71'.repeat(32) }, price: { amount: '2.5', amountOs: '2500000000' } };
const pageOrigin = 'http://127.0.0.1:8080';
const assets = new URL('../../public/portal/', import.meta.url);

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
  approval = status === 'approved', respond = (_step, value) => value, changeOnAnswer, token = 'example' } = {}) {
  const cleanups = createCleanupStack();
  t.after(() => cleanups.run());
  const { page, requests, consoleErrors } = await openRecordedPage(browser, cleanups);
  page.setDefaultTimeout(5000);
  const origin = bin ?? pageOrigin;
  const approvedDomain = { mode: 'public-chain-read', network, chainIdentity };
  const terms = { network, listing: {}, buyer: {}, ...PRICED, protocol: { transportBinding: { source } }, domain: { ...approvedDomain, ...domain } };
  const view = { id: 'example', termsHash: 'terms', terms, status, scopes: [], evidence: {} };
  const headers = [];
  let address;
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
    const calls = [...original.matchAll(/^ +provider.*\.setRelayAccess.*;$/gm)];
    assert.equal(calls.length, 2);
    const call = calls[removeCall === 'approve' ? 0 : 1];
    reverted = original.slice(0, call.index) + original.slice(call.index + call[0].length);
    assert.equal([...reverted.matchAll(/^ +provider.*\.setRelayAccess.*;$/gm)].length, 1);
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
    if (name.endsWith('/challenge')) return purchase({ message: flow === 'authorize'
      ? url.host + ' requests a DACS wallet signature\n\nLogin\n\norigin: ' + origin + '\npurpose: account-login\naddress: ' + address
      : approvalMessage({ id: 'example', terms, termsHash: view.termsHash, address }), challengeId: 'example', expiresAt: new Date(8640000000000000).toISOString() });
    if (name.endsWith('/complete')) return json({ redirectTo: '#done' });
    if (name.endsWith('/approve') || name.endsWith('/handoff')) {
      return purchase({ ...view, payload: payment(address), relayAccess: { capability: name.endsWith('/approve') ? 'approved' : 'handed' } });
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
  await page.locator('#use-embedded').click();
  const scope = page.locator('#embedded-wallet');
  const password = freshPassword();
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
  await page.evaluate(() => { window.calls.length = window.results.length = 0; });
  assert.equal(requests.some(({ url }) => url.includes('offline-agreement-broker')), false);
  return { page, scope, password, headers, requests,
    /**
     * Waits until `count` payments have ended. The relay here refuses every call but the connection probe, so a payment that matches ends at the wallet's first node read.
     * Each relay call carried exactly `access`. The page made `signatures` signatures, none of them for a payment, and asked for no binding,
     * which the wallet needs before it signs or sends a payment.
     */
    async paymentStopped({ access, count = 1, signatures = 0 }) {
      await page.waitForFunction((n) => window.results.filter((r) => r.error).length === n, count);
      const codes = await page.evaluate(() => window.results.filter((r) => r.error).map((r) => r.error.code));
      assert.deepEqual(codes, Array(count).fill('upstream_unavailable'));
      assert.ok(headers.length > 0);
      assert.deepEqual([...new Set(headers)], [access]);
      assert.equal(await page.evaluate(() => window.primitives), signatures);
      assert.equal(requests.some(({ url }) => url.includes('devnet-native-wallet-binding')), false);
    },
    click: (name) => page.getByRole('button', { name }).click(),
    log: () => page.evaluate(() => ({ calls: window.calls, events: window.events, results: window.results })) };
}
