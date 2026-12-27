// Follows logger bindings from createLogger in server, command and browser source, whatever their local name.
// Outside the bundled runtime chunks, also check literal level calls on other receivers.
// This fallback does not resolve detached methods or computed levels on untracked objects.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { LOG_CODE_EVENTS, LOG_EVENT_FIELDS, LOG_NESTED_FIELDS } from '../../src/util/log-scrub.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));
const require = createRequire(import.meta.url), ts = require('typescript');
const LOG = 'src/util/log.mjs', OAUTH = 'src/auth/authorization-server.mjs', RECOVERY = 'src/sdk/purchase-recovery.mjs';
const LEVELS = ['debug', 'info', 'warn', 'error'];

/** Calls whose event or fields are not literals, each with the keys it logs. They are written out here, so a new key needs a row. */
export const DYNAMIC_LOG_CALLS = Object.freeze([
  { file: 'src/util/purchase-step-log.mjs', event: 'purchase_step',
    keys: 'purchaseId jobId timestampMs step phase durationMs action artifactKind stage status fromStage fromStatus count lastTimestampMs'.split(' ') },
  { file: RECOVERY, event: 'purchase_recovery_readback', keys: ['operationId', 'state', 'outcome'] },
  { file: RECOVERY, expression: 'error.code', keys: LOG_CODE_EVENTS.keys },
]);
/** Handoffs of a logger to a function that the source does not name directly. */
export const LOGGER_HANDOFFS = Object.freeze([
  { file: 'src/app.mjs', expression: 'routerFactories.portal(routeInputs.portal)', to: ['src/portal/routes.mjs', 'createPortalRouter'] },
  { file: 'src/app.mjs', expression: 'routerFactories.agreementCreate(routeInputs.agreementCreate)', to: ['src/portal/agreement-create-routes.mjs', 'createAgreementCreateRouter'] },
  { file: 'scripts/off-surface.mjs', expression: "createApp({ config, logger: createLogger({ level: 'error', sink: () => {} }) })", to: ['src/app.mjs', 'createApp'] },
  { file: 'src/sdk/enabled-bin-startup.mjs', expression: 'createApp({ config, preparedOwner, recorderNamespace, logger, fetchImpl, tp1Relay: null })', to: ['src/app.mjs', 'createApp'] },
  { file: 'src/sdk/switch-on.mjs', expression: 'createPurchaseService({ ...shared, ops: preparingOps({ accountId, wallet, key }), chain: sessionChain, admission, verifier, protocol, stopped, feeCeilingOs })', package: '@kynesyslabs/dacs-client' },
  { file: 'src/sdk/switch-on.mjs', expression: 'createPurchaseService({ ...shared, ...stores, ...atStartup, stopped, feeCeilingOs })', package: '@kynesyslabs/dacs-client' },
  { file: 'src/sdk/switch-on.mjs', expression: 'createPurchaseService({ ...shared, ...options, verifier: atStartup.verifier, protocol })', package: '@kynesyslabs/dacs-client' },
  { file: 'src/app.mjs', expression: 'routerFactories.evidence({ delivery, journal, readPurchase, accounts, recorder, stopGuard, logger, now, readRetirementNonce })', to: ['src/portal/agreement-create-evidence.mjs', 'createAgreementCreateEvidenceRouter'] },
  { file: 'src/sdk/switch-on.mjs', expression: 'paymentCloseFactory({ db, accounts, recovery: rows, binding: currentBindingDigest, signedLane, now, log: logger })', to: ['src/wallet/signed-relay-admission.mjs', 'createPaymentClose'] },
  // The routers' inputs are returned for tests; no source file reads them back.
  { file: 'src/app.mjs', returned: 'services.switchOn.routeInputs', unread: 'routeInputs' },
]);
/** The installed package calls checked against the same field table as the server. */
export const PACKAGE_EVENTS = Object.freeze({
  '@kynesyslabs/dacs-client': ['buyer_funds_read_failed', 'payment_close_unresolved', 'delivery_deadline_purchase_check_failed', 'delivery_deadline_sweep_failed'],
});
/** An OAuth error line carries the provider's event name in place of its own. */
export const LINE_EVENT_ALIASES = Object.freeze({ 'grant.error': 'oauth_error', 'authorization.error': 'oauth_error', server_error: 'oauth_error' });

const modules = dir => readdirSync(join(root, dir), { recursive: true }).filter(file => /\.m?js$/.test(file)).map(file => dir + '/' + file).sort();

const parsed = new Map();
/** Applies edits in memory. An edit whose text does not occur exactly once is refused. */
function program(edits) {
  const texts = new Map(['src', 'bin', 'scripts', 'public'].flatMap(modules).map(file => [file, readFileSync(join(root, file), 'utf8')]));
  for (const { file, find, replace } of edits) {
    assert.equal(texts.get(file)?.split(find).length, 2, 'edit_not_unique');
    texts.set(file, texts.get(file).replace(find, () => replace));
  }
  const options = { allowJs: true, noLib: true, types: [], target: ts.ScriptTarget.ESNext, module: ts.ModuleKind.ESNext, moduleResolution: ts.ModuleResolutionKind.Bundler };
  // The bundled wallet dependencies are available for import resolution.
  const names = [...texts.keys()].filter(file => !file.startsWith('public/portal/embedded-wallet/runtime-chunks/'));
  const built = ts.createProgram(names, options, {
    getSourceFile(name, target) {
      if (!texts.has(name)) return undefined;
      const text = texts.get(name);
      if (parsed.get(name)?.text !== text) parsed.set(name, ts.createSourceFile(name, text, target, true, ts.ScriptKind.JS));
      return parsed.get(name);
    },
    // Only relative modules are followed; a package function stays unresolved.
    resolveModuleNames: (specifiers, from) => specifiers.map(specifier => {
      const file = join(dirname(from), specifier);
      return specifier.startsWith('.') && texts.has(file) ? { resolvedFileName: file, extension: file.endsWith('.js') ? '.js' : '.mjs' } : undefined;
    }),
    fileExists: name => texts.has(name), readFile: name => texts.get(name), writeFile() {}, getCurrentDirectory: () => '',
    getCanonicalFileName: name => name, getDefaultLibFileName: () => 'lib.d.ts', getNewLine: () => '\n', useCaseSensitiveFileNames: () => true,
  });
  return { checker: built.getTypeChecker(), files: names.map(name => built.getSourceFile(name)) };
}

function visit(node, inspect) { inspect(node); ts.forEachChild(node, child => { visit(child, inspect); }); }
const keyOf = name => name && (ts.isIdentifier(name) || ts.isStringLiteral(name)) ? name.text : null;

/** Returns the keys found for each event, and one line for each problem. */
export function scanLogCalls({ edits = [], fields = LOG_EVENT_FIELDS, calls = DYNAMIC_LOG_CALLS, handoffs = LOGGER_HANDOFFS, aliases = LINE_EVENT_ALIASES, packageEvents = PACKAGE_EVENTS, packageRoot = join(root, 'node_modules') } = {}) {
  const { checker, files } = program(edits);
  const found = new Map(), problems = new Set(), usedCalls = new Set(), usedHandoffs = new Set(), literals = new Map();
  const report = (node, reason) => {
    const file = node.getSourceFile();
    problems.add('log-call:' + file.fileName + ':' + (file.getLineAndCharacterOfPosition(node.getStart()).line + 1) + '#' + reason);
  };
  const resolved = node => {
    const symbol = ts.isShorthandPropertyAssignment(node.parent) ? checker.getShorthandAssignmentValueSymbol(node.parent) : checker.getSymbolAtLocation(node);
    return symbol && symbol.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(symbol) : symbol;
  };
  const uses = new Map();
  for (const file of files) visit(file, node => {
    if (!ts.isIdentifier(node)) return;
    const symbol = resolved(node);
    if (symbol) uses.set(symbol, [...(uses.get(symbol) ?? []), node]);
  });
  const functionOf = symbol => {
    const declaration = symbol?.valueDeclaration;
    if (declaration && ts.isFunctionDeclaration(declaration)) return declaration;
    const value = declaration && ts.isVariableDeclaration(declaration) ? declaration.initializer : null;
    return value && ts.isFunctionLike(value) ? value : null;
  };
  const exported = ([file, name]) => functionOf(checker.getSymbolAtLocation(files.find(item => item.fileName === file))?.exports.get(name));

  const checked = new Set();
  function callSite(call) {
    checked.add(call);
    const { fileName } = call.getSourceFile(), [event, body, ...rest] = call.arguments;
    const add = (name, keys) => { const row = found.get(name) ?? new Set(); found.set(name, row); for (const key of keys) row.add(key); };
    const literal = event && ts.isStringLiteralLike(event) ? event.text : null;
    const listed = calls.find(entry => entry.file === fileName && (literal === null ? entry.expression === event?.getText() : entry.event === literal));
    if (literal === null && !listed) return report(call, 'nonliteral-event');
    if (literal !== null) literals.set(literal, call);
    if (rest.length) return report(call, 'extra-argument');
    let keys = [];
    // The restart paths share a local record between their two levels.
    const local = literal === 'purchase_restart_delivery_failed' && body && ts.isIdentifier(body) && resolved(body)?.valueDeclaration;
    const record = local && ts.isVariableDeclaration(local) && (local.parent.flags & ts.NodeFlags.Const) ? local.initializer : body;
    if (record && ts.isObjectLiteralExpression(record)) {
      for (const member of record.properties) {
        if (ts.isSpreadAssignment(member)) return report(call, 'spread');
        const key = ts.isPropertyAssignment(member) || ts.isShorthandPropertyAssignment(member) ? keyOf(member.name) : null;
        if (key === null) return report(call, 'computed-key');
        keys.push(key);
      }
    } else if (body) {
      if (!listed || literal === null) return report(call, 'nonliteral-fields');
      ({ keys } = listed);
    }
    if (listed) usedCalls.add(listed);
    if (literal !== null) return add(literal, keys);
    if (String(keys) !== String(listed.keys)) report(call, 'code-event-fields');
  }

  // A place that holds a logger at `path`: [] is the logger itself, ['portal', 'logger'] an object two levels above it.
  const seen = new Map();
  function bind(name, path) {
    if (ts.isObjectBindingPattern(name)) {
      if (!path.length) return report(name, 'logger-use');
      for (const element of name.elements) {
        if (element.dotDotDotToken) bind(element.name, path);
        else if (keyOf(element.propertyName ?? element.name) === path[0]) return bind(element.name, path.slice(1));
      }
      return undefined;
    }
    if (!ts.isIdentifier(name)) return report(name, 'unresolved-binding');
    const symbol = resolved(name), key = path.join('.');
    if (seen.get(symbol)?.has(key)) return undefined;
    seen.set(symbol, (seen.get(symbol) ?? new Set()).add(key));
    for (const node of uses.get(symbol) ?? []) if (!declares(node)) use(node, path);
    return undefined;
  }
  const declares = node => {
    const { parent } = node;
    return ((ts.isVariableDeclaration(parent) || ts.isParameter(parent) || ts.isBindingElement(parent)) && (parent.name === node || parent.propertyName === node))
      || ts.isImportSpecifier(parent) || (ts.isBinaryExpression(parent) && parent.left === node && parent.operatorToken.kind === ts.SyntaxKind.EqualsToken);
  };
  const tested = ({ parent }, node) => (ts.isIfStatement(parent) && parent.expression === node) || (ts.isConditionalExpression(parent) && parent.condition === node)
    || (ts.isPrefixUnaryExpression(parent) && parent.operator === ts.SyntaxKind.ExclamationToken)
    || (ts.isBinaryExpression(parent) && parent.left === node && parent.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken);
  function use(node, path) {
    const { parent } = node;
    if (tested(node, node)) return undefined;
    if (ts.isPropertyAccessExpression(parent) && parent.expression === node) {
      const name = parent.name.text;
      if (path.length) return name === path[0] ? use(parent, path.slice(1)) : undefined;
      // The payment closer checks its required functions together before use.
      if (parent.getText() === 'log?.warn' && ts.isArrayLiteralExpression(parent.parent) && parent.getSourceFile().fileName === 'src/wallet/signed-relay-admission.mjs') {
        const list = parent.parent.parent;
        if (ts.isVariableDeclaration(list) && (uses.get(resolved(list.name)) ?? []).every(ref =>
          ref === list.name || ref.parent.parent.getText() === "functions.every(fn => typeof fn === 'function')")) return undefined;
      }
      return LEVELS.includes(name) && ts.isCallExpression(parent.parent) && parent.parent.expression === parent ? callSite(parent.parent) : report(node, 'logger-use');
    }
    return flow(node, path);
  }
  function flow(node, path) {
    const { parent } = node, fresh = ts.isCallExpression(node) || ts.isObjectLiteralExpression(node) || ts.isConditionalExpression(node);
    if (tested(node, node)) return undefined;
    if (ts.isParenthesizedExpression(parent) || ts.isConditionalExpression(parent)) return flow(parent, path);
    if (ts.isPropertyAssignment(parent) && keyOf(parent.name) !== null) return flow(parent.parent, [keyOf(parent.name), ...path]);
    if (ts.isShorthandPropertyAssignment(parent)) return flow(parent.parent, [node.text, ...path]);
    if (ts.isSpreadAssignment(parent) && path.length) return flow(parent.parent, path);
    if ((ts.isVariableDeclaration(parent) || ts.isParameter(parent) || ts.isBindingElement(parent)) && (fresh || path.length)) return bind(parent.name, path);
    if (ts.isBinaryExpression(parent) && parent.right === node && parent.operatorToken.kind === ts.SyntaxKind.EqualsToken && (fresh || path.length)) return bind(parent.left, path);
    if (ts.isPropertyAccessExpression(parent) && fresh) return use(node, path);
    if (ts.isCallExpression(parent) && parent.arguments.includes(node)) return handOff(parent, parent.arguments.indexOf(node), path);
    if ((ts.isReturnStatement(parent) || ts.isArrowFunction(parent)) && path.length) {
      const entry = handoffs.find(item => item.file === node.getSourceFile().fileName && item.returned && (path.join('.') + '.').startsWith(item.returned + '.'));
      if (entry) { usedHandoffs.add(entry); return undefined; }
      return report(node, 'unresolved-binding');
    }
    return report(node, 'logger-use');
  }
  function handOff(call, index, path) {
    const callee = call.expression.getText();
    if (callee === 'Object.freeze') return flow(call, path);
    if (callee === 'Object.hasOwn' && path.length) return undefined;
    const entry = handoffs.find(item => item.file === call.getSourceFile().fileName && item.expression === call.getText());
    if (entry) usedHandoffs.add(entry);
    if (entry?.package) return undefined;
    const target = entry ? exported(entry.to) : ts.isIdentifier(call.expression) ? functionOf(resolved(call.expression)) : null;
    if (!target || target.parameters.some(parameter => parameter.dotDotDotToken)) return report(call, 'unresolved-binding');
    return target.parameters[index] ? bind(target.parameters[index].name, path) : undefined;
  }

  const factory = checker.getSymbolAtLocation(files.find(file => file.fileName === LOG)).exports;
  assert.deepEqual([...factory.keys()], ['createLogger']);
  const factories = [factory.get('createLogger')], factoryNames = new Set();
  // The offline script loads the selected package's modules relative to its root.
  visit(files.find(file => file.fileName === 'scripts/off-surface.mjs'), node => {
    if (!ts.isCallExpression(node) || node.expression.getText() !== 'load' || node.arguments[0]?.text !== LOG) return;
    const declaration = node.parent.parent;
    if (!ts.isAwaitExpression(node.parent) || !ts.isVariableDeclaration(declaration) || !ts.isObjectBindingPattern(declaration.name)) return report(node, 'unresolved-binding');
    for (const entry of declaration.name.elements) {
      if (keyOf(entry.propertyName ?? entry.name) !== 'createLogger' || !ts.isIdentifier(entry.name)) report(entry, 'unresolved-binding');
      else {
        factoryNames.add(entry.name);
        factories.push(resolved(entry.name));
      }
    }
  });
  for (const symbol of factories) for (const node of uses.get(symbol) ?? []) {
    if (ts.isImportSpecifier(node.parent) || ts.isFunctionDeclaration(node.parent) || factoryNames.has(node)) continue;
    if (ts.isCallExpression(node.parent) && node.parent.expression === node) flow(node.parent, []);
    else report(node, 'unresolved-binding');
  }
  for (const file of files) visit(file, node => {
    if (ts.isNamespaceImport(node) && resolved(node.name)?.exports === factory) report(node, 'unresolved-binding');
    if (ts.isCallExpression(node) && !checked.has(node)) {
      const method = node.expression;
      const name = ts.isPropertyAccessExpression(method) ? method.name.text
        : ts.isElementAccessExpression(method) && ts.isStringLiteralLike(method.argumentExpression) ? method.argumentExpression.text : null;
      if (LEVELS.includes(name) && method.expression.getText() !== 'console') report(node, 'unresolved-logger');
    }
    for (const { unread } of handoffs) if (unread && ts.isPropertyAccessExpression(node) && node.name.text === unread) report(node, 'returned-logger-read');
  });

  for (const [name, events] of Object.entries(packageEvents)) {
    const dir = join(packageRoot, name, 'src'), logged = new Set();
    for (const file of readdirSync(dir, { recursive: true }).filter(item => item.endsWith('.mjs'))) {
      const text = readFileSync(join(dir, file), 'utf8');
      if (!text.includes('logger')) continue;
      visit(ts.createSourceFile(name + '/' + file, text, ts.ScriptTarget.ESNext, true), node => {
        if (!ts.isCallExpression(node) || !ts.isPropertyAccessExpression(node.expression)) return;
        const method = node.expression, receiver = method.expression;
        const target = ts.isPropertyAccessExpression(receiver) ? receiver.name : receiver;
        if (!ts.isIdentifier(target) || target.text !== 'logger' || !LEVELS.includes(method.name.text)) return;
        const event = node.arguments[0];
        logged.add(event && ts.isStringLiteralLike(event) ? event.text : '(computed)');
        callSite(node);
      });
    }
    for (const event of new Set([...logged, ...events])) {
      if (!logged.has(event) || !events.includes(event)) problems.add('log-call:' + name + '#' + event);
    }
  }
  for (const [event, keys] of found) {
    for (const key of keys) if (!fields[event]?.includes(key)) problems.add('log:' + event + '#' + key);
    if (!fields[event]) problems.add('log:' + event);
  }
  for (const [event, keys] of Object.entries(fields)) for (const key of keys.length ? keys : [null]) {
    if (key === null ? !found.has(event) : !found.get(event)?.has(key)) problems.add('log:' + event + (key ? '#' + key : '') + ' has no call');
    if (['at', 'level'].includes(key)) problems.add('reserved:' + event + '#' + key);
  }
  for (const entry of calls) if (!usedCalls.has(entry)) problems.add('stale-log-call:' + entry.file + '#' + (entry.event ?? entry.expression));
  for (const entry of handoffs) if (!usedHandoffs.has(entry)) problems.add('stale-logger-handoff:' + entry.file + '#' + (entry.expression ?? entry.returned));
  staticNames();
  function staticNames() {
    const oauth = files.find(file => file.fileName === OAUTH), recovery = files.find(file => file.fileName === RECOVERY);
    visit(oauth, node => {
      if (ts.isForOfStatement(node) && ts.isArrayLiteralExpression(node.expression) && node.statement.getText().includes("'oauth_error'")) {
        const names = node.expression.elements.map(item => item.text);
        if (String(names.sort()) !== String(Object.keys(aliases).sort())) report(node, 'provider-event');
      }
    });
    for (const [event, call] of literals) if (Object.hasOwn(aliases, event)) report(call, 'alias-collision');
    visit(recovery, node => {
      const name = ts.isCallExpression(node) && node.expression.getText() === 'fail' ? node.arguments[0] : ts.isNewExpression(node) && node.expression.getText() === 'OperationError' ? node.arguments[0] : null;
      if (name && ts.isStringLiteral(name) && !LOG_CODE_EVENTS.codes.test(name.text)) report(node, 'code-event');
      if (ts.isPropertyAssignment(node) && node.name.getText() === 'outcome') {
        const keys = node.initializer.properties.map(member => member.name.text);
        if (String(keys) !== String(LOG_NESTED_FIELDS['purchase_recovery_readback.outcome'])) report(node, 'nested-fields');
      }
    });
  }
  return { found, problems: [...problems].sort() };
}

/** Matches a written line to its row in the field table and checks its members. Returns the row's event. */
export function checkLine(text, { aliases = LINE_EVENT_ALIASES, canary = null } = {}) {
  assert.doesNotMatch(text, /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u, 'log-line:raw-character');
  const { at, level, event, ...members } = JSON.parse(text);
  assert.ok(Number.isFinite(Date.parse(at)) && LEVELS.includes(level) && typeof event === 'string', 'log-line:head');
  const row = Object.hasOwn(LOG_EVENT_FIELDS, event) ? event : aliases[event] ?? (LOG_CODE_EVENTS.codes.test(event) ? 'code' : null);
  assert.ok(row, 'log-line:no-row:' + event);
  const keys = row === 'code' ? LOG_CODE_EVENTS.keys : LOG_EVENT_FIELDS[row].map(key =>
    key === 'code' ? 'cause' : row === 'tp1_startup_binding_refused' && key === 'cause' ? 'startupCause' : key);
  for (const key of Object.keys(members)) assert.ok(keys.includes(key), 'log-line:undeclared-member:' + row + '#' + key);
  if (canary) assert.ok(!event.includes(canary), 'log-line:event');
  return row;
}
