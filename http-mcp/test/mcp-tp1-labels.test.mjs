import test from 'node:test';
import { signingProtocol } from './helpers/saved-agreement.mjs';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { NotConfiguredError, SellerRefusedError, SellerUnavailableError, SellerTlsUnusableError } from '@kynesyslabs/dacs-client';
import { AccountError } from '../src/accounts.mjs';
import { OperationError } from '../src/operations.mjs';
import { OutboundError } from '../src/util/http.mjs';
import { createPurchasesOff } from '../src/sdk/activation-seams.mjs';
import { createMcpServerFactory, INSTRUCTIONS } from '../src/mcp/server.mjs';
import { showcaseChoices } from '../src/mcp/showcase-start.mjs';
import { sellerData, SELLER_DATA_INSTRUCTIONS, SELLER_DATA_MAX } from '../src/mcp/seller-content.mjs';
import { cases, config, ctx, hostileText, injection, logger, setup } from './fixtures/mcp-seller-content.mjs';
import { outsideEnvelopes, renderedMessage } from './helpers/model-report.mjs';
import { startHarness } from './helpers/harness.mjs';
import { switchOnHarness } from './helpers/switch-on-world.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const read = path => readFileSync(path, 'utf8');
function registerRows() {
  const name = '@kynesyslabs/dacs';
  let dir = dirname(fileURLToPath(import.meta.resolve(name)));
  while (dir !== dirname(dir)) {
    const manifest = join(dir, 'package.json');
    if (existsSync(manifest) && JSON.parse(read(manifest)).name === name) {
      return JSON.parse(read(join(dir, 'conformance/tp1-register.json'))).rows;
    }
    dir = dirname(dir);
  }
  assert.fail('Installed core package not found');
}

function toolsFor(t, services, options = {}, log = logger) {
  const server = createMcpServerFactory({ config: { ...config, ...options }, services, logger: log })();
  t.after(() => server.close());
  return server;
}

const call = (server, name) => server._registeredTools[name].handler(cases[name], ctx);
const vetLine = () => 'G3: ' + registerRows().find(row => row.id === 'G3').label;
const offText = 'Purchases are not enabled on this server.';
const paymentText = 'The user approves each payment on the purchase page and signs it in their own wallet. The seller commitment and the transfer are read from one Demos RPC node; neither is proven final.';
const approveText = 'The purchase waits for the user to approve the payment on the purchase page.', readText = 'The seller commitment is not read back yet. Check again; do not pay outside the purchase page.';

function assertLabels(text, surface) {
  for (const { id, label, status } of registerRows()) {
    if (status === 'open') {
      assert.ok(label.trim());
      assert.ok(text.includes(`${id}: ${label}`), `${surface} missing ${id}`);
    } else assert.ok(!text.includes(id + ':'), `${surface} includes closed ${id}`);
  }
  assert.match(text, /TP-1 testnet only/i);
  assert.doesNotMatch(text, /offline|fixture|dacs-pay-dem|network_identity_unpinned/i);
}

test('Both purchase modes publish TP-1 testnet instructions and status guidance with every open register label', async (t) => {
  const off = await startHarness();
  t.after(() => off.close());
  const { h: on } = await switchOnHarness(t);
  for (const app of [off, on]) {
    const client = new Client({ name: 'purchase-guidance', version: '1' });
    await client.connect(new StreamableHTTPClientTransport(new URL(app.mcpUrl)));
    t.after(() => client.close());
    const { tools } = await client.listTools();
    const tool = name => tools.find(entry => entry.name === name);
    assert.equal(client.getInstructions(), INSTRUCTIONS);
    assert.ok(INSTRUCTIONS.endsWith(' ' + SELLER_DATA_INSTRUCTIONS));
    assertLabels(client.getInstructions(), 'instructions');
    assertLabels(tool('get_purchase_status').description, 'status description');
    for (const { description } of tools) {
      if (/\bVet\b/i.test(description)) assert.ok(description.includes(vetLine()));
    }
    const prepare = tool('prepare_purchase');
    if (app === off) assert.equal(prepare.description, offText);
    else assert.match(prepare.description, /TP-1 testnet only/i);
    assert.doesNotMatch(prepare.description + JSON.stringify(prepare.inputSchema), /offline|fixture|dacs-pay-dem/i);
    assert.deepEqual(prepare.inputSchema.properties.protocol.enum, ['dacs-sr2-wallet-agreement']);
    assert.ok(prepare.inputSchema.required.includes('protocol'));
  }
  const { services, result } = setup();
  const prepared = [];
  services.purchases.prepare = input => { prepared.push(input); return result; };
  const server = toolsFor(t, services, { sdkPurchases: 'on', showcaseWalkthrough: 'on' });
  const prepare = server._registeredTools.prepare_purchase;
  for (const auth of [{}, { http: { authInfo: { scopes: [] } } }]) {
    const denied = await prepare.handler({}, auth);
    assert.ok(denied._meta['mcp/www_authenticate']);
  }
  assert.equal(prepared.length, 0);
  await prepare.handler({ protocol: 'dacs-sr2-wallet-agreement' }, ctx);
  assert.deepEqual(prepared.map(({ protocol }) => protocol), ['dacs-sr2-wallet-agreement']);
  const { REGISTER_LABELS } = await import('../src/mcp/tp1-text.mjs');
  const open = registerRows().filter(row => row.status === 'open');
  assert.deepEqual(REGISTER_LABELS, Object.fromEntries(open.map(row => [row.id, row.label])));
  const src = join(root, 'src');
  for (const file of readdirSync(src, { recursive: true }).filter(path => path.endsWith('.mjs'))) {
    const code = read(join(src, file));
    if (code.includes('createMcpServerFactory')) assert.doesNotMatch(code, /devnetLivePurchase/, file);
  }
});

test('Vet guidance in instructions, status and the ledger uses the register label verbatim', (t) => {
  const server = toolsFor(t, setup().services, { showcaseLedger: true });
  const status = server._registeredTools.get_purchase_status.description;
  for (const text of [INSTRUCTIONS, status, server.server._instructions.slice(INSTRUCTIONS.length)]) {
    assert.match(text, /\bVet\b/);
    assert.ok(text.includes(vetLine()));
  }
});

test('Discovery text and seller Vet labels reach the model only inside untrusted data envelopes', async (t) => {
  const { services } = setup({ listing: true });
  services.ops.history = () => [];
  services.purchases.portalEvidence = () => ({ protocol: { limits: { vet: hostileText } } });
  const server = toolsFor(t, services, { showcaseLedger: true });
  const discovery = await call(server, 'search_agents');
  assert.deepEqual(discovery.structuredContent.results[0].title, sellerData(hostileText));
  const status = await call(server, 'get_purchase_status');
  assert.deepEqual(status.structuredContent.showcaseProgress.stages[1].reason, sellerData(hostileText));
  for (const result of [discovery, status]) assert.ok(!outsideEnvelopes(result).includes(injection));
});

function refusals(t, log) {
  const { services } = setup();
  const server = toolsFor(t, services, { sdkPurchases: 'on' }, log);
  return async (error, name = 'get_purchase_status') => {
    services.purchases[name === 'prepare_purchase' ? 'prepare' : 'status'] = () => { throw error; };
    const result = await call(server, name);
    assert.equal(result.isError, true);
    return { result, body: JSON.parse(result.content[0].text) };
  };
}

test('Client errors retain their codes, seller refusals label seller text and unknown failures expose no details', async (t) => {
  const logged = [];
  const refuse = refusals(t, { ...logger, error: (...args) => logged.push(args) });
  for (const [error, code, cause] of [
    [new OperationError('conflict', hostileText), 'conflict'],
    [new OutboundError('invalid', hostileText), 'upstream_invalid'],
    [new NotConfiguredError('directory'), 'not_configured'],
    [new SellerRefusedError('terms_refused', hostileText, 409), 'seller_refused', 'terms_refused'],
    [new SellerRefusedError(hostileText, hostileText, 409), 'seller_refused'],
    [new SellerUnavailableError(hostileText, 'network'), 'seller_unavailable', 'network'],
    [new Error(hostileText), 'internal_error'],
  ]) {
    const { body, result } = await refuse(error);
    assert.equal(body.error, code);
    if (cause) assert.equal(body.cause, cause);
    else assert.ok(!Object.hasOwn(body, 'cause'));
    if (code === 'seller_refused') assert.deepEqual(body.details, { sellerMessage: sellerData(hostileText) });
    if (code === 'internal_error') assert.ok(!JSON.stringify(result).includes(injection));
    assert.ok(!outsideEnvelopes(result).includes(injection));
  }
  assert.deepEqual(logged, [['tool_error', { tool: 'get_purchase_status', message: hostileText }]]);
});

test('The held wallet profile names the external security review as on hold', async (t) => {
  const h = await startHarness({ configure: loaded => ({ ...loaded, embeddedWalletTestnet: { profile: 'held', network: 'testnet' } }) });
  t.after(() => h.close());
  const response = await fetch(h.origin + '/portal/api/embedded-wallet/profile', { method: 'POST', headers: { origin: h.origin } });
  assert.match((await response.json()).testnet.reason, /external security review is on hold/i);
});

test("Another account's purchase, a plan in progress, a state conflict and a timeout keep distinct codes", async (t) => {
  const refuse = refusals(t);
  for (const code of ['not_found', 'plan_in_progress', 'invalid_state']) {
    assert.equal((await refuse(new OperationError(code, 'purchase refused'))).body.error, code);
  }
  assert.equal((await refuse(new OutboundError('unavailable', 'timeout'))).body.error, 'upstream_unavailable');
});

test('With purchases off or the switch missing, prepare_purchase names no identity and says purchases are not enabled', async (t) => {
  for (const sdkPurchases of ['off', undefined]) {
    const { services } = setup();
    services.purchases = createPurchasesOff();
    const server = toolsFor(t, services, { sdkPurchases });
    assert.equal(server._registeredTools.prepare_purchase.description, offText);
    const result = await call(server, 'prepare_purchase');
    assert.deepEqual(JSON.parse(result.content[0].text), { error: 'sdk_purchases_off', message: offText });
  }
});

test('Profile refusals keep the outer code and only an allowed cause code without the cause message', async (t) => {
  const refuse = refusals(t);
  for (const code of ['runtime_unsupported', 'tp1_authority_timeout', 'unknown', hostileText, 'tp1_', undefined]) {
    const cause = Object.assign(new Error(hostileText), { code });
    const error = new OperationError('profile_not_admitted', 'Purchase actions are held', undefined, { cause });
    const { body, result } = await refuse(error);
    assert.equal(body.error, 'profile_not_admitted');
    if (['runtime_unsupported', 'tp1_authority_timeout'].includes(code)) assert.equal(body.cause, code);
    else assert.ok(!Object.hasOwn(body, 'cause'));
    assert.ok(!JSON.stringify(result).includes(injection));
    assert.ok(!Object.hasOwn((await refuse(new OperationError('not_found', 'absent', undefined, { cause }))).body, 'cause'));
  }
});

test('At seller commitment, awaiting approval and Agreement anchoring, verify_deal says what the purchase waits for without an approval link', async (t) => {
  const { services, operation, result } = setup();
  services.ops.history = () => [];
  const server = toolsFor(t, services);
  const signed = signingProtocol({ signature: 'saved' });
  operation.terms.protocol = { profile: 'dacs-sr2-wallet-agreement', jobId: signed.planned.draft.jobId };
  result.approvalUrl = 'https://portal.invalid/approve';
  for (const [status, stage] of [['agreement_pending', 'seller-committed'], ['awaiting_approval', undefined], ['agreement_pending', 'agreement-anchored']]) {
    operation.status = status;
    operation.state.protocol = stage ? { ...signed, stage } : {};
    const answer = await call(server, 'verify_deal');
    const next = status === 'awaiting_approval' ? approveText : readText;
    assert.equal(answer.structuredContent.next, next);
    assert.equal(answer.structuredContent.approvalUrl, null);
    assert.ok(answer.content[0].text.includes(next));
    assert.doesNotMatch(JSON.stringify(answer), /portal\.invalid|approve the exact/i);
  }
  operation.status = 'settled_verified';
  operation.state.protocol = { stage: 'payment-observed' };
  const observed = await call(server, 'verify_deal');
  assert.ok(![approveText, readText].includes(observed.structuredContent.next));
});

test('Tool refusals return readable strings with bounded seller text, recovery guidance and funding details', async (t) => {
  const refuse = refusals(t);
  const unresolved = 'the seller reports this operation is unresolved and needs the seller operator; it is not retried automatically';
  const unavailable = 'seller agent response is unavailable or unauthenticated; the operation outcome may be unknown';
  const long = 'a'.repeat(SELLER_DATA_MAX) + hostileText;
  const funding = new OperationError('buyer_balance_unavailable', 'Balance unknown. Check your wallet before trying again.');
  funding.buyerFunding = { currency: 'DEM', priceDem: '1.50', balance: 'unknown', help: { url: 'https://help.invalid/testnet', buyerAddress: 'fixture-buyer' }, message: 'Check the testnet funding page.' };
  const altered = Object.assign(new SellerUnavailableError(hostileText), { causeCode: hostileText });
  const invalid = message => Object.assign(new OperationError('invalid_state', 'refused'), { message });
  for (const [error, code, expected, cause] of [
    [new OperationError('not_found', 'No purchase'), 'not_found', renderedMessage('No purchase')],
    [new OperationError('profile_not_admitted', 'Held', undefined, { cause: { code: 'runtime_unsupported' } }), 'profile_not_admitted', renderedMessage('Held'), 'runtime_unsupported'],
    [new OperationError('sdk_purchases_off', hostileText), 'sdk_purchases_off', offText],
    [new OperationError('not_configured', hostileText, { reason: 'sdk_purchases_off' }), 'not_configured', renderedMessage(hostileText)],
    [new AccountError('account_closed', 'Reconnect'), 'account_closed', renderedMessage('Reconnect')],
    [new NotConfiguredError('node'), 'not_configured', renderedMessage('node is not configured on this server')],
    [new OutboundError('invalid', 'bad reply'), 'upstream_invalid', renderedMessage('upstream invalid: bad reply')],
    [new OutboundError('unavailable', 'timeout'), 'upstream_unavailable', renderedMessage('upstream unavailable: timeout')],
    [new SellerRefusedError('refused', hostileText, 409), 'seller_refused', 'the seller refused this request', 'refused'],
    [new SellerUnavailableError(unresolved, 'status-5xx'), 'seller_unavailable', renderedMessage(unresolved), 'status-5xx'],
    [new SellerUnavailableError(unavailable, 'response-auth'), 'seller_unavailable', renderedMessage(unavailable), 'response-auth'],
    [new SellerTlsUnusableError('Check TLS'), 'seller_unavailable', renderedMessage('Check TLS'), 'tls'],
    [new SellerUnavailableError(long), 'seller_unavailable', renderedMessage(long), 'other'],
    [altered, 'seller_unavailable', renderedMessage(hostileText)],
    [new Error(hostileText), 'internal_error', 'The server failed to complete this request.'],
    ...[{}, 1, '', undefined].map(value => [invalid(value), 'invalid_state', 'The request was refused (invalid_state).']),
    [Object.assign(new SellerUnavailableError('missing'), { message: null }), 'seller_unavailable', 'The request was refused (seller_unavailable).', 'other'],
    [Object.assign(new OutboundError('invalid', 'missing'), { message: {} }), 'upstream_invalid', 'The request was refused (upstream_invalid).'],
    [new OperationError('invalid code', ''), 'invalid code', 'The request was refused (unknown).'],
    [funding, funding.code, renderedMessage(funding.message)],
  ]) {
    const { result, body } = await refuse(error, 'prepare_purchase');
    assert.equal(typeof body.message, 'string', code);
    assert.ok(body.message.length > 0);
    assert.equal(body.error, code);
    assert.equal(body.message, expected);
    assert.equal(body.cause, cause);
    assert.ok(!outsideEnvelopes(result).includes(injection));
    if (error === altered) assert.ok(!Object.hasOwn(body, 'cause'));
    if (error.message === long) {
      assert.match(body.message, /\n\[Seller data truncated\]$/);
      assert.ok(!JSON.stringify(result).includes(injection));
    }
    if (result.structuredContent) assert.equal(result.structuredContent.message, body.message);
    if (error === funding) assert.deepEqual(result.structuredContent.buyerFunding, funding.buyerFunding);
  }
});

test('MCP source, showcase pages and quickstarts retire the old wording and the live showcase and instructions say who approves a payment', () => {
  for (const dir of ['src/mcp', 'public/showcase']) {
    for (const file of readdirSync(join(root, dir), { recursive: true }).filter(path => /\.(?:m?js|html|md|css)$/.test(path))) {
      checkWording(join(dir, file));
    }
  }
  for (const doc of ['SHOWCASE-QUICKSTART', 'TESTER-QUICKSTART']) checkWording(`docs/${doc}.md`);
  function checkWording(path) {
    assert.doesNotMatch(read(join(root, path)).replace(/\s+/g, ' '), /no payment or report|no DEM payment is made and no report is delivered|sent no native payment and produced no report/i, path);
  }
  const live = showcaseChoices({ ...config, livePurchase: true }).find(choice => choice.realTransactions);
  assert.ok(live.note.includes(paymentText));
  assert.ok(INSTRUCTIONS.includes(paymentText));
});

test('timeout advice keeps the order number and limits recovery to actions still available', () => {
  assert.match(INSTRUCTIONS, /After a timeout or lost response, keep the order number and any transaction hash\. If the original purchase page still opens, use “Re-check DACS steps” when offered\. Sign in if needed and check get_purchase_status if available\. Otherwise treat the outcome as unknown\./);
  assert.doesNotMatch(INSTRUCTIONS, /After a timeout or lost response, open the same purchase page again and use “Re-check DACS steps” when the node answers\./);
  assert.doesNotMatch(INSTRUCTIONS, /After a timeout or lost response, check get_purchase_status or verify_deal\./);
});
