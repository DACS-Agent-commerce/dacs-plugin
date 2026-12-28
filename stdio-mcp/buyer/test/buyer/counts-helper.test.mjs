// Checks the shared test counts, the three hooks that write them and the page driver. Each child runs the installed client behind the hooks.
import assert from 'node:assert/strict';
import {execFile, execFileSync, spawn} from 'node:child_process';
import {createHash, createPrivateKey, createPublicKey} from 'node:crypto';
import {once} from 'node:events';
import {copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {createServer} from 'node:http';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';
import {setTimeout as wait} from 'node:timers/promises';
import {fileURLToPath} from 'node:url';
import {inspect, promisify} from 'node:util';
import {TP1_APPROVED_IDENTITY_RECORD, TP1_REFUSED_FIXTURE_CHAIN_IDENTITIES} from '@kynesyslabs/dacs/wire';
import {stepFeeCeilings} from '../../src/fee-ceilings.mjs';
import {trustedNode} from '../helpers/enrollment-proof-fixture.mjs';
import {createPageDriver} from '../helpers/page-driver.mjs';
import {withSignedCreate} from '../helpers/saved-create.mjs';
import {countNodeRequest, readBuyerTestCounts, readBuyerTestEvents} from '../helpers/test-counts.mjs';
import {DIRECTORY_ORIGIN as DIRECTORY, NODE_URL as NODE, preloadOptions, scenarioOf} from './entry-fixture-loader.mjs';
import {bundle, CLAIM, LOCATOR, MARKER, NOW, OTHER_CLAIM, OTHER_PRIV, PUB, record, revocationFixture, row, setup, signedListing} from './fixtures/listing.mjs';

const nodeHook = new URL('../helpers/entry-node-hook.mjs', import.meta.url).href;
const signHook = new URL('../helpers/keystore-sign-hook.mjs', import.meta.url).href;
const observeHook = new URL('../helpers/entry-observe-hook.mjs', import.meta.url).href;
const removal = new URL('../helpers/hook-removal.mjs', import.meta.url).href;
const preloads = {node: ['--import', nodeHook], sign: ['--import', signHook], observe: ['--import', observeHook]};
/** Takes one registration of a hook off again, before the child loads the client. */
const without = registration => ['--import', `${removal}?${registration}`];
const childFile = fileURLToPath(new URL('../helpers/counts-child.mjs', import.meta.url)), buyer = fileURLToPath(new URL('../../', import.meta.url));
const PAYEE = `0x${PUB}`, OTHER_PAYEE = `0x${'9'.repeat(64)}`;
const ZERO = {artifactSignatures: 0, rpcAuthenticatedRequests: 0, dispatches: {confirm: 0, broadcast: 0}, unexpectedRequests: []};
const run = promisify(execFile), digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');

function privateRoot(t) {
  const root = mkdtempSync(join(tmpdir(), 'counts-'));
  t.after(() => rmSync(root, {recursive: true, force: true}));
  return root;
}

/** The supported scenario of the loader, except that 8 of the 18 DEM for fees are spent. */
function supportedScenario(now) {
  const scenario = scenarioOf('supported', now);
  return {...scenario, payment: {...scenario.payment, feeCeilingOs: String(18_000_000_000n - 8_000_000_000n)}};
}

/** Runs the steps in one child behind the node hook and the signature hook, or the hooks given, and returns what each step gave, with the counts after it, and the request list. */
async function runSteps(t, steps, {scenario = supportedScenario(), env = {}, hooks = [...preloads.node, ...preloads.sign]} = {}) {
  const root = privateRoot(t), countsPath = join(root, 'counts.json'), scenarioPath = join(root, 'scenario.json');
  writeFileSync(scenarioPath, JSON.stringify(scenario));
  const {stdout} = await run(process.execPath, [...hooks, '--disable-warning=ExperimentalWarning', childFile, JSON.stringify(steps)], {
    cwd: buyer, timeout: 30_000, maxBuffer: 8 * 1024 * 1024,
    env: {PATH: process.env.PATH, NODE_ENV: 'test', DACS_BUYER_TEST_COUNTS: countsPath, DACS_BUYER_TEST_DIRECTORY: scenarioPath,
      DACS_CHAIN_RPC_URL: NODE, DACS_DIRECTORY_ORIGIN: DIRECTORY, DACS_TRUSTED_NODE_PUBLIC_KEY: trustedNode.publicKey, ...env},
  });
  const [first, ...seen] = JSON.parse(stdout);
  assert.deepEqual(first, ZERO, 'the counts are complete before the first step');
  assert.equal(seen.length, steps.length);
  return {seen, counts: readBuyerTestCounts(countsPath), log: readBuyerTestEvents(countsPath)};
}

/** The signed content of the fixture payment. Its fees are 9 DEM, with the gas exactly the 10 DEM that are left. */
const payment = ({to = PAYEE, amount = '1000000000', args = [PAYEE, '1000000000'], fees = {}, type = 'native', data = ['native', {nativeOperation: 'send', args}]} = {}) => ({
  type, to, amount, nonce: 1, data, transaction_fee: {network_fee: '8000000000', rpc_fee: '1000000000', additional_fee: '0', rpc_address: null, ...fees}});
const read = (message, data = {}) => ['send', {method: 'nodeCall', params: [{message, data}]}];
const names = ({events}) => events.map(({name}) => name);

test('the count readers return every field and refuse a missing, broken or wrong-shaped file', t => {
  const path = join(privateRoot(t), 'counts.json'), counts = {...ZERO, dispatches: {confirm: 1, broadcast: 2}, unexpectedRequests: ['GET https://other.invalid/']};
  const request = {seq: 1, kind: 'request', channel: 'node', name: 'nodeCall/getNetworkInfo', authenticated: false};
  const events = [request, {seq: 2, kind: 'network', target: '127.0.0.1:1'}, {seq: 3, kind: 'staging', tool: 'dacs_buy'}];
  const log = {armed: {network: false, staging: true, seller: false}, events}, put = (file, value) => writeFileSync(file, typeof value === 'string' ? value : JSON.stringify(value));
  for (const reader of [readBuyerTestCounts, readBuyerTestEvents]) assert.throws(() => reader(path), {code: 'ENOENT'});
  put(path, counts); put(`${path}.events`, log);
  assert.deepEqual(readBuyerTestCounts(path), counts);
  assert.deepEqual(readBuyerTestEvents(path), log);

  const {unexpectedRequests, ...short} = counts;
  for (const wrong of ['', '{', [], null, short, {...counts, more: 0}, {...counts, artifactSignatures: -1}, {...counts, rpcAuthenticatedRequests: '1'},
    {...counts, dispatches: {confirm: 0}}, {...counts, dispatches: {confirm: 0, broadcast: 1.5}}, {...counts, unexpectedRequests: [1]}]) {
    put(path, wrong);
    assert.throws(() => readBuyerTestCounts(path), JSON.stringify(wrong));
  }
  assert.equal(unexpectedRequests.length, 1);
  for (const wrong of ['', '[]', {events}, {...log, armed: {network: true}}, {...log, events: [{...request, seq: 2}]}, {...log, events: [request, {...request, seq: 3}]},
    {...log, events: [{...request, body: 'x'}]}, {...log, events: [{...request, channel: 'other'}]}, {...log, events: [{seq: 1, kind: 'other'}]}]) {
    put(`${path}.events`, wrong);
    assert.throws(() => readBuyerTestEvents(path), JSON.stringify(wrong));
  }
  const many = length => ({...log, events: Array.from({length}, (_, index) => ({...request, seq: index + 1}))});
  put(`${path}.events`, many(10_000));
  assert.equal(readBuyerTestEvents(path).events.length, 10_000);
  put(`${path}.events`, many(10_001));
  assert.throws(() => readBuyerTestEvents(path), /malformed test events/);
});

test('the node and the Directory are answered locally, and confirm, broadcast and signed requests are counted apart', async t => {
  const scenario = supportedScenario(), {seen, counts, log} = await runSteps(t, [['pay', {stage: 'confirmTx', content: payment()}],
    ['pay', {stage: 'broadcastTx', content: payment()}], ['directory'], read('getStorageProgram', {storageAddress: LOCATOR}),
    read('getStorageProgram', {storageAddress: MARKER}), read('getNetworkInfo'), ['loopback'],
    ['pay', {stage: 'confirmTx', content: payment(), stamped: false}], ['pay', {stage: 'broadcastTx', content: payment(), stamp: 'again'}],
    ['pay', {stage: 'broadcastTx', content: payment(), stamp: 'again'}]], {scenario});
  assert.deepEqual(seen.map(({value}) => value?.result), [200, 200, undefined, 200, 200, 200, undefined, 401, 200, 401]);
  assert.deepEqual(seen[2].value.map(({listingId, seller}) => [listingId, seller.primaryClaim]), [[scenario.listingPin.listingId, CLAIM]]);
  assert.deepEqual(seen[3].value.response, JSON.parse(JSON.stringify(scenario.programs[LOCATOR])));
  assert.equal(seen[4].value.response, null);
  assert.equal(seen[6].value, 'local');
  assert.deepEqual(seen[1].counts, {...ZERO, rpcAuthenticatedRequests: 2, dispatches: {confirm: 1, broadcast: 1}});
  assert.deepEqual(counts, {...ZERO, rpcAuthenticatedRequests: 4, dispatches: {confirm: 2, broadcast: 3}});
  assert.deepEqual(names(log), ['execute/confirmTx', 'execute/broadcastTx', 'GET /api/dacs/listings', 'nodeCall/getStorageProgram', 'nodeCall/getStorageProgram',
    'nodeCall/getNetworkInfo', 'execute/confirmTx', 'execute/broadcastTx', 'execute/broadcastTx']);
  assert.deepEqual(log.events.map(({authenticated}) => authenticated), [true, true, false, false, false, false, false, true, true]);
  assert.deepEqual(log.armed, {network: false, staging: false, seller: false});
});

test('a payment with another payee, another amount or a fee above the limit is refused and recorded once', async t => {
  const whole = {amount: 1, args: [PAYEE, 1], fees: {network_fee: 8, rpc_fee: 1, additional_fee: 0}};
  const allowed = [{}, whole, {amount: 1_000_000_000}, {to: PUB}, {fees: {network_fee: '7999999999'}}, {fees: {additional_fee: 0}},
    {type: 'storageProgram', to: OTHER_PAYEE}];
  const refused = {
    payee: [{to: OTHER_PAYEE}, {args: [OTHER_PAYEE, '1000000000']}, {to: OTHER_PAYEE, args: [OTHER_PAYEE, '1000000000']}, {to: null}],
    amount: [{amount: '1000000001'}, {args: [PAYEE, '1000000001']}, {amount: '1000000001', args: [PAYEE, '1000000001']}, {amount: '999999999', args: [PAYEE, '999999999']},
      {...whole, amount: 2}, {...whole, args: [PAYEE, 2]}, {...whole, amount: 2, args: [PAYEE, 2]}, {amount: '01000000000', args: [PAYEE, '01000000000']}, {amount: 1}],
    fee: [{fees: {network_fee: '8000000001'}}, {fees: {rpc_fee: '1000000001'}}, {fees: {additional_fee: '1'}}, {...whole, fees: {...whole.fees, additional_fee: 1}},
      {fees: {network_fee: '17000000000'}}, {fees: {network_fee: '01'}}, {fees: {network_fee: 0.5}}, {fees: {network_fee: -1}}, {fees: {rpc_fee: null}}],
    form: [{args: [PAYEE]}, {args: [PAYEE, '1000000000', '1000000000']}, {type: 'other'}, {type: null},
      {data: ['native']}, {data: null}, {data: ['other', {nativeOperation: 'send', args: whole.args}]}, {data: ['native', {nativeOperation: 'other', args: whole.args}]}],
  };
  const pay = stage => change => ['pay', {stage, content: payment(change)}], wrong = Object.entries(refused).flatMap(([part, changes]) => changes.map(change => [part, change]));
  const steps = [...allowed.map(pay('confirmTx')), ...wrong.map(([, change]) => pay('confirmTx')(change)), pay('broadcastTx')({to: OTHER_PAYEE}), pay('broadcastTx')({})];
  const {seen, counts} = await runSteps(t, steps), recorded = [...wrong.map(([part]) => `execute/confirmTx ${part}`), 'execute/broadcastTx payee'];
  for (const [index, {value, refused: reason, counts: {unexpectedRequests}}] of seen.entries()) {
    const isAllowed = index < allowed.length || index === seen.length - 1, entries = index === seen.length - 1 ? recorded.length : Math.max(0, index + 1 - allowed.length);
    assert.equal(value?.result, isAllowed ? 200 : undefined, `step ${index} ${JSON.stringify(steps[index][1].content)}`);
    assert.equal(reason === undefined, isAllowed);
    assert.equal(unexpectedRequests.length, entries, `step ${index} adds one entry or none`);
  }
  assert.deepEqual(counts, {...ZERO, rpcAuthenticatedRequests: steps.length, dispatches: {confirm: steps.length - 2, broadcast: 2}, unexpectedRequests: recorded});
});

test('a broadcast checks both signed amounts against the price of the Listing', async t => {
  const amounts = [{amount: '1000000001'}, {args: [PAYEE, '1000000001']}, {amount: '999999999', args: [PAYEE, '999999999']}];
  const {seen, counts} = await runSteps(t, [...amounts, {}].map(change => ['pay', {stage: 'broadcastTx', content: payment(change)}]));
  assert.deepEqual(seen.map(({value, refused}) => value?.result ?? refused), [...amounts.map(() => 'test request refused'), 200]);
  assert.deepEqual(counts, {...ZERO, rpcAuthenticatedRequests: 4, dispatches: {confirm: 0, broadcast: 4},
    unexpectedRequests: amounts.map(() => 'execute/broadcastTx amount')});
});

test('one ordinary message through the installed signing gate counts once', async t => {
  const {seen, counts, log} = await runSteps(t, [['message', {}], ['message', {lane: 'another-lane'}], ['message', {kind: 'wire'}], ['message', {}]]);
  assert.deepEqual(seen.map(({value}) => value), Array(4).fill({calls: 1, verified: true}));
  assert.deepEqual(seen.map(step => step.counts), [1, 1, 1, 2].map(artifactSignatures => ({...ZERO, artifactSignatures})));
  assert.deepEqual([counts, log.events], [{...ZERO, artifactSignatures: 2}, []]);
});

test("only the pinned node's signed answer admits the seller", async t => {
  const chain = ['nodeCall/getBlockByNumber', 'nodeCall/getBlockByNumber', 'nodeCall/getBlockByNumber'], proof = 'nodeCall/getParticipantEnrollmentProof';
  const good = await runSteps(t, [['enroll', {}]]), [{value: entries, refused}] = good.seen;
  assert.equal(refused, undefined);
  assert.deepEqual(entries.map(({claim, revoked}) => ({claim, revoked})), [{claim: CLAIM, revoked: false}]);
  assert.deepEqual(good.counts, ZERO);
  const requests = names(good.log), at = requests.indexOf(proof);
  assert.deepEqual([requests.lastIndexOf(proof), requests.length], [at, 2 * at + 2], 'one chain observation, the proof, its block and the same observation again');
  assert.ok(at > 0 && requests.every((name, index) => index === at || name === chain[0]));

  const changed = await runSteps(t, [['enroll', {changed: true}]]);
  assert.deepEqual(changed.seen, [{refused: 'enrollment_unverified', counts: ZERO}]);
  assert.deepEqual(names(changed.log), requests, 'the changed answer is refused by its signature, after the same reads');

  const {listingPin} = supportedScenario(1), nonce = 'c'.repeat(64), ask = {version: 1, sellerClaim: CLAIM, participantClaim: CLAIM, listingPin, nonce};
  const wrong = [{...ask, version: 2}, {...ask, sellerClaim: OTHER_CLAIM}, {...ask, participantClaim: OTHER_CLAIM}, {...ask, listingPin: {...listingPin, version: 2}},
    {...ask, listingPin: {...listingPin, more: 1}}, {...ask, nonce: 'C'.repeat(64)}, {...ask, more: 1}];
  const other = await runSteps(t, [...wrong, ask, ask].map(data => read('getParticipantEnrollmentProof', data)), {scenario: supportedScenario(1)});
  assert.deepEqual(other.seen.map(({value}) => value?.result), [...wrong.map(() => undefined), 200, undefined], 'a nonce is answered once');
  assert.deepEqual(other.counts, {...ZERO, unexpectedRequests: Array(wrong.length + 1).fill(proof)});
});

test('an enrollment answer binds the complete request and one well-formed Listing pin', async t => {
  const scenario = supportedScenario(), message = 'getParticipantEnrollmentProof', name = `nodeCall/${message}`;
  const request = listingPin => ({version: 1, sellerClaim: CLAIM, participantClaim: CLAIM, listingPin, nonce: 'a'.repeat(64)});
  const data = request(scenario.listingPin), call = {message, data};
  const {seen, counts} = await runSteps(t, [
    ['send', {method: 'nodeCall', params: [call], extra: true}],
    ['send', {method: 'nodeCall', params: [{...call, extra: true}]}],
    read([message], data),
    read(message, data),
  ], {scenario});
  assert.deepEqual(seen.map(({value}) => value?.result), [undefined, undefined, undefined, 200]);
  assert.deepEqual(counts, {...ZERO, unexpectedRequests: [name, name, 'nodeCall/other']});
  for (const change of [{listingId: ''}, {listingId: 'x'.repeat(257)}, {version: 0}, {version: 1.5}, {version: 2 ** 53},
    {contentHash: 'A'.repeat(64)}, {contentHash: 'a'.repeat(63)}, {extra: 1}]) {
    const listingPin = {...scenario.listingPin, ...change};
    const result = await runSteps(t, [read(message, request(listingPin))], {scenario: {...scenario, listingPin}});
    assert.deepEqual(result.seen, [{refused: 'test request refused', counts: {...ZERO, unexpectedRequests: [name]}}]);
  }
});

test('a node reply fits the byte limit including its envelope', async t => {
  const scenario = supportedScenario(), query = read('getStorageProgram', {storageAddress: LOCATOR});
  const size = Buffer.byteLength(JSON.stringify({result: 200, response: '', require_reply: false, extra: ''}));
  const text = 'a'.repeat(1024 * 1024 - size);
  for (const response of [text, `${text}a`]) {
    const {seen: [{value, refused}]} = await runSteps(t, [query], {scenario: {...scenario, programs: {[LOCATOR]: response}}});
    if (response === text) assert.equal(value.response.length, text.length);
    else assert.equal(refused, 'test answer too large');
  }
});

test('refused requests, messages and wire requests in turn each change only their own count', async t => {
  const foreign = ['fetch', {url: 'https://other.invalid/path?token=secret'}], large = ['sized', {bytes: 1024 * 1024 + 1}];
  const {seen, log} = await runSteps(t, [foreign, ['message', {}], ['pay', {stage: 'confirmTx', content: payment()}], read('getOther'), ['message', {}],
    ['pay', {stage: 'broadcastTx', content: payment()}], ['fetch', {url: `${DIRECTORY}/other`}], ['pay', {stage: 'confirmTx', content: payment(), stamped: false}], large,
    ['fetch', {url: NODE}], ['sized', {bytes: 1024 * 1024}], ['send', 'not JSON'], ['send', {method: 'nodeCall', params: []}]]);
  const unexpected = ['GET https://other.invalid/path', 'nodeCall/getOther', 'GET /other', 'POST too large', `GET ${NODE}`, 'POST malformed', 'POST malformed'];
  const after = [[0, 0, 0, 0, 1], [1, 0, 0, 0, 1], [1, 1, 1, 0, 1], [1, 1, 1, 0, 2], [2, 1, 1, 0, 2], [2, 2, 1, 1, 2], [2, 2, 1, 1, 3], [2, 2, 2, 1, 3], [2, 2, 2, 1, 4], [2, 2, 2, 1, 5], [2, 2, 2, 1, 5], [2, 2, 2, 1, 6], [2, 2, 2, 1, 7]];
  assert.deepEqual(seen.map(({counts}) => counts), after.map(([artifactSignatures, rpcAuthenticatedRequests, confirm, broadcast, refused]) => ({artifactSignatures,
    rpcAuthenticatedRequests, dispatches: {confirm, broadcast}, unexpectedRequests: unexpected.slice(0, refused)})));
  assert.deepEqual(log.events.map(({seq}) => seq), log.events.map((_, index) => index + 1));
  assert.deepEqual(names(log), ['execute/confirmTx', 'nodeCall/getOther', 'execute/broadcastTx', 'GET /other', 'execute/confirmTx', 'nodeCall/getNetworkInfo']);
  assert.equal(seen.at(-3).value.result, 200, 'a request of exactly the limit is answered');
  assert.ok(!JSON.stringify([seen, log]).includes('secret'));
});

const all = [...preloads.node, ...preloads.sign, ...preloads.observe], reasons = ({seen}) => seen.map(({value, refused}) => value ?? refused);
const REFUSED = 'test_network_refused';

test('the entry preloads count one ordinary message, both dispatches and one scripted seller request', async t => {
  const scenario = scenarioOf('supported'), hooks = [], env = {NODE_OPTIONS: preloadOptions({activation: 'none'})};
  const steps = [['message'], ['pay', {stage: 'confirmTx', content: payment()}], ['pay', {stage: 'broadcastTx', content: payment()}],
    ['directory'], ['enroll'], ['proof', {endpoint: 'https://seller.example/'}]];
  const {seen, counts, log} = await runSteps(t, steps, {scenario, hooks, env});
  const [signature, confirm, broadcast, directory, enrollment, seller] = seen;
  assert.deepEqual(signature.value, {calls: 1, verified: true});
  assert.deepEqual([confirm.value.result, broadcast.value.result], [200, 200]);
  assert.deepEqual(directory.value.map(row => row.contentHash), [scenario.listingPin.contentHash]);
  assert.deepEqual(enrollment.value.map(({claim, revoked}) => [claim, revoked]), [[CLAIM, false]]);
  assert.equal(seller.refused, 'seller_https_failed');
  assert.deepEqual(counts, {...ZERO, artifactSignatures: 1, rpcAuthenticatedRequests: 2, dispatches: {confirm: 1, broadcast: 1}});
  assert.deepEqual(log.armed, {network: true, staging: false, seller: true});
  assert.ok(log.events.every(event => event.kind === 'request'));
  assert.deepEqual(log.events.filter(event => event.channel === 'seller'), [
    {seq: log.events.length, kind: 'request', channel: 'seller', name: 'GET /.well-known/dacs-seller.json', authenticated: false}]);
});

test('an outgoing connection or name lookup that no double answers is recorded and refused', async t => {
  const reach = (way, name) => ['reach', {way, name}], name = 'name.invalid', port = '127.0.0.1:9';
  const [{seen, log}, open] = await Promise.all([
    runSteps(t, [['loopback'], ...['port', 'options', 'path', 'tls', 'datagram'].map(way => reach(way)), ...['lookup', 'callback', 'resolve', 'resolver'].map(way => reach(way, name)),
      reach('lookup', '127.0.0.1'), ['directory']], {hooks: all}),
    // Without the hook the same calls reach this machine, so this child asks for no other name.
    runSteps(t, [['loopback'], reach('lookup', 'localhost')])]);
  const [{refused: byFetch}, ...others] = seen;
  assert.equal(byFetch, 'fetch failed');
  assert.deepEqual(reasons({seen: others.slice(0, -1)}), [...Array(9).fill(REFUSED), 'reached'], 'an address is no name, so its lookup passes');
  assert.equal(others.at(-1).value.length, 1, 'a request that a double answers opens no connection');
  const targets = log.events.filter(({kind}) => kind === 'network').map(({target}) => target);
  assert.equal(targets.length, 10, 'one event for each call');
  assert.match(targets.shift(), /^127\.0\.0\.1:\d+$/);
  assert.match(targets.splice(2, 1)[0], /counts\.json\.socket$/);
  assert.deepEqual(targets, [port, port, port, port, name, name, name, name]);
  assert.deepEqual([log.events.length, log.events.at(-1).name], [11, 'GET /api/dacs/listings']);
  assert.deepEqual(log.armed, {network: true, staging: false, seller: true}, 'the child has loaded the client, but not the wrapper');
  assert.deepEqual([reasons(open), open.log], [['local', 'reached'], {armed: {network: false, staging: false, seller: false}, events: []}]);
});

test("each entry into the wrapper's stage is recorded before the wrapper refuses it", async t => {
  const refused = {isError: true, isFenced: true, runs: 0};
  const [recorded, open, dropped] = await Promise.all([all, undefined, [...all, ...without('stageHook')]].map(hooks => runSteps(t, [['stage']], {hooks})));
  for (const child of [recorded, open, dropped]) assert.deepEqual(reasons(child), [refused]);
  assert.deepEqual(recorded.log, {armed: {network: true, staging: true, seller: true}, events: [{seq: 1, kind: 'staging', tool: 'probe_effect'}]});
  assert.deepEqual([open.log, dropped.log], [false, true].map(hasHook => ({armed: {network: hasHook, staging: false, seller: hasHook}, events: []})));
});

test('each request to a seller is recorded before the installed client opens a connection', async t => {
  // The client refuses the first address by itself, so this step stays on this machine without the hook too.
  const local = ['proof', {endpoint: 'https://127.0.0.1/'}], named = ['proof', {endpoint: 'https://seller.example/'}];
  const request = {kind: 'request', channel: 'seller', name: 'GET /.well-known/dacs-seller.json', authenticated: false}, network = {kind: 'network', target: 'seller.example'};
  const [recorded, open, dropped] = await Promise.all([runSteps(t, [local, named], {hooks: all}), runSteps(t, [local]), runSteps(t, [local, named], {hooks: [...all, ...without('sellerHook')]})]);
  for (const child of [recorded, open, dropped]) assert.ok(reasons(child).every(reason => reason === 'seller_https_failed'), 'the proof itself fails the same way in each child');
  const numbered = events => events.map((event, index) => ({seq: index + 1, ...event}));
  assert.deepEqual(recorded.log, {armed: {network: true, staging: false, seller: true}, events: numbered([request, request, network])});
  assert.deepEqual(open.log, {armed: {network: false, staging: false, seller: false}, events: []});
  assert.deepEqual(dropped.log, {armed: {network: true, staging: false, seller: false}, events: numbered([network])});
  assert.deepEqual(recorded.counts, ZERO);
});

test('the identity setting changes two block answers and nothing else', async t => {
  const scenario = supportedScenario(), reads = [read('getBlockByNumber', {blockNumber: 0}), read('getBlockByNumber', {blockNumber: '0'}), read('getBlockByNumber', {blockNumber: 1}),
    read('getBlockByNumber', {blockNumber: 2}), read('getBlockByNumber', {blockNumber: 120345}), read('getLastBlockNumber'), read('getAddressNonce'), read('getNetworkParameters'),
    read('getNetworkInfo'), read('getStorageProgram', {storageAddress: LOCATOR}), ['directory'],
    read('getParticipantEnrollmentProof', {version: 1, sellerClaim: CLAIM, participantClaim: CLAIM, listingPin: scenario.listingPin, nonce: 'd'.repeat(64)})];
  const other = digestOf('another chain'), approved = TP1_APPROVED_IDENTITY_RECORD.chainIdentity;
  const exchanges = [];
  const answers = async identity => {
    const env = {NODE_OPTIONS: preloadOptions({activation: 'none'}), ...(identity && {DACS_BUYER_TEST_IDENTITY: identity})};
    const {seen, counts} = await runSteps(t, [...reads, ['exchanges']], {scenario, env, hooks: []});
    assert.deepEqual(counts, ZERO);
    const {value: capture} = seen.pop();
    assert.deepEqual([capture.scenario, capture.pin, capture.requests.length], [digest(scenario), trustedNode.publicKey, reads.length]);
    exchanges.push(capture);
    return seen.map(({value}) => JSON.stringify(value));
  };
  const shipped = await answers(), testnet = await answers('testnet'), mainnet = await answers('mainnet');
  assert.deepEqual(testnet, shipped);
  const [defaults, normal, alternate] = exchanges;
  assert.deepEqual(defaults, normal);
  assert.deepEqual(alternate.requests, normal.requests);
  const expected = normal.replies.map((reply, index) => [1, 2].includes(index) ? reply.replace(approved, other) : reply);
  assert.deepEqual(alternate.replies.map(digestOf), expected.map(digestOf));
  assert.deepEqual(mainnet.flatMap((answer, index) => answer === testnet[index] ? [] : [index]), [1, 2]);
  assert.deepEqual([testnet, mainnet].map(all => [JSON.parse(all[1]).response.hash, JSON.parse(all[2]).response.content.previousHash]), [[approved, approved], [other, other]]);
  assert.deepEqual([JSON.parse(testnet[0]).result, JSON.parse(testnet[4]).response.hash], [400, 'b'.repeat(64)]);
  assert.equal(other, 'c930bea7823229cfaf610f2e84dd16370178200cb4424f76ad7cd2311f89a6c8');
  assert.ok(other !== approved && !TP1_REFUSED_FIXTURE_CHAIN_IDENTITIES.includes(other));
  await assert.rejects(runSteps(t, [], {env: {DACS_BUYER_TEST_IDENTITY: 'other'}}), /test node refused/);
});
const digestOf = text => createHash('sha256').update(text, 'utf8').digest('hex');

test("the buyer's own admission takes the testnet identity and refuses the other one", async t => {
  const scenario = scenarioOf('supported'), admit = identity => runSteps(t, [['admit']], {scenario, env: {DACS_BUYER_TEST_IDENTITY: identity}});
  const [testnet, mainnet] = await Promise.all(['testnet', 'mainnet'].map(admit));
  assert.deepEqual(testnet.seen, [{value: true, counts: ZERO}]);
  assert.deepEqual(mainnet.seen, [{value: {message: 'testnet_admission_refused', code: 'identity_mismatch'}, counts: ZERO}]);
});

test('each Directory scenario gives the Listing reader its own answer', async t => {
  const now = Date.now(), scenarios = ['supported', 'unsupported', 'invalid', 'revoked'].map(name => scenarioOf(name, now)), [supported, unsupported, invalid, revoked] = scenarios;
  const [first, second, ...rest] = await Promise.all(scenarios.map(scenario => runSteps(t, [['listing']], {scenario})));
  const answer = {verified: true, purchasable: true, price: {kind: 'fixed', amount: '1', currency: 'DEM', amountOs: '1000000000'}}, refused = {verified: false, purchasable: false, purchaseReason: 'listing_not_verified'};
  assert.deepEqual([first, second, ...rest].map(({seen: [{value}]}) => value), [answer, {verified: true, purchasable: false, purchaseReason: 'pricing_not_fixed'},
    {...refused, reason: 'transaction_readiness_invalid'}, {...refused, reason: 'listing_revoked'}]);
  const chain = ({log}) => names(log).filter(name => name === 'nodeCall/getStorageProgram').length;
  assert.deepEqual([first, second, ...rest].map(chain), [1, 1, 0, 2], 'the Listing is read once, not at all without readiness, and with its marker when revoked');
  for (const {counts} of [first, second, ...rest]) assert.deepEqual(counts, ZERO);

  const {listing} = revocationFixture({pricing: {kind: 'fixed', price: {amount: '1', currency: 'DEM'}}}, {now}), {row: shown, listingPin} = supported;
  assert.deepEqual(supported.programs, {[LOCATOR]: record(listing)});
  assert.deepEqual([shown.listingId, shown.version, shown.contentHash], [listingPin.listingId, listingPin.version, listingPin.contentHash]);
  assert.deepEqual([shown.seller, shown.pricing, shown.anchor, shown.catalogObservedAt], [{primaryClaim: CLAIM, displayName: 'Seller 1'},
    {kind: 'fixed', priceHint: '1', currency: 'DEM', unit: 'job'}, {kind: 'storage-program', locator: LOCATOR}, now - 60_000]);
  const {transactionReadiness, ...withoutReadiness} = shown, {status, revocation, ...others} = revoked.row;
  assert.equal(transactionReadiness.disposition, 'unassessed');
  assert.deepEqual(invalid, {...supported, row: withoutReadiness});
  assert.deepEqual([{...others, status: 'active'}, status, revoked.listingPin], [shown, 'revoked', listingPin]);
  assert.deepEqual([revocation.listingContentHash, revocation.markerAnchor.locator, revoked.programs[MARKER].data.listingContentHash], [listingPin.contentHash, MARKER, listingPin.contentHash]);
  assert.equal(unsupported.row.pricing.kind, 'negotiable');

  const buyer = {id: 'test', terms: {buyer: {wallet: PAYEE}}}, saved = withSignedCreate(buyer, {networkFee: 1, rpcFee: 0, additionalFee: 0, gas: 1, storage: 1});
  for (const {payment: {payee, amountOs, feeCeilingOs}} of scenarios) {
    assert.deepEqual([payee, amountOs], [PAYEE, '1000000000']);
    assert.equal(stepFeeCeilings({stages: ['payment'], priceOs: 1n, operation: saved}).passCeilingOs, feeCeilingOs, 'what the order record leaves for the payment');
  }
});

test('without the node hook nothing is answered or counted, and nothing leaves the process', async t => {
  const steps = [['directory'], ['pay', {stage: 'confirmTx', content: payment()}], ['pay', {stage: 'broadcastTx', content: payment()}], ['enroll', {}]];
  const {seen, counts, log} = await runSteps(t, steps, {hooks: [...preloads.sign, ...preloads.observe]});
  assert.ok(seen.every(({value, refused}) => value === undefined && refused));
  assert.deepEqual(counts, ZERO);
  assert.ok(log.events.length >= steps.length && log.events.every(({kind}) => kind === 'network'));
  assert.deepEqual([...new Set(log.events.map(({target}) => target))].sort(), [`${new URL(DIRECTORY).hostname}:443`, `${new URL(NODE).hostname}:443`]);
});

test('without the signature hook, or with its registration taken off, a verified message is not counted', async t => {
  for (const hooks of [[...preloads.node, ...preloads.observe], [...all, ...without('signHook')]]) {
    const {seen} = await runSteps(t, [['message', {}]], {hooks});
    assert.deepEqual(seen, [{value: {calls: 1, verified: true}, counts: ZERO}]);
  }
});

test('a node request with an unknown stage is refused before it is counted', () => {
  for (const stage of ['other', 'toString', '', null, 0]) {
    assert.throws(() => countNodeRequest({authenticated: true, stage}), {message: 'unknown stage of a node request'});
  }
});

test('the public key of the test node follows from its label', () => {
  const seed = createHash('sha256').update('dacs-plugin/enrollment-proof-test-only/v1', 'utf8').digest();
  const key = createPrivateKey({format: 'der', type: 'pkcs8', key: Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), seed])});
  const {x} = createPublicKey(key).export({format: 'jwk'});
  assert.match(x, /^[\w-]{43}$/);
  assert.deepEqual(trustedNode, {chainIdentity: TP1_APPROVED_IDENTITY_RECORD.chainIdentity, publicKey: x});
});

test('each hook loads only in a test process, takes no counts file twice and is in no package', async t => {
  const root = privateRoot(t), countsPath = join(root, 'counts.json'), scenarioPath = join(root, 'scenario.json');
  writeFileSync(scenarioPath, JSON.stringify(supportedScenario()));
  const start = (preload, NODE_ENV = 'test') => run(process.execPath, [...preload, childFile, '[]'], {cwd: buyer, timeout: 30_000,
    env: {PATH: process.env.PATH, NODE_ENV, DACS_BUYER_TEST_COUNTS: countsPath, DACS_BUYER_TEST_DIRECTORY: scenarioPath}});
  for (const [preload, reason] of [[preloads.node, /test node refused/], [preloads.sign, /test signature count refused/], [preloads.observe, /test observation refused/]]) {
    for (const other of ['', 'production', 'Test']) await assert.rejects(start(preload, other), reason);
    assert.equal(existsSync(countsPath), false);
    await start(preload);
    const written = readFileSync(countsPath);
    await assert.rejects(start(preload), /test counts refused/);
    assert.deepEqual([JSON.parse(written), readFileSync(countsPath)], [ZERO, written]);
    rmSync(countsPath);
    await assert.rejects(start(preload), /test counts refused/, 'a request list without its counts file is refused too');
    assert.equal(existsSync(countsPath), false);
    rmSync(`${countsPath}.events`);
  }
  for (const cwd of [buyer, join(buyer, '..')]) {
    const [{files}] = JSON.parse(execFileSync('npm', ['pack', '--dry-run', '--json', '--ignore-scripts', '--offline'], {cwd, encoding: 'utf8', timeout: 60_000}));
    assert.ok(files.length > 0);
    assert.deepEqual(files.map(({path}) => path).filter(path => /(?:^|\/)test\/|(?:hook|hook-removal|test-counts|counts-child|page-driver|page-child|terminal-relay|terminal-probe|entry-fixture-loader)\.mjs$/.test(path)), []);
  }
});

test('the signature hook refuses an installed client that does not hold its line exactly once', async t => {
  const installed = new URL('./effect-boundary.mjs', import.meta.resolve('@kynesyslabs/dacs-client/node-wallet')), source = readFileSync(installed, 'utf8');
  const line = 'signature = await signer.sign(bytes, { signal });', times = {0: source.replace(line, ''), 1: source, 2: source.replace(line, `${line} ${line}`)};
  for (const [count, text] of Object.entries(times)) {
    const root = privateRoot(t), client = join(root, 'node_modules/@kynesyslabs/dacs-client');
    const hook = join(root, 'keystore-sign-hook.mjs');
    mkdirSync(client, {recursive: true});
    writeFileSync(join(client, 'package.json'), JSON.stringify({type: 'module', exports: {'./node-wallet': './node-wallet-session.mjs'}}));
    writeFileSync(join(client, 'node-wallet-session.mjs'), '');
    writeFileSync(join(client, 'effect-boundary.mjs'), text);
    writeFileSync(join(root, 'empty.mjs'), '');
    for (const name of ['keystore-sign-hook.mjs', 'test-counts.mjs']) copyFileSync(new URL(`../helpers/${name}`, import.meta.url), join(root, name));
    const started = run(process.execPath, ['--import', hook, join(root, 'empty.mjs')], {timeout: 30_000,
      env: {PATH: process.env.PATH, NODE_ENV: 'test', DACS_BUYER_TEST_COUNTS: join(root, 'counts.json')}});
    if (count === '1') await started; else await assert.rejects(started, /test signature count refused/, `${count} lines`);
    assert.equal(existsSync(join(root, 'counts.json')), count === '1');
  }
});

test('the observe hook refuses a built wrapper that does not hold the head of its stage exactly once', async t => {
  const source = readFileSync(new URL('../../../dist/server.js', import.meta.url), 'utf8');
  const line = 'const stage = async (kind, card, lines, digestBody, spendOs, execute, extra, intent) => {', times = {0: source.replace(line, ''), 1: source, 2: source.replace(line, `${line} ${line}`)};
  for (const [count, text] of Object.entries(times)) {
    const root = privateRoot(t), helpers = join(root, 'buyer/test/helpers'), client = join(root, 'node_modules/@kynesyslabs/dacs-client'), empty = join(root, 'empty.mjs');
    for (const folder of [helpers, client, join(root, 'dist')]) mkdirSync(folder, {recursive: true});
    writeFileSync(join(client, 'package.json'), JSON.stringify({type: 'module', exports: './index.mjs'}));
    writeFileSync(join(client, 'index.mjs'), '');
    writeFileSync(join(root, 'dist/server.js'), text);
    writeFileSync(empty, '');
    for (const name of ['entry-observe-hook.mjs', 'test-counts.mjs']) copyFileSync(new URL(`../helpers/${name}`, import.meta.url), join(helpers, name));
    const copy = join(helpers, 'entry-observe-hook.mjs'), countsPath = join(root, 'counts.json');
    const started = run(process.execPath, ['--import', copy, empty], {timeout: 30_000, env: {PATH: process.env.PATH, NODE_ENV: 'test', DACS_BUYER_TEST_COUNTS: countsPath}});
    if (count === '1') await started; else await assert.rejects(started, /test observation refused/, `${count} lines`);
    assert.equal(existsSync(countsPath), count === '1');
  }
});

test('the Listing fixtures keep their bytes without a time and follow a time that is given', async () => {
  assert.deepEqual([bundle(), bundle(OTHER_CLAIM, OTHER_PRIV), signedListing(), signedListing({}, {claim: OTHER_CLAIM, priv: OTHER_PRIV}), revocationFixture()].map(digest), [
    '1ab656773e28787fd1ff0041400a59df7ee8659eba302176e729adfb02344283', '3f87f29d45eb0e47cbfe9574133695bb941f0a8ba5836a3ea392a084ca98ba54',
    '861e333d970f9b4422d131f3d08d9413a9fa2203a8a85c312943e37972d321e5', '9ca4208bb36e8d2b994f85b168937a04e70dd7d347d9ba2b1af5165329644bdd',
    '70ae32a76140a38d67d46869345d79987c602d07edf77cec434bbc55bd721ae5']);
  assert.deepEqual([bundle(CLAIM, undefined, NOW), signedListing({}, {now: NOW}), revocationFixture({}, {now: NOW})], [bundle(), signedListing(), revocationFixture()]);

  const now = NOW + 400 * 86_400_000, price = {pricing: {kind: 'fixed', price: {amount: '1', currency: 'DEM'}}}, listing = signedListing(price, {now});
  assert.deepEqual([listing.seller.identity.presentedAt, listing.validity], [now - 60_000, {notBefore: now - 60_000, notAfter: now + 86_400_000}]);
  const at = clock => ({listing, summary: row(listing, {catalogObservedAt: now - 60_000}), now: () => clock, walletMode: 'keystore'});
  const {verified, price: shown} = await setup(at(now)).get();
  assert.deepEqual([verified, shown.amount], [true, '1']);
  assert.notEqual((await setup(at(NOW)).get().catch(() => ({verified: false}))).verified, true);

  const revoked = revocationFixture(price, {now}), found = setup({listing: revoked.listing, now: () => now,
    summary: row(revoked.listing, {catalogObservedAt: now - 60_000, status: 'revoked', revocationBinding: revoked.binding}),
    records: {[LOCATOR]: record(revoked.listing), [MARKER]: record(revoked.listing, {storageAddress: MARKER, data: revoked.marker})}});
  assert.deepEqual([revoked.listing, revoked.marker.revokedAt], [listing, now - 1000]);
  const {verified: isVerified, reason} = await found.get();
  assert.deepEqual([isVerified, reason, found.reads], [false, 'listing_revoked', [LOCATOR, MARKER]]);
});

const START = {purchaseId: 'test', terms: {listingId: 'fixture-report', version: 1, seller: CLAIM, payee: PAYEE, price: {amount: '1'}}, request: 'one report', feeCeiling: '18',
  capRemaining: '200', termsHash: 'a'.repeat(64), evidenceMode: 'simulated-fixture', intent: {writes: [{kind: 'delegation', payloadHash: 'd'},
    {kind: 'identity-presentation', messageHash: 'i'}, {kind: 'agreement-signature', agreementHash: 'g'}, {kind: 'agreement-anchor', createPayloadHash: 'c'}]}};
const cards = {1: ['<b>BUY fixture-report</b>', '<td>Approval</td><td>Start</td>'], create: ['create'], 2: ['pay'], payment: ['payment']}, unavailable = {message: 'approval unavailable'};

test('the page driver approves a page once and never twice', async t => {
  const launcher = fileURLToPath(new URL('../helpers/pty-launcher.py', import.meta.url)), pageChild = fileURLToPath(new URL('../helpers/page-child.mjs', import.meta.url));
  const child = spawn('python3', [launcher, process.execPath, pageChild, JSON.stringify(START)], {cwd: buyer, env: {PATH: process.env.PATH, NODE_ENV: 'test'},
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'], timeout: 30_000}), decisions = [], output = [];
  t.after(() => child.kill('SIGKILL'));
  for (const stream of [child.stdout, child.stderr]) stream.on('data', chunk => output.push(chunk));
  const ended = once(child, 'exit'), shown = Promise.withResolvers(), decided = Promise.withResolvers();
  ended.then(() => { for (const waiting of [shown, decided]) waiting.reject(new Error(`the page process ended: ${Buffer.concat(output)}`)); });
  for (const waiting of [shown, decided]) waiting.promise.catch(() => {});
  child.on('message', ({link, decision}) => {
    if (link) shown.resolve(link);
    else { decisions.push(decision); decided.resolve(); }
  });
  const page = createPageDriver({links: (async function* () { yield await shown.promise; })(), pending: decided.promise, cards}), failures = [];
  const refused = async (call, expected = unavailable) => { await assert.rejects(call, error => { failures.push(error); return Object.entries(expected).every(([name, value]) => error[name] === value); }); };

  assert.deepEqual([page.seen, page.approved], [0, []]);
  const link = await shown.promise;
  await new Promise(setImmediate);
  assert.equal(page.seen, 1);
  await refused(page.approve(3), {name: 'TypeError', message: 'invalid card'});
  await refused(page.approve(2));
  await refused(page.pressAgain(1));
  const first = page.approve(1);
  await refused(page.approve(1));
  await first;
  await decided.promise;
  assert.deepEqual([page.seen, page.approved, decisions], [1, [1], [true]]);
  await refused(page.pressAgain(2));
  await page.pressAgain(1);
  await refused(page.pressAgain(1));
  await refused(page.approve(1));
  await refused(page.approve('create'));
  assert.deepEqual([page.seen, page.approved], [1, [1]]);
  child.send('end');
  assert.deepEqual(await ended, [0, null]);
  assert.deepEqual(decisions, [true]);
  assert.ok(!inspect([failures, page, String(Buffer.concat(output))], {depth: 9}).includes(link.slice(-43)), 'no link in an error, the driver or the output');
});

/** The answer of a call that has to answer by itself. */
const soon = answer => Promise.race([answer, wait(5_000, undefined, {ref: false}).then(() => { throw new Error('no answer in time'); })]);

test('a page driver that is ended submits nothing more and records no decision', async t => {
  const stop = new AbortController(), page = await pageDouble(t, [200, 410]), driver = createPageDriver({links: (async function* () { yield page.link; })(), pending: new Promise(() => {}), cards, signal: stop.signal});
  await driver.approve(1);
  stop.abort();
  await assert.rejects(driver.pressAgain(1), unavailable);
  await assert.rejects(driver.approve('create'), unavailable);
  assert.deepEqual([page.requests.length, driver.approved], [2, [1]]);
  for (const [method, posts] of [['GET', 0], ['POST', 1]]) {
    const end = new AbortController(), double = await pageDouble(t, [200], undefined, request => { if (request === method) end.abort(); });
    const late = createPageDriver({links: (async function* () { yield double.link; })(), pending: new Promise(() => {}), cards, signal: end.signal});
    await assert.rejects(late.approve(1), unavailable, method);
    assert.deepEqual([double.requests.filter(([name]) => name === 'POST').length, late.approved], [posts, []]);
  }
  const end = new AbortController(), waiting = createPageDriver({links: (async function* () { yield await new Promise(() => {}); })(), pending: new Promise(() => {}), cards, signal: end.signal}), answer = waiting.approve(1);
  end.abort();
  await assert.rejects(soon(answer), unavailable, 'a selection that waits for its link');
  await assert.rejects(soon(waiting.approve(1)), unavailable);
  // Here the driver ends when the page has accepted, but before the driver has seen that.
  const last = new AbortController(), double = await pageDouble(t, [200]), {fetch: load} = globalThis;
  t.mock.method(globalThis, 'fetch', async (url, init) => { const response = await load(url, init); if (init.method === 'POST') last.abort(); return response; });
  const accepted = createPageDriver({links: (async function* () { yield double.link; })(), pending: new Promise(() => {}), cards, signal: last.signal});
  await assert.rejects(accepted.approve(1), unavailable, 'an answer that comes too late');
  assert.deepEqual([double.requests.length, accepted.approved], [2, []]);
});

/** Serves one page that looks like the card and answers its posts with these statuses in turn. */
async function pageDouble(t, answers, card = cards[1].join(''), onRequest = () => {}) {
  const token = 'T'.repeat(43), requests = [], server = createServer(async (req, res) => {
    const chunks = await req.setEncoding('utf8').toArray();
    requests.push([req.method, req.url, req.headers.origin, req.headers['content-type'], chunks.join('')]);
    onRequest(req.method);
    res.writeHead(req.method === 'GET' ? 200 : answers.shift(), {connection: 'close', location: '/elsewhere'});
    res.end(`${card}<form method="post" action="/a/${token}/approve">`);
  });
  t.after(() => { server.closeAllConnections(); server.close(); });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return {requests, server, link: `http://127.0.0.1:${server.address().port}/a/${token}`};
}
const driverFor = (links, pending = new Promise(() => {})) => createPageDriver({links: (async function* () { yield* links; })(), pending, cards});

test('the second press sends the same form to the same page, and only a refusal or a closed port passes', async t => {
  const refusing = await pageDouble(t, [200, 410]), page = driverFor([refusing.link]);
  await page.approve(1);
  await page.pressAgain(1);
  assert.deepEqual(refusing.requests.map(([method]) => method), ['GET', 'POST', 'POST']);
  assert.deepEqual(refusing.requests[2], refusing.requests[1]);
  assert.deepEqual([refusing.requests[1][1], refusing.requests[1][2]], [`/a/${'T'.repeat(43)}/approve`, new URL(refusing.link).origin]);

  for (const second of [200, 302]) {
    const accepting = await pageDouble(t, [200, second]), again = driverFor([accepting.link]);
    await again.approve(1);
    await assert.rejects(again.pressAgain(1), {message: 'the second press was not refused'});
  }
  const closed = await pageDouble(t, [200]), last = driverFor([closed.link]);
  await last.approve(1);
  closed.server.closeAllConnections();
  await promisify(closed.server.close.bind(closed.server))();
  await last.pressAgain(1);
  assert.equal(closed.requests.length, 2);
});

test('each second press uses the most recently accepted form in the four-page sequence', async t => {
  const order = [1, 'create', 2, 'payment'], links = order.map(() => Promise.withResolvers()), done = Promise.withResolvers();
  const driver = driverFor(links.map(link => link.promise), done.promise);
  for (const [index, card] of order.entries()) {
    const page = await pageDouble(t, [200, 409], cards[card].join(''));
    if (index + 1 < order.length) await assert.rejects(driver.approve(order[index + 1]), unavailable);
    links[index].resolve(page.link);
    await soon(driver.approve(card));
    if (index) await assert.rejects(driver.pressAgain(order[index - 1]), unavailable);
    if (card === 'payment') { done.resolve(); await done.promise; }
    await soon(driver.pressAgain(card));
    await assert.rejects(driver.pressAgain(card), unavailable);
    assert.deepEqual(page.requests.map(([method]) => method), ['GET', 'POST', 'POST']);
    assert.deepEqual(page.requests[2], page.requests[1]);
    assert.deepEqual([driver.seen, driver.approved], [index + 1, order.slice(0, index + 1)]);
  }
});

test('the page driver submits nothing for a wrong card, an extra link, a second selection or a purchase that is over', async t => {
  const posts = ({requests}) => requests.filter(([method]) => method === 'POST').length;
  const wrong = await pageDouble(t, [200], '<b>BUY another-report</b>');
  await assert.rejects(driverFor([wrong.link]).approve(1), {message: 'the page shows another card'});
  const extra = await pageDouble(t, [200]), two = driverFor([extra.link, extra.link]);
  await new Promise(setImmediate);
  await assert.rejects(two.approve(1), {message: 'more pages than decisions'});
  const refusing = await pageDouble(t, [410]), once = driverFor([refusing.link]);
  await assert.rejects(once.approve(1), {message: 'the approval was refused'});
  assert.deepEqual([posts(wrong), posts(extra), posts(refusing), two.approved, once.approved], [0, 0, 1, [], []]);
  const late = await pageDouble(t, [200]), ended = driverFor([late.link], Promise.resolve());
  await new Promise(setImmediate);
  await assert.rejects(ended.approve(1), unavailable);
  assert.deepEqual([ended.seen, late.requests], [1, []]);
  const single = await pageDouble(t, [200]), shown = Promise.withResolvers(), errors = [];
  const one = createPageDriver({links: (async function* () { yield await shown.promise; })(), pending: new Promise(() => {}), cards});
  const first = one.approve(1);
  one.approve(1).catch(({message}) => errors.push(message));
  await new Promise(setImmediate);
  assert.deepEqual(errors, ['approval unavailable'], 'the second selection is refused while the first one waits');
  shown.resolve(single.link);
  await first;
  assert.deepEqual([posts(single), one.approved], [1, [1]]);
  const early = await pageDouble(t, [200]), none = createPageDriver({links: (async function* () { yield early.link; })(), pending: new Promise(() => {}), cards, hasStarted: () => false});
  await assert.rejects(none.approve(1), unavailable, 'no purchase was asked for');
  assert.deepEqual(early.requests, []);
  const other = 'http://localhost:1/a/secret';
  await assert.rejects(driverFor([other]).approve(1), error => error.message === 'not an approval link' && !inspect(error).includes('secret'));
  await assert.rejects(driverFor([]).approve(1), unavailable, 'no link can come');
  const settled = Promise.withResolvers(), links = (async function* () { yield await new Promise(() => {}); })();
  const waiting = createPageDriver({links, pending: settled.promise, cards}), selection = waiting.approve(1);
  await new Promise(setImmediate);
  settled.resolve();
  await assert.rejects(selection, unavailable);
  await assert.rejects(waiting.approve(1), unavailable);
});
