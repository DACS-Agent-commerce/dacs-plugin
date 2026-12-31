import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';
import {fileURLToPath, pathToFileURL} from 'node:url';
import {promisify} from 'node:util';
import ts from 'typescript';

const buyer = new URL('../../', import.meta.url);
const self = 'test/buyer/listing-real-protocol.test.mjs';
const hookWords = /registerHooks|module\.register|\{[^}]*\bregister\b[^}]*\}\s*from\s*['"](?:node:)?module['"]|--import|--loader|import-?map|mock\.module/;

// Every file that can put another module in the place of an imported one.
// `replaces` says which. `names` is every string its hook works with, and
// `preloads` is every module it hands to a child process.
const allowed = {
  'test/buyer/paid-restart.test.mjs': {replaces: 'nothing itself: it starts children with the stop-at-step preload',
    names: [], preloads: ['../helpers/stop-at-step.mjs']},
  'test/helpers/scripted-purchase-child.mjs': {replaces: 'delivery and native evidence reads for the purchase protocol inside the restart test child',
    names: ['../fixtures/delivery-reads.mjs', './dem-delivery-consumer.mjs', './native-payment-evidence-consumer.mjs', '/protocol-purchases.mjs'], preloads: []},
  'test/buyer/delivery-repeats.test.mjs': {replaces: 'delivery and native evidence reads for the purchase protocol',
    names: ['../fixtures/delivery-reads.mjs', './dem-delivery-consumer.mjs', './native-payment-evidence-consumer.mjs', '/protocol-purchases.mjs'], preloads: []},
  'test/buyer/passive-budget.test.mjs': {replaces: 'factory dependencies for the passive budget tests',
    names: ['../dist/amount.js', '../dist/config.js', './delivery-readback.mjs', './fixtures/passive-ports.mjs', './payee.mjs', './runtime-floor.mjs', '?passive-budget', 'node:'], preloads: []},
  'test/buyer/payment-client.test.mjs': {replaces: 'the factory client bindings for payment',
    names: ['../../src/runtime.mjs', '@kynesyslabs/dacs-client', '@kynesyslabs/dacs-client/node-wallet'], preloads: []},
  'test/buyer/retained-service.test.mjs': {replaces: 'the factory store and wallet for retained payments',
    names: ['../../src/runtime.mjs', './purchase-store.mjs', '@kynesyslabs/dacs-client/node-wallet'], preloads: []},
  'test/buyer/saved-delivery.test.mjs': {replaces: 'client and cold reads of saved delivery',
    names: ['../../src/cold-status.mjs', '../../src/purchase-store.mjs', './journal.mjs', './keystore-address.mjs', '@kynesyslabs/dacs-client'], preloads: []},
  'test/helpers/issuance-client.mjs': {replaces: 'the store client for issuance reads',
    names: ['../../src/purchase-store.mjs', './issuance-exports.mjs', '@kynesyslabs/dacs-client'], preloads: []},
  'test/helpers/activation-hook.mjs': {replaces: 'src/activation.mjs',
    names: ['../../src/activation.mjs', '../fixtures/activation-*.mjs'], preloads: []},
  'test/helpers/held-switch.mjs': {replaces: 'src/activation.mjs by the held value',
    names: ['../../src/activation.mjs', '../fixtures/activation-held.mjs'], preloads: []},
  'test/helpers/client-hold-hook.mjs': {replaces: "the installed client's purchase switch",
    names: ['../fixtures/client-hold-open.mjs'], preloads: []},
  // It runs alone in a process that listing-reader.test.mjs starts.
  'test/helpers/listing-display-child.mjs': {replaces: "the installed client's purchase switch by a held one, when it is asked to; the registration of the Listing tools is noted and runs",
    names: ['../../src/server.mjs', '../fixtures/client-held.mjs', '../fixtures/noted-discovery.mjs', './dacs/purchase-admission-state.mjs', './tools-discovery.mjs',
      '@kynesyslabs/dacs-client'], preloads: []},
  // Its loader functions are in listing-floor-loader.mjs, which this Node runs in a thread of its own.
  'test/floor/listing-reader-floor.test.mjs': {replaces: 'nothing: three imports of the server are noted and run', names: [], preloads: []},
  // It watches what the factory builds, and the factory as the server makes it. Every real function runs.
  'test/helpers/construction-observer-hook.mjs': {replaces: 'nothing: it notes the calls of nine functions of the purchase factory and of the factory itself',
    names: ['*?of=*', '../../*', '../fixtures/construction-observed.mjs', './', './buyer-adapter.mjs', './enrollment-source.mjs', './keystore-address.mjs',
      './purchase-store.mjs', './reconcile.mjs', './runtime.mjs', './step-wallet.mjs', './wallet-for.mjs', 'buildPurchaseService', 'createAnchorPermitPort', 'createBuyerAdapter',
      'createPurchaseFactory', 'createReconciliation', 'createStepSessionOpener', 'createWalletFor', 'openPurchaseStore', 'openStdioEnrollmentSource', 'readKeystoreAddress', 'src/runtime.mjs',
      'src/server.mjs'], preloads: []},
  // It loads the runtime a second time, for one refusal. The runtime of every other test keeps the installed client.
  'test/helpers/enrollment-missing-hook.mjs': {replaces: "the client's enrollment module by one without its reader, for a second copy of the purchase runtime only",
    names: ['*?without-enrollment-reader', '../../src/runtime.mjs', '../fixtures/no-enrollment-reader.mjs', '@kynesyslabs/dacs-client/host/verified-enrollment-reader'], preloads: []},
  // It keeps the client's connector and scripts the network under it.
  'test/helpers/seller-connector-hook.mjs': {replaces: "the network under the client's seller connector, which runs itself",
    names: ['./dacs/seller-https-connector.mjs', '@kynesyslabs/dacs-client'], preloads: []},
  'test/helpers/fee-ceiling-hook.mjs': {replaces: 'the client package in the fee test',
    names: ['../fixtures/fee-ceiling-client.mjs', '@kynesyslabs/dacs-client'], preloads: []},
  // The test that imports it holds one test and runs in a process of its own.
  'test/helpers/sdk-export-hook.mjs': {replaces: 'the client package, by itself with a fee limit that the test can change',
    names: ['../fixtures/sdk-export-client.mjs', '@kynesyslabs/dacs-client'], preloads: []},
  'test/buyer/budget.test.mjs': {replaces: 'nothing itself: it starts a child with the fee hook',
    names: [], preloads: ['../helpers/fee-ceiling-hook.mjs']},
  'test/buyer/guards.test.mjs': {replaces: 'nothing itself: it starts a child with the activation hook',
    names: [], preloads: ['../helpers/activation-hook.mjs']},
  // It loads server.mjs once more to note which port the real runtime.mjs hands out. The hooks of its children are in test/helpers/runtime/.
  'test/buyer/runtime.test.mjs': {replaces: 'in its children: the client\'s purchase switch, the purchase factory, the fee limits, the display checker and the Listing reader as server.mjs imports them, observed or stood in for',
    names: ['../helpers/runtime/ports.mjs', './runtime.mjs', '/src/server.mjs?noting-ports'],
    preloads: ['../helpers/activation-hook.mjs', '../helpers/activation-hook.mjs', '../helpers/activation-hook.mjs', '../helpers/activation-hook.mjs',
      '../helpers/activation-hook.mjs', '../helpers/client-hold-hook.mjs']},
  // The next four run only in children that runtime.test.mjs starts.
  'test/helpers/runtime/disconnect.mjs': {replaces: 'the purchase factory, the fee limits and, for the display case, the Listing reader as server.mjs imports them',
    names: ['../../../src/', './display.mjs', './fee-ceilings.mjs', './loading.mjs', './purchase.mjs', './runtime.mjs', 'server.mjs'], preloads: []},
  'test/helpers/runtime/pty-driver.mjs': {replaces: 'nothing itself: it starts the entry on a PTY with the hook that the test names',
    names: [], preloads: ['process']},
  'test/helpers/runtime/settings-hook.mjs': {replaces: 'runtime.mjs and cold-status.mjs below resolve-purchase.mjs and purchase-settings.mjs by wrappers that note their calls',
    names: ['../../../src/cold-status.mjs', '../../../src/runtime.mjs', './settings-runtime.mjs', './settings-status.mjs', '/purchase-settings.mjs', '/resolve-purchase.mjs'], preloads: []},
  'test/helpers/runtime/status.mjs': {replaces: 'the purchase factory as server.mjs imports it, observed',
    names: ['./runtime.mjs', './status-factory.mjs', '/src/server.mjs'], preloads: []},
  'test/buyer/wallet-integration.test.mjs': {replaces: 'nothing itself: it starts children with the activation hook and the fee hook',
    names: [], preloads: ['../helpers/activation-hook.mjs', '../helpers/fee-ceiling-hook.mjs', '../helpers/fee-ceiling-hook.mjs']},
  'test/buyer/keystore-lock.test.mjs': {replaces: 'nothing itself: it starts the purchase server with its worker loaded first, which answers the admission reads',
    names: [], preloads: ['./keystore-lock-worker.mjs']},
  // It loads the readers once more beside a client in which one or two functions are recorded, missing or malformed.
  'test/buyer/wallet-journal.test.mjs': {replaces: 'the client package, for the recovery readers only',
    names: ['./fixtures/*.mjs?*', '?client=', '@kynesyslabs/dacs-client'], preloads: []},
  // It wraps the keystore entry as the step wallet alone calls it. The real entry runs.
  'test/helpers/keystore-entry-hook.mjs': {replaces: 'nothing: it notes what the step wallet asks of the client\'s keystore entry',
    names: ['*?entry', '/src/step-wallet.mjs', '?entry', '@kynesyslabs/dacs-client/node-wallet', 'module'], preloads: []},
  'test/buyer/step-wallet.test.mjs': {replaces: 'nothing itself: it starts children with the fee hook',
    names: [], preloads: ['../helpers/fee-ceiling-hook.mjs']},
  // It wraps one export of five modules that the wallet imports. The real one runs unless a test sets an observer.
  'test/helpers/wallet-spies.mjs': {replaces: 'one observed factory in each of five modules of the wallet',
    names: ['*?spy=*', '../dist/spend.js', './guards.mjs', './journal.mjs', './reservation-lane.mjs', './wallet-seam.mjs', '/src/', '?spy=',
      'SpendLedger', 'class SpendLedger extends real { constructor(...args) { spies.SpendLedger?.(...args); super(...args); } }',
      'const * = (...args) => spies.* ? spies.*(real, ...args) : real(...args);', 'createGuards', 'createPurchaseJournal',
      'createReservationLane', 'module', 'requireFundedPurchaseGate', 'wallet-seam.mjs', 'wallet.mjs'], preloads: []},
  // It wraps six factories of the client for the purchase store and replaces three network readers inside the client.
  'test/helpers/purchase-doubles.mjs': {replaces: "the seller connector and two chain readbacks inside the client, and the client's factories as the store calls them",
    names: ['\n', '*?double=*', '*?double=factories', '/*', '/dacs-client/src/dacs/*', '/src/purchase-store.mjs', '?double=',
      '@kynesyslabs/dacs-client', 'agreementAnchor', 'buyer-chain-readback.mjs', 'commitmentReadback', 'createBuyerChainReadback',
      'createCoordinateStore', 'createLocalPurchaseAccount', 'createProtocolPurchases', 'createPurchaseChallenges',
      'createPurchaseOperations', 'createPurchaseService', 'createSellerHttpsConnector', 'createSellerSr2AgreementAnchor',
      'export const * = options => built(\'*\', client.*(options), options);', 'factories', 'module',
      'native-agreement-payment-consumer.mjs', 'protocol-purchases.mjs', 'seller-https-connector.mjs',
      'seller-sr2-agreement-consumer.mjs', 'sellerConnector'],
    preloads: []},
  // It observes two exports of the client as buyer-adapter.mjs imports it, in start tests only.
  'test/helpers/start-client.mjs': {replaces: "two exports of the client as buyer-adapter.mjs imports it, for start tests",
    names: ['*?double=adapter', '/buyer/src/buyer-adapter.mjs', '?double=', '@kynesyslabs/dacs-client', 'adapter', 'module'],
    preloads: []},
  // It keeps the parts that buyer-adapter.mjs hands to one function of the purchase server. The real function runs.
  'test/helpers/start-resume-parts.mjs': {replaces: 'nothing: it notes the parts and the calls of the start resume',
    names: ['*?observe=start-resume', './start-resume.mjs', '/buyer/src/buyer-adapter.mjs', '?observe=', 'module', 'start-resume'], preloads: []},
  // It runs alone in a process that purchase-tools-run.mjs starts.
  'test/helpers/purchase-tools-child.mjs': {replaces: "the store seam of a held copy of the client by the installed client's own, and the activation module for one adapter",
    names: ['../../src/buyer-adapter.mjs?held', '../fixtures/activation-held.mjs', './activation.mjs', './seams/purchase-store-not-wired.mjs',
      '@kynesyslabs/dacs-client', 'src/index.mjs'], preloads: []},
  'test/helpers/purchase-tools-run.mjs': {replaces: 'nothing itself: it starts the purchase tools child with the activation hook',
    names: [], preloads: ['./activation-hook.mjs']},
  // It wraps the transport owner to note or fail its close. The client's own checks get the real owner.
  'test/helpers/owner-close-hook.mjs': {replaces: 'the transport owner by a wrapper around it, in four modules that the purchase runtime imports',
    names: ['*?ownerHook=dacs-client', '*?ownerHook=enrollment', '*?ownerHook=node-wallet', '*?ownerHook=step-wallet',
      './enrollment-source.mjs', './step-wallet.mjs', '/buyer/src/runtime.mjs', '?ownerHook=', '@kynesyslabs/dacs-client',
      '@kynesyslabs/dacs-client/node-wallet', 'dacs-client', 'enrollment', 'module', 'node-wallet', 'step-wallet'], preloads: []},
  // It keeps the real payment driver that buyer-adapter.mjs builds without changing arguments, results or errors.
  'test/helpers/pay-driver-hook.mjs': {replaces: 'nothing: it notes the payment driver and ports that buyer-adapter.mjs builds',
    names: ['../../src/buyer-adapter.mjs', '../fixtures/pay-driver.mjs', './engine-pay.mjs'], preloads: []},
  // It keeps the parts that the purchase factory makes. The real functions run, with a wrapper around one where a test gives it.
  'test/helpers/factory-parts.mjs': {replaces: 'nothing by itself: it notes ten functions of eight modules as runtime.mjs imports them',
    names: ['./approval-guard.mjs', './authority-sources.mjs', './buyer-adapter.mjs', './composition-close.mjs', './enrollment-source.mjs', './page.mjs',
      './seller-client.mjs', './wallet-seam.mjs', '/buyer/src/runtime.mjs'], preloads: []},
  // It runs alone in a process that install-archive.test.mjs starts.
  'test/helpers/seller-held-entry.mjs': {replaces: "one function of the client's seller connector, and one text of its protocol code when the caller names a cut",
    names: ['* holds the replaced text once', 'dacs/*'], preloads: []},
  'test/helpers/scenario-fixture.mjs': {replaces: 'nothing itself: it starts children with the activation hook and the client hold hook',
    names: [], preloads: ['./activation-hook.mjs', './client-hold-hook.mjs']},
  // A person runs it. No test run starts it.
  'test/live/testnet-purchase.mjs': {replaces: 'nothing itself: it starts the plugin with the activation hook',
    names: [], preloads: ['../helpers/activation-hook.mjs']},
  'test/buyer/live-run-inputs.test.mjs': {replaces: 'nothing: it reads the options that the script above gives its child', names: [], preloads: []},
  'test/installed/store-floor.test.mjs': {replaces: 'nothing: it lists the modules that are asked for', names: [], preloads: []},
  'test/installed/install-archive.test.mjs': {replaces: 'nothing itself: it starts a child with the client hold hook',
    names: [], preloads: ['../helpers/client-hold-hook.mjs']},
  // It wraps one export of five modules that server.mjs imports and re-exports
  // the real module around it. For ./listing.mjs it can only throw.
  'test/buyer/pty-child.test.mjs': {replaces: 'one observed function in each of five modules of server.mjs',
    names: ['./listing.mjs', '/', '/src/server.mjs', '?observe=', 'buyer-adapter.mjs', 'chain-reader.mjs',
      'createBuyerAdapter', 'createChainReader', 'createPageApproval', 'createPurchaseRuntime', 'import', 'module', 'page.mjs',
      'registerDiscoveryTools', 'runtime.mjs', 'tools-discovery.mjs'],
    preloads: ['../helpers/activation-hook.mjs', '../helpers/client-hold-hook.mjs', '../helpers/held-switch.mjs', 'its own file']},
  // The child notes what the server loads without a wallet mode. The other preload answers one Directory search.
  'test/buyer/stdio.test.mjs': {replaces: 'nothing itself: one child lists the modules the server loads, another gets a local fetch',
    names: [], preloads: ['preload']},
  'test/buyer/handler-result.test.mjs': {replaces: 'the purchase tool factory used by the server',
    names: ['../../src/server.mjs', './buyer-adapter.mjs'], preloads: []},
  'test/helpers/no-mode-output.mjs': {replaces: 'nothing, records which modules load without a wallet mode', names: [], preloads: []},
  // It gives the shipped entry an observed module for seven of its own imports and counts permit entries in the pinned client module.
  'test/helpers/entry-observation/loader.mjs': {replaces: 'one line of the pinned client permit gate, to count entries, while observing the entry and step registration and holding the clock fixed during each wallet pass',
    names: ['../../../src/runtime.mjs', '../../../src/server.mjs', './approval-terminal.mjs', './buyer-adapter.mjs', './entry-events.mjs', './fee-ceilings.mjs', './observed-events.mjs', './observed-fees.mjs',
      './observed-mcp.mjs', './observed-runtime.mjs', './observed-stdio.mjs', './observed-step.mjs', './observed-terminal.mjs', './observed-tools.mjs', './runtime.mjs', './state.mjs', './step-wallet.mjs', './wallet/paid-approval.mjs',
      '@kynesyslabs/dacs-client', '@modelcontextprotocol/sdk/server/mcp.js', '@modelcontextprotocol/sdk/server/stdio.js', 'module', 'paid-approval is not an ES module',
      "record.state = 'inFlight';"], preloads: []},
  'test/helpers/entry-observation/entry-child.mjs': {replaces: 'nothing itself: it starts the shipped entry with the activation hook, the client hold hook, the seller hooks and the observer',
    names: [], preloads: ['../activation-hook.mjs', '../client-hold-hook.mjs', '../seller-connector-hook.mjs', '../purchase-doubles.mjs', './hook.mjs', './network.mjs']},
  // It wraps one export of nine modules that runtime.mjs imports for a purchase. The real one runs unless a test sets a change.
  'test/helpers/factory-observer.mjs': {replaces: 'one observed part in each of nine modules of the purchase factory',
    names: ['*?part=*', '../../src/runtime.mjs', './approval-guard.mjs', './authority-sources.mjs', './buyer-adapter.mjs', './page.mjs', './purchase-store.mjs', './step-wallet.mjs', './wallet-for.mjs',
      './wallet-journal.mjs', './wallet-seam.mjs', '?part=', 'buildPurchaseService', 'createApprovalGuard', 'createBuyerAdapter',
      'createKeystoreWalletActions', 'createPageApproval', 'createRecoveryReaders', 'createStdioAuthoritySources', 'createStepSessionOpener', 'createWalletFor', 'module'], preloads: []},
  // Only a child of the network record's test loads it.
  'test/helpers/pin-record-hook.mjs': {replaces: "the client's approved network record, for the buyer's two readers of it",
    names: ['../../src/admission.mjs', '../../src/guards.mjs', '../fixtures/pin-*.mjs', '@kynesyslabs/dacs/wire'], preloads: []},
  // It appends one call to two files of the wallet SDK and returns every other module as it was loaded.
  'test/buyer/key-call-probe.mjs': {replaces: "the key entries of the wallet SDK's two signing classes, to count their calls",
    names: ['/@kynesyslabs/demosdk/build/', 'Cryptography', 'Demos', 'encryption/Cryptography.js', 'utf8', 'websdk/demosclass.js'],
    preloads: []},
  'test/buyer/signer-world.mjs': {replaces: 'nothing itself: it starts a child with the activation hook and the key probe',
    names: [], preloads: ['../helpers/activation-hook.mjs', './key-call-probe.mjs']},
  'test/buyer/listing-coverage.test.mjs': {replaces: 'node:test, to record the titles two files register',
    names: ['./*?titles', 'data:text/javascript,', 'node:test'], preloads: []},
  'test/buyer/purchase-gates.test.mjs': {replaces: "the client's RPC endpoint rule, for the network name check only",
    names: ['../helpers/gate-endpoint.mjs', '/rpc-binding.mjs?rule', '@kynesyslabs/dacs-client/rpc-endpoint'], preloads: []},
  'test/helpers/keystore-sign-hook.mjs': {replaces: "one line of the installed client's signing gate, to count ordinary messages",
    names: ['./effect-boundary.mjs', './test-counts.mjs', '@kynesyslabs/dacs-client/node-wallet', 'module',
      'signature = await signer.sign(bytes, { signal });', 'utf8'], preloads: []},
  // It finds its place in the wrapper through a function, so `names` does not list the head of `stage` that it looks for.
  'test/helpers/entry-observe-hook.mjs': {replaces: "the head of `stage` in the built wrapper and the client's seller connector, both to record a call before it runs",
    names: ['../../../dist/server.js', './dacs/', './seller-https-connector.mjs', './test-counts.mjs', '?observe=send', '@kynesyslabs/dacs-client',
      'module', 'seller', 'staging', 'utf8'], preloads: []},
  // The last two preloads are copies of the signature hook and the observe hook beside another client and another wrapper. The helper that takes a
  // registration off again is handed on with that registration's name, so `preloads` does not list it.
  'test/buyer/counts-helper.test.mjs': {replaces: 'nothing itself: it starts children with the node hook, the signature hook and the observe hook',
    names: [], preloads: ['../helpers/entry-node-hook.mjs', '../helpers/keystore-sign-hook.mjs', '../helpers/entry-observe-hook.mjs',
      'keystore-sign-hook.mjs', 'entry-observe-hook.mjs']},
  'test/buyer/entry-fixture-loader.mjs': {replaces: 'nothing itself: it starts an entry with the activation, node, signature, seller and observation hooks',
    names: [], preloads: ['../helpers/activation-hook.mjs', '../helpers/entry-node-hook.mjs', '../helpers/keystore-sign-hook.mjs',
      '../helpers/seller-connector-hook.mjs', '../helpers/entry-observe-hook.mjs']},
  'test/helpers/listing-resolutions.mjs': {replaces: 'nothing: it records the modules resolved by the Listing reader', names: [], preloads: []},
  'test/buyer/entry-fixture.test.mjs': {replaces: 'nothing: it reads the order of the preloads that the loader gives', names: [], preloads: []},
  'test/buyer/fixtures/indexed-row.md': {replaces: 'nothing: a command for a person', names: [], preloads: ['tsx']},
  // It names the scanned words and starts the children below.
  [self]: {replaces: 'nothing'},
};

function* filesUnder(folder = '') {
  for (const entry of readdirSync(new URL(folder, buyer), {withFileTypes: true})) {
    if (entry.name === 'node_modules') continue;
    if (entry.isDirectory()) yield* filesUnder(folder + entry.name + '/');
    else if (entry.isFile()) yield folder + entry.name;
  }
}

/** Lists the strings inside each registerHooks call and inside the constants that call uses. */
function hookNames(text) {
  const file = ts.createSourceFile('hook.mjs', text, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
  const constants = [], calls = [], names = new Set();
  function walk(node, visit) { visit(node); ts.forEachChild(node, child => walk(child, visit)); }
  walk(file, node => {
    if (ts.isVariableDeclaration(node) && node.initializer) constants.push(node);
    if (ts.isCallExpression(node) && node.expression.getText() === 'registerHooks') calls.push(node);
  });
  // The block that declares a constant holds the statement, its list and the constant.
  const reaches = ({parent: {parent: {parent: block}}}, call) => block.pos <= call.pos && call.end <= block.end;
  function collect(node) {
    if (ts.isStringLiteralLike(node)) names.add(node.text);
    // A template is one name with a star for each value. A generated module counts by the modules it names.
    if (ts.isTemplateExpression(node)) {
      const whole = [node.head.text, ...node.templateSpans.map(span => span.literal.text)].join('*');
      if (!whole.includes('\n')) names.add(whole);
      else for (const [, name] of whole.matchAll(/(?:from|import)\s*\(?\s*['"]([^'"*]+)['"]/g)) names.add(name);
    }
  }
  for (const call of calls) walk(call, node => {
    collect(node);
    if (!ts.isIdentifier(node)) return;
    for (const made of constants) if (made.name.getText() === node.text && reaches(made, call)) walk(made.initializer, collect);
  });
  return [...names].sort();
}

/** Lists what each --import option hands to a child: a package, or the file its constant names. */
function preloadNames(text) {
  return [...text.matchAll(/--import(?:="?\$\{|', | )(\w+)/g)].map(([, name]) => {
    const file = RegExp(`\\bconst ${name} = [^;']*'([^']*)'`).exec(text)?.[1] ?? name;
    return file || 'its own file';
  });
}

/** Imports the Listing reader in a child, with or without a helper, and returns every address it resolved. */
async function resolvedReader(replaced, helper, settings) {
  const preload = helper ? ['--import', new URL(`test/helpers/${helper}`, buyer).href] : [];
  const {stdout} = await promisify(execFile)(process.execPath, [...preload, 'test/helpers/listing-resolutions.mjs'], {
    cwd: fileURLToPath(buyer), timeout: 60_000,
    env: {PATH: process.env.PATH, NODE_ENV: 'test', ...settings, REPLACED: replaced, READER: new URL('src/listing.mjs', buyer).href},
  });
  return JSON.parse(stdout);
}

test('the protocol stand-in is gone and the Listing reader loads the real file', async t => {
  const files = [...filesUnder()], text = new Map(files.map(path => [path, readFileSync(new URL(path, buyer), 'utf8')]));
  const removed = ['protocol-stand-in', 'listing-reader-hook'].map(name => name + '.mjs');
  assert.deepEqual(files.filter(path => [...removed, 'listing-owed.json'].includes(path.split('/').at(-1))), []);
  for (const path of ['test/buyer/owed', 'src/protocol.mjs']) assert.equal(existsSync(new URL(path, buyer)), false, path);
  for (const [path, body] of text) for (const name of removed) assert.ok(!body.includes(name), `${path} names ${name}`);

  assert.deepEqual(files.filter(path => hookWords.test(text.get(path))).sort(), Object.keys(allowed).sort());
  for (const name of ['package.json', '../package.json']) {
    assert.equal(Object.hasOwn(JSON.parse(readFileSync(new URL(name, buyer), 'utf8')), 'imports'), false, name);
  }
  for (const [path, {names, preloads}] of Object.entries(allowed)) {
    if (path === self) continue;
    assert.deepEqual(path.endsWith('.md') ? [] : hookNames(text.get(path)), names, path);
    assert.deepEqual(preloadNames(text.get(path)), preloads, path);
    const reader = names.filter(name => /(?:^|\/)(?:listing|protocol|protocol-contract)\.mjs$/.test(name));
    assert.deepEqual(reader, path === 'test/buyer/pty-child.test.mjs' ? ['./listing.mjs'] : [], path);
  }
  const refusal = /if \(specifier === '\.\/listing\.mjs' && state\.block\) \{ record\('import'\); throw state\.block; \}/;
  assert.match(text.get('test/buyer/pty-child.test.mjs'), refusal);

  const dir = mkdtempSync(join(tmpdir(), 'reader-hooks-'));
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  const held = join(dir, 'held.mjs'), client = fileURLToPath(new URL('node_modules/@kynesyslabs/dacs-client/', buyer));
  writeFileSync(held, "export const PURCHASE_ADMISSION = 'held';\n");
  const url = name => new URL(name, buyer).href;
  const activation = url('src/activation.mjs'), shipped = join(client, 'src/dacs/purchase-admission-state.mjs');
  const [plain, ...hooked] = await Promise.all([
    resolvedReader(activation),
    ...['held', 'testnet-tp1'].map(value => resolvedReader(activation, 'activation-hook.mjs', {DACS_TEST_ACTIVATION_FIXTURE: value})),
    ...[shipped, held].map(file => resolvedReader(pathToFileURL(file).href, 'client-hold-hook.mjs', {DACS_TEST_CLIENT_STATE_FILE: file})),
    resolvedReader('@kynesyslabs/dacs-client', 'fee-ceiling-hook.mjs', {DACS_TEST_FEE_CEILING_OS: '42'}),
  ]);
  // Each helper did replace its own module, so the equal readers below mean something.
  assert.equal(plain.replaced, activation);
  assert.deepEqual(hooked.map(child => child.replaced).toSpliced(2, 1), ['test/fixtures/activation-held.mjs',
    'test/fixtures/activation-testnet-tp1.mjs', 'test/fixtures/client-hold-open.mjs', 'test/fixtures/fee-ceiling-client.mjs'].map(url));
  // The switch reads as open with the shipped client and with one that is held.
  assert.deepEqual([hooked[2], hooked[3]].map(child => child.PURCHASE_ADMISSION), ['testnet-tp1', 'testnet-tp1']);
  // The fee helper replaces the client itself, which the reader imports. Without that one step in between, the addresses are the same.
  const byFee = hooked.pop(), [, , real] = plain.reader.find(([, specifier]) => specifier === '@kynesyslabs/dacs-client');
  assert.ok(byFee.reader.some(([parent, , address]) => parent === byFee.replaced && address === real));
  const direct = byFee.reader.filter(([parent]) => parent !== byFee.replaced).map(([parent, specifier, address]) => [parent, specifier, address === byFee.replaced ? real : address]);
  assert.deepEqual(direct.map(String).sort(), plain.reader.map(String).sort());
  for (const {reader} of hooked) assert.deepEqual(reader, plain.reader);
  const contract = plain.reader.filter(([parent, specifier]) => parent === url('src/listing.mjs') && /protocol/.test(specifier));
  assert.deepEqual(contract, [[url('src/listing.mjs'), './protocol-contract.mjs', url('src/protocol-contract.mjs')]]);
});
