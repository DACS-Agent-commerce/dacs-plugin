import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { SWITCHES, loadConfig } from '../src/config.mjs';
import { createEphemeralWallet } from './fixtures/wallet.mjs';
import { linkAccount, CookieJar, completeAuthorizationInBrowser, TestOAuthProvider } from './helpers/oauth.mjs';
import { auth } from '@modelcontextprotocol/client';
import { startHarness } from './helpers/harness.mjs';
import { startTestIssuer } from './fixtures/test-issuer.mjs';
import { switchView } from './helpers/env-contract-view.mjs';

const base = { DACS_PUBLIC_ORIGIN: 'https://plugin.example', DACS_OAUTH_COOKIE_KEYS: 'k'.repeat(32) };
const hash = (v) => createHash('sha256').update(v).digest('hex');
// portal.js and portal.css include the purchased report view, which renders
// only when the shell carries data-showcase-report-view (DACS_SHOWCASE_REPORT_VIEW=1).
const legacy = {
  // The note of the embedded wallet has an id, so that the page can say which wallet pays on this server.
  'index.html': 'b071ab9c3cb82f5bf0afe83d19f0b0a0dc7130aa08568778342902b52293c437',
  // With the showcase ledger's import and its two mounts (they render nothing while DACS_SHOWCASE_LEDGER is off),
  // the seller identity panel (DACS_SELLER_IDENTITIES, off by default), the Agreement plan
  // step's status check after a plan-step error, and its warning kept to a step that may still run,
  // and pay() telling the buyer that a native payment cancelled meanwhile refused this attempt
  // (an earlier one may have been sent), why a handoff was refused before signing, and that a
  // purchase whose transfer has a cancelled payment's terms was not cancelled; its report
  // carries the wallet's error code; and the sign-in page's Warning row (only for a view with
  // clientNote, sent only with DACS_ALLOW_LOOPBACK_REDIRECTS=1). Plus the funding help's api() error line, which
  // appends a refusal's buyerFunding sentence (unchanged output when a response carries none).
  // v2 removes the publication flow/capability and unused transaction-kind
  // constant. Buyer and identity flows keep their existing write holds.
  // Plus pay() throwing, for a handoff refused before signing, the server's explanation of the refusal
  // code (view.refusal.message) in place of the fixed text.
  // The pinned testnet transport, payment checks and relay access replace the two broker branches.
  // Embedded payments carry the purchase operation ID to the wallet.
  // An approval signature comes back as the signature and the submitted answer only.
  // The embedded wallet opens only after a readable, recognized profile answer and can be chosen again after a failure.
  // A payment that may have been sent is noted in the browser and shown as a warning in place of the payment actions.
  // The texts for a payment with an unknown outcome show the order number and name no cancellation.
  // A browser that cannot note a payment is told so before the server hands the payment out.
  // The purchase page says when its link expires.
  // Each payment is compared with the purchase the buyer approved before the wallet is asked.
  // The Agreement page offers "No, end this purchase", and an unproven payment is told as unknown in place of its code.
  // An immediate native refusal says plainly that nothing was sent only when this tab's wallet record proves it.
  // Step-by-step signing refuses an unknown wallet profile and SDK purchase terms, the wallet waits for the boot profile read, and it is told what the page knows.
  // The buyer's first Re-check click sends explicit resume and any retained suspension id; follow-up polls stay automatic.
  // The wallet link page asks for the link's separate code, and a wallet call the relay refuses names the browser to use.
  // Before a payment or delayed purchase signature, the page compares the wallet object, address and payment network with the ones it checked, and keeps an unasked handed-over payment in memory so the buyer can continue with the right wallet.
  // Fence-wait timeouts never prove nothing was sent, and an unknown-outcome view ends any unsent proof.
  // A payment_recovery_uncertain refusal on Re-check ends any live unsent proof and redraws the last view.
  // Shared endProof helper also covers /auto/recheck; pending wallet-error reports keep checking and stop refusals read /view once.
  // Log unknown-outcome wallet error before follow-up, end unsent proof on refused /report, draw Re-check at deadline and after stop refusal, and keep non-DACS pending poll.
  // A payment handed out while the wallet changed is kept for the right wallet, a retry reads the purchase first, and each request of the Agreement broker compares the wallet.
  // A repeated payment shows the purchase as it was just read, and a settled purchase drops the kept payment.
  // A click on a kept payment goes on only while the purchase it just read and drew still keeps that payment.
  // The default page offers Re-check DACS steps for open native payments, shows pause/limit wait times, and directs buyers to the click.
  // Its texts name that button only while the page shows it, and a click refused by a stop or a saved pause draws the saved state.
  // A payment that no wallet was asked for offers no Re-check unless it is paused, a check that ran out of time draws its view before it logs, and a page that goes on checking by itself names no button.
  // A payment the server refuses because it may already be out, or was already given to a wallet, draws the saved purchase again.
  // One text for a payment that the server's saved facts prove was not sent, and a line beside the Re-check button that says what a press may do.
  // The wallet link code field submits once on Enter while Continue is idle.
  // The last DACS step shows its bounded cause code and says of a saved reason only that it is not shown.
  // The link code field leaves an Enter that an input method still composes with (key code 229) alone.
  // Only final refusal codes of the report route count as answered for a reported hash; passing refusals, timeouts and unknown codes leave it to be given again.
  // Omit the wallet check button and display CHECK_STATUS when a payment note has no nonce.
  // A hash is reported in its bare form, and a full record of reports leaves it to be given again.
  // A click that meets a changed purchase draws it again once, and a wallet that was busy before it was asked to sign is named as the reason.
  // A fetched Agreement request hides the sign button and shows its server state and how to move on.
  // The page's load error and each text of the showcase ledger are drawn as one plain line.
  // Paused expiries show wallet status and available actions. Pending checks keep the resume click.
  // Agreement actions follow the latest view and saved retirement.
  // Payment time follows server time, holds, stops, and updated guidance text.
  // Agreement deadline follows server time on the steady clock; hold and suspended notices stay visible.
  // The waiting state appears only while the purchase waits for the seller's answer, with distinct text for issued order requests, unsaved copies, paused purchases, and automatic polling.
  // Signed Agreement pages hide inactive action buttons, use signed-status headings, reflect paused and already-asked states without promising automatic polling, and keep the continuation button on pages that can proceed.
  // The page asks the server right before each wallet request, reads the saved purchase after a failed signature request, and keeps the button of a paused, ready order.
  // Each check before a payment has a time limit, a held purchase has its own text, and a kept payment stays beside the Re-check button.
  // The notice of a wallet permission names the possible next step, handles cancellation and unknown states, shares the lost-permission sentence with the recovery dialog, and preserves a newer wallet's notice on a late error answer.
  // The payment review shows the named notice and terms without payment controls or a report reminder.
  // The page carries the lost-permission sentence itself.
  // Show the saved next step while the seller checks a verified payment.
  // After the approval the page shows the server's own refusal over the fee limit.
  // It says when a delivery is not confirmed yet, names a missing delivery record as not read back yet, and says that a report verifies only when it did.
  // The page says which wallet pays on this server, limits the time of each read of a re-check, and says when a check ended without an answer.
  // It names what is saved for the order and the delivery, and says that the price was not sent where nothing was paid.
  'portal.js': '213fe9b2694f301e38356b16184048d128dd1faf0fb0728e683736ff89b809e4',
  'portal.css': '89a42fa639c0cdd45a5fdd51ec33a4a9fcb218f2017e8528615c263687d3cb49',
};

test('probe switch requires exactly 1, stays off by default, and its switch file entry matches config', () => {
  assert.equal(loadConfig(base).walletExtensionProbe, false);
  for (const value of ['0', '', 'true', 'yes', '01']) assert.equal(loadConfig({ ...base, DACS_WALLET_EXTENSION_PROBE: value }).walletExtensionProbe, false);
  assert.equal(loadConfig({ ...base, DACS_WALLET_EXTENSION_PROBE: '1' }).walletExtensionProbe, true);
  const view = switchView();
  assert.deepEqual(view.DACS_WALLET_EXTENSION_PROBE, { kind: 'flag', default: '0', note: 'Owner-run portal discovery and sign-only probes; never enables extension purchases', operator: true });
  assert.deepEqual(Object.keys(view).sort(), SWITCHES.map((s) => s.env).sort());
});

test('switch off hides every probe page/asset and retired publication route while retained portal bytes stay pinned', async () => {
  const h = await startHarness();
  try {
    for (const path of ['/portal/wallet-extension-probe', '/portal/wallet-extension-probe/assets/index.html', '/portal/wallet-extension-probe/assets/main.mjs', '/portal/wallet-extension-probe/assets/adapter.mjs', '/portal/wallet-extension-probe/assets/checks.mjs', '/portal/wallet-extension-probe/assets/vectors.mjs', '/portal/assets/wallet-extension-probe/index.html', '/portal/assets/%2e%2e/wallet-extension-probe/index.html']) {
      assert.equal((await fetch(`${h.origin}${path}`)).status, 404, path);
    }
    assert.equal((await fetch(`${h.origin}/portal/publish/probe`)).status, 404, 'retired publication page');
    for (const path of ['/portal/link', '/portal/authorize/probe', '/portal/purchase/probe', '/portal/identity/probe']) {
      const response = await fetch(`${h.origin}${path}`); assert.equal(response.status, 200); assert.equal(hash(await response.text()), legacy['index.html']);
    }
    for (const [file, digest] of Object.entries(legacy)) {
      assert.equal(hash(readFileSync(new URL(`../public/portal/${file}`, import.meta.url))), digest);
      assert.equal(hash(await (await fetch(`${h.origin}/portal/assets/${file}`)).text()), digest);
    }
    assert.equal(h.config.embeddedWallet.writes, 'off'); assert.equal(h.config.identityWrites, 'held');
  } finally { await h.close(); }
});

test('switch on serves only a separate CSP-protected probe page; normal portal and payment defaults remain identical', async () => {
  const {h,wallet}=await ownerHarness();
  try {
    const {provider}=await linkAccount({harness:h,wallet});
    const headers={authorization:`Bearer ${provider.tokens().access_token}`};
    const response = await fetch(`${h.origin}/portal/wallet-extension-probe`,{headers});
    assert.equal(response.status, 200);
    const html = await response.text();
    assert.match(html, /Sign only/); assert.match(html, /\/portal\/wallet-extension-probe\/assets\/main.mjs/);
    assert.doesNotMatch(html, /src="\/portal\/assets\/portal.js"/);
    assert.match(response.headers.get('content-security-policy'), /script-src 'self'/);
    assert.match(response.headers.get('content-security-policy'), /frame-ancestors 'none'/);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    for (const file of ['main.mjs', 'adapter.mjs', 'checks.mjs', 'vectors.mjs']) {
      const asset = await fetch(`${h.origin}/portal/wallet-extension-probe/assets/${file}`,{headers}); assert.equal(asset.status, 200);
      assert.equal(await asset.text(), readFileSync(new URL(`../public/wallet-extension-probe/${file}`, import.meta.url), 'utf8'));
    }
    assert.equal((await fetch(`${h.origin}/portal/wallet-extension-probe`, { method: 'POST', body: '{}' })).status, 404, 'no report ingestion endpoint');
    assert.equal(hash(await (await fetch(`${h.origin}/portal/link`)).text()), legacy['index.html']);
    assert.equal((await fetch(`${h.origin}/portal/publish/probe`, { headers })).status, 404, 'probe switch cannot restore publication');
    assert.equal(h.config.embeddedWallet.writes, 'off'); assert.equal(h.config.identityWrites, 'held');
  } finally { await h.close(); }
});

const ownerId = 'acct_aaaaaaaaaaaaaaaa';
async function ownerHarness(enabled='1', wallet=createEphemeralWallet()) {
  const h = await startHarness({ env: { DACS_WALLET_EXTENSION_PROBE: enabled, DACS_WALLET_EXTENSION_PROBE_OWNER_ACCOUNT: ownerId } });
  h.app.db.prepare('INSERT INTO accounts (id,auth_issuer,auth_subject,created_at) VALUES (?,?,?,?)').run(ownerId,h.config.builtinIssuer,ownerId,new Date().toISOString());
  h.app.services.accounts.linkWallet({ accountId: ownerId, address: wallet.address, challengeId: 'fixture' });
  return { h, wallet };
}
const probePaths = ['/portal/wallet-extension-probe', ...['index.html','main.mjs','adapter.mjs','checks.mjs','vectors.mjs'].map((file)=>`/portal/wallet-extension-probe/assets/${file}`)];
for (const [name, headers] of [['anonymous', {}], ['invalid bearer', { authorization: 'Bearer invalid' }], ['invalid session', { cookie: '_session=invalid; _session.sig=invalid' }]]) {
  test(`owner gate hides page and every asset from ${name}`, async () => {
    const { h } = await ownerHarness();
    try { for (const path of probePaths) { const r = await fetch(`${h.origin}${path}`, { headers }); assert.equal(r.status,404,path); assert.deepEqual(await r.json(),{error:'not_found'}); } }
    finally { await h.close(); }
  });
}
test('owner gate rejects a valid non-owner bearer and OAuth browser session', async () => {
  const { h } = await ownerHarness();
  try {
    const jar = new CookieJar(), provider = new TestOAuthProvider();
    await auth(provider,{serverUrl:h.mcpUrl});
    const callback = await completeAuthorizationInBrowser({ authorizationUrl:provider.authorizationUrl,wallet:createEphemeralWallet(),origin:h.origin,jar });
    await auth(provider,{serverUrl:h.mcpUrl,authorizationCode:callback.searchParams.get('code'),iss:callback.searchParams.get('iss')});
    for(const path of probePaths) for(const headers of [{authorization:`Bearer ${provider.tokens().access_token}`},{cookie:jar.header(`${h.origin}${path}`)}]) assert.equal((await fetch(`${h.origin}${path}`,{headers})).status,404);
  } finally { await h.close(); }
});
test('owner gate accepts the configured wallet owner bearer and existing OAuth browser session', async () => {
  const { h, wallet } = await ownerHarness();
  try {
    const jar = new CookieJar(), provider = new TestOAuthProvider();
    await auth(provider,{serverUrl:h.mcpUrl});
    const callback = await completeAuthorizationInBrowser({authorizationUrl:provider.authorizationUrl,wallet,origin:h.origin,jar});
    await auth(provider,{serverUrl:h.mcpUrl,authorizationCode:callback.searchParams.get('code'),iss:callback.searchParams.get('iss')});
    for(const path of probePaths) for(const headers of [{authorization:`Bearer ${provider.tokens().access_token}`},{cookie:jar.header(`${h.origin}${path}`)}]) assert.equal((await fetch(`${h.origin}${path}`,{headers})).status,200);
    assert.equal((await fetch(`${h.origin}/portal/wallet-extension-probe`,{headers:{authorization:'Bearer invalid',cookie:jar.header(h.origin)}})).status,404,'invalid bearer cannot fall back to session');
  } finally { await h.close(); }
});

test('switch off hides probes even from the authenticated configured owner', async () => {
  const {h,wallet}=await ownerHarness('0');
  try {const {provider}=await linkAccount({harness:h,wallet});for(const path of probePaths) assert.equal((await fetch(`${h.origin}${path}`,{headers:{authorization:`Bearer ${provider.tokens().access_token}`}})).status,404);}
  finally {await h.close();}
});
test('enabled probes with no configured owner remain hidden from valid accounts', async () => {
  const h=await startHarness({env:{DACS_WALLET_EXTENSION_PROBE:'1'}});
  try {const {provider}=await linkAccount({harness:h,wallet:createEphemeralWallet()});for(const path of probePaths) assert.equal((await fetch(`${h.origin}${path}`,{headers:{authorization:`Bearer ${provider.tokens().access_token}`}})).status,404);}
  finally {await h.close();}
});
test('probe nonce endpoint is read-only, owner-wallet bound and refuses unavailable or malformed nonces', async () => {
  const {h,wallet}=await ownerHarness();
  try {
    const {provider}=await linkAccount({harness:h,wallet}),headers={authorization:`Bearer ${provider.tokens().access_token}`};
    const url=`${h.origin}/portal/wallet-extension-probe/nonce/${wallet.address}`;
    assert.equal((await fetch(url)).status,404);assert.equal((await fetch(url,{headers:{authorization:'Bearer invalid'}})).status,404);
    h.chain.setNonce(wallet.address,7);h.chain.setBalance(wallet.address,'2500000000');
    const read=await fetch(url,{headers});
    assert.equal(read.status,200,'the owner reads the nonce');
    assert.deepEqual(await read.json(),{address:wallet.address,currentNonce:7,nextNonce:8,balanceOs:'2500000000'});
    for(const balance of ['-1','1.5',null]) {h.chain.setBalance(wallet.address,balance);assert.equal((await fetch(url,{headers})).status,500,`balance ${balance}`);}
    h.chain.setBalance(wallet.address,'2500000000');
    assert.equal((await fetch(`${h.origin}/portal/wallet-extension-probe/nonce/${createEphemeralWallet().address}`,{headers})).status,404);
    for(const nonce of [-1,1.5,Number.MAX_SAFE_INTEGER]) {h.chain.setNonce(wallet.address,nonce);assert.equal((await fetch(url,{headers})).status,500);}
    h.chain.setNonce(wallet.address,7);
    assert.equal((await fetch(url,{method:'POST',headers})).status,404);
    assert.equal(h.chain.nonceOf(wallet.address),7,'reads never consume nonce');
  } finally {await h.close();}
});

test('the probe\'s owner-only GET /network runs the same six signature-form cases against the composed modules with no resolve hook', async () => {
  const { verifyDemosTransactionSignature } = await import('../src/wallet/demos-transaction-signature.mjs');
  const { h, wallet } = await ownerHarness();
  try {
    const { provider } = await linkAccount({ harness: h, wallet }), headers = { authorization: `Bearer ${provider.tokens().access_token}` };
    const url = `${h.origin}/portal/wallet-extension-probe/network`, txHash = hash('probe transaction'), activatedChains = new Set();
    const read = async (answer) => { h.chain.faults.networkInfo = answer; const res = await fetch(url, { headers }); return [res.status, await res.json()]; };
    const verdicts = (networkInfo) => ['bare', 'domain'].map((form) => verifyDemosTransactionSignature({ networkInfo, hash: txHash, publicKey: wallet.address, activatedChains,
      signature: wallet.signHex(form === 'domain' ? `demos-tx:v1:${networkInfo.chainId}:${txHash}` : txHash) }));
    const osDenomination = { activated: false };
    const active = { chainId: 7, forks: { osDenomination, signatureDomain: { activated: true } } };
    for (const [label, answer, expected] of [
      ['inactive', { chainId: 7, forks: { osDenomination, signatureDomain: { activated: false } } }, ['valid', 'invalid']],
      ['missing member', { chainId: 8, forks: { osDenomination } }, ['valid', 'invalid']],
      ['non-boolean', { chainId: 9, forks: { osDenomination, signatureDomain: { activated: 'true' } } }, ['unavailable', 'unavailable']],
      ['active', active, ['invalid', 'valid']],
      ['downgrade after active', { chainId: 7, forks: { osDenomination } }, ['unavailable', 'unavailable']],
    ]) {
      const [status, body] = await read(answer);
      assert.equal(status, 200, label);
      assert.deepEqual(body, answer, label);
      assert.deepEqual(verdicts(body), expected, label);
    }
    assert.deepEqual(await read(undefined), [500, { error: 'network_unavailable' }], 'unreadable');
    assert.equal((await fetch(url)).status, 404, 'owner only');
  } finally { await h.close(); }
});

// A page's module and fetch subrequests never carry a bearer header,
// so only the built-in issuer's session cookie can load the probe in a browser.
const externalRefusal = JSON.stringify({ error: 'not_found' });
test('the probe is built-in sign-in only: a browser session loads it, an external issuer refuses every probe route', async () => {
  const wallet = createEphemeralWallet(), nonce = `/portal/wallet-extension-probe/nonce/${wallet.address}`;
  const { h } = await ownerHarness('1', wallet);
  try {
    const jar = new CookieJar(), provider = new TestOAuthProvider();
    await auth(provider,{serverUrl:h.mcpUrl});
    await completeAuthorizationInBrowser({authorizationUrl:provider.authorizationUrl,wallet,origin:h.origin,jar});
    h.chain.setNonce(wallet.address,7);h.chain.setBalance(wallet.address,'1');
    for (const path of [...probePaths, nonce]) assert.equal((await fetch(`${h.origin}${path}`,{headers:{cookie:jar.header(`${h.origin}${path}`)}})).status,200,`built-in session ${path === nonce ? 'nonce read' : path}`);
  } finally { await h.close(); }
  const issuer = await startTestIssuer();
  const x = await startHarness({ env: { DACS_AUTH_MODE: 'external', DACS_OAUTH_ISSUER: issuer.issuer, DACS_OAUTH_COOKIE_KEYS: '', DACS_WALLET_EXTENSION_PROBE: '1', DACS_WALLET_EXTENSION_PROBE_OWNER_ACCOUNT: ownerId } });
  try {
    assert.equal(x.logs.filter((line) => line.includes('wallet_extension_probe_requires_builtin_sign_in')).length, 1, 'startup warning reaches the app logger');
    x.app.db.prepare('INSERT INTO accounts (id,auth_issuer,auth_subject,created_at) VALUES (?,?,?,?)').run(ownerId,issuer.issuer,'probe-owner',new Date().toISOString());
    x.app.services.accounts.linkWallet({ accountId: ownerId, address: wallet.address, challengeId: 'fixture' });
    x.chain.setNonce(wallet.address,7);x.chain.setBalance(wallet.address,'1');
    issuer.state.subject = 'probe-owner';
    const scope = 'dacs.account.read', provider = new TestOAuthProvider({ scope });
    assert.equal(await auth(provider,{serverUrl:x.mcpUrl,scope}),'REDIRECT');
    const callback = new URL((await fetch(provider.authorizationUrl,{redirect:'manual'})).headers.get('location'));
    assert.equal(await auth(provider,{serverUrl:x.mcpUrl,authorizationCode:callback.searchParams.get('code'),iss:callback.searchParams.get('iss'),scope}),'AUTHORIZED');
    // Even the verified owner's bearer is refused, so no probe byte is served.
    for (const path of [...probePaths, nonce]) for (const headers of [{ authorization: `Bearer ${provider.tokens().access_token}` }, {}]) {
      const r = await fetch(`${x.origin}${path}`, { headers });
      assert.equal(r.status, 404, path); assert.equal(await r.text(), externalRefusal, path);
    }
    for (const path of ['/health', '/portal/link']) assert.doesNotMatch(await (await fetch(`${x.origin}${path}`)).text(), /extension-probe/, path);
  } finally { await x.close(); await issuer.close(); }
});
