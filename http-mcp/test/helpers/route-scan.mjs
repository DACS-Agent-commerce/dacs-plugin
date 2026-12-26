// Finds every route, asset mount and middleware that src/app.mjs and src/portal/ register, each with its full paths.
// A path or a mounted router that the scan cannot resolve is a problem, never a skip.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as client from '@kynesyslabs/dacs-client';

const root = fileURLToPath(new URL('../../', import.meta.url));
const ts = createRequire(import.meta.url)('typescript');
const APP = 'src/app.mjs', ROUTES = 'src/portal/routes.mjs';
const packages = new Map([['@kynesyslabs/dacs-client', client]]);
const METHODS = ['get', 'post', 'put', 'patch', 'delete', 'head', 'options', 'all', 'use'];
/** The path of a mount or middleware that is registered without one. */
export const NO_PATH = '(none)';

/** What each `use` child is that is no function and no static folder: `expression` is its source text up to its arguments. */
export const USE_CHILDREN = Object.freeze([
  { file: APP, expression: 'hostHeaderValidation', kind: 'middleware' },
  { file: APP, expression: 'limiter', kind: 'middleware' },
  { file: APP, expression: 'createTp1AuthorityRouter', kind: 'router', source: 'src/portal/tp1-authority.mjs' },
  { file: APP, expression: 'portalRouter', kind: 'router', source: ROUTES },
  { file: APP, expression: 'routerFactories.evidence', kind: 'router', source: 'src/portal/agreement-create-evidence.mjs' },
  { file: APP, expression: 'routerFactories.agreementCreate', kind: 'router', source: 'src/portal/agreement-create-routes.mjs' },
  { file: ROUTES, expression: 'securityHeaders', kind: 'middleware' },
  { file: ROUTES, expression: 'createStopStateRouter', kind: 'router', source: 'src/portal/stop-state.mjs' },
  { file: ROUTES, expression: 'createWalletExtensionProbeRouter', kind: 'router', source: 'src/portal/wallet-extension-probe.mjs' },
  { file: ROUTES, expression: 'createWalletRpcRouter', kind: 'router', source: 'src/portal/wallet-rpc.mjs' },
  // createApp refuses this option, so no server mounts it.
  { file: ROUTES, expression: 'offlineAgreementBroker.router', kind: 'absent' },
]);

const texts = new Map(), parsed = new Map();
/** Parses `file` with `edits` applied in memory. An edit whose text does not occur exactly once is refused. */
export function parseSource(file, edits = []) {
  if (!texts.has(file)) texts.set(file, readFileSync(join(root, file), 'utf8'));
  const mine = edits.filter(edit => edit.file === file);
  if (!mine.length && parsed.has(file)) return parsed.get(file);
  let text = texts.get(file);
  for (const { find, replace } of mine) {
    assert.equal(text.split(find).length, 2, 'edit_not_unique');
    text = text.replace(find, () => replace);
  }
  const tree = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
  if (!mine.length) parsed.set(file, tree);
  return tree;
}
/** The files that may register a route. */
export const routeFiles = () => [APP, ...readdirSync(join(root, 'src/portal'), { recursive: true }).filter(file => file.endsWith('.mjs')).map(file => 'src/portal/' + file).sort()];

const lineOf = node => { const file = node.getSourceFile(); return file.fileName + ':' + (file.getLineAndCharacterOfPosition(node.getStart()).line + 1); };
function visit(node, inspect) { inspect(node); ts.forEachChild(node, child => { visit(child, inspect); }); }
const named = (parts, name) => parts.find(part => ts.isIdentifier(part.name) && part.name.text === name);
class Unresolved extends Error {}

/** The declaration that `name` has at `node`: a constant, a function, a parameter or an import. */
function declarationOf(node, name) {
  for (let scope = node.parent; scope; scope = scope.parent) {
    const parameter = ts.isFunctionLike(scope) && named(scope.parameters, name);
    if (parameter) return parameter;
    for (const statement of scope.statements ?? []) {
      if (ts.isVariableStatement(statement)) {
        const found = named(statement.declarationList.declarations, name);
        if (found) return statement.declarationList.flags & ts.NodeFlags.Const ? found : null;
      }
      if (ts.isFunctionDeclaration(statement) && statement.name?.text === name) return statement;
      if (ts.isImportDeclaration(statement)) {
        const bindings = statement.importClause?.namedBindings;
        const found = bindings && ts.isNamedImports(bindings) && named(bindings.elements, name);
        if (found) return found;
      }
    }
  }
  return null;
}

/**
 * Returns `{ routes, assets, middleware, problems }`: each registration as `{ key, method, path, file, call, given }`, with
 * `given` the call of a local helper that gave its path and `values` its arguments; each asset mount and middleware as
 * `{ file, path }`; and one line for each problem. `edits` change the source in memory.
 */
export function scanRoutes({ edits = [], children = USE_CHILDREN } = {}) {
  const files = routeFiles(), problems = new Set(), used = new Set(), found = [], routers = new Map();
  const tree = file => parseSource(file, edits);

  /** Every path that `node` can be, as `{ path, given }`. */
  function paths(node, bound = new Map(), open = new Set()) {
    if (ts.isStringLiteralLike(node)) return [{ path: node.text }];
    if (ts.isTemplateExpression(node)) {
      return node.templateSpans.reduce((starts, span) => starts.flatMap(start => paths(span.expression, bound, open)
        .map(part => ({ path: start.path + part.path + span.literal.text, given: part.given ?? start.given }))), [{ path: node.head.text }]);
    }
    if (ts.isArrayLiteralExpression(node)) return node.elements.flatMap(item => paths(item, bound, open));
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) && node.expression.name.text === 'map') {
      const [each] = node.arguments;
      if (ts.isArrowFunction(each) && !ts.isBlock(each.body) && ts.isIdentifier(each.parameters[0]?.name)) {
        return paths(node.expression.expression, bound, open).flatMap(item => paths(each.body, new Map([...bound, [each.parameters[0], item]]), open));
      }
    }
    if (!ts.isIdentifier(node)) throw new Unresolved();
    const declared = declarationOf(node, node.text);
    if (bound.has(declared)) return [bound.get(declared)];
    if (!declared || open.has(declared)) throw new Unresolved();
    const inside = new Set([...open, declared]);
    if (ts.isVariableDeclaration(declared) && declared.initializer) return paths(declared.initializer, bound, inside);
    if (ts.isImportSpecifier(declared)) return imported(declared, inside);
    if (ts.isParameter(declared)) return handed(declared, inside);
    throw new Unresolved();
  }
  function imported(specifier, open) {
    const from = specifier.parent.parent.parent.moduleSpecifier.text, name = (specifier.propertyName ?? specifier.name).text;
    if (!from.startsWith('.')) {
      const value = packages.get(from)?.[name];
      if (typeof value !== 'string') throw new Unresolved();
      return [{ path: value }];
    }
    const file = join(specifier.getSourceFile().fileName, '..', from);
    for (const statement of tree(file).statements) {
      const constant = ts.isVariableStatement(statement) && named(statement.declarationList.declarations, name);
      if (constant?.initializer) return paths(constant.initializer, new Map(), open);
    }
    throw new Unresolved();
  }
  /** What the calls of a function of the same file give its parameter. The function may only be called by its name. */
  function handed(parameter, open) {
    const owner = parameter.parent, index = owner.parameters.indexOf(parameter), values = [];
    if (!ts.isFunctionDeclaration(owner) || !owner.name) throw new Unresolved();
    visit(owner.getSourceFile(), node => {
      if (!ts.isIdentifier(node) || node.text !== owner.name.text || node === owner.name) return;
      // The name of a member is no use of the function.
      if ((ts.isPropertyAccessExpression(node.parent) || ts.isPropertyAssignment(node.parent)) && node.parent.name === node) return;
      if (declarationOf(node, node.text) !== owner) return;
      const call = node.parent;
      if (!ts.isCallExpression(call) || call.expression !== node || !call.arguments[index]) throw new Unresolved();
      values.push(...paths(call.arguments[index], new Map(), open).map(item => ({ path: item.path, given: call })));
    });
    if (!values.length) throw new Unresolved();
    return values;
  }

  for (const file of files) {
    const receivers = new Set();
    visit(tree(file), node => {
      if (!ts.isIdentifier(node.name ?? node) || !node.name) return;
      const made = ts.isVariableDeclaration(node) && ['express()', 'express.Router()'].includes(node.initializer?.getText());
      if (made || (ts.isParameter(node) && ['app', 'router'].includes(node.name.text))) receivers.add(node.name.text);
    });
    visit(tree(file), node => {
      if (!ts.isCallExpression(node) || !ts.isPropertyAccessExpression(node.expression)) return;
      let { expression: receiver, name } = node.expression;
      let first = node.arguments[0];
      // Chained handlers take their path from route(), even for the second and later methods.
      while (ts.isCallExpression(receiver) && ts.isPropertyAccessExpression(receiver.expression) && METHODS.includes(receiver.expression.name.text)) {
        receiver = receiver.expression.expression;
      }
      if (ts.isCallExpression(receiver) && ts.isPropertyAccessExpression(receiver.expression) && receiver.expression.name.text === 'route') {
        first = receiver.arguments[0];
        receiver = receiver.expression.expression;
      }
      if (!ts.isIdentifier(receiver) || !receivers.has(receiver.text) || !METHODS.includes(name.text)) return;
      const method = name.text.toUpperCase(), child = node.arguments.at(-1), pathless = name.text === 'use' && node.arguments.length === 1;
      let at;
      try { at = pathless ? [{ path: '' }] : paths(first); } catch (error) {
        if (!(error instanceof Unresolved)) throw error;
        problems.add('unresolved-path:' + lineOf(first));
        return;
      }
      if (name.text !== 'use') found.push(...at.map(item => ({ kind: 'route', method, file, call: node, ...item })));
      else mounted(file, node, child, at);
    });
  }
  function mounted(file, call, child, at) {
    const bare = ts.isParenthesizedExpression(child) ? child.expression : child, text = (ts.isCallExpression(bare) ? bare.expression : bare).getText();
    const add = kind => found.push(...at.map(({ path }) => ({ kind, method: 'USE', file, call, path })));
    if (ts.isCallExpression(bare) && ['express.static', 'intentHookedAssets'].includes(text)) return add('asset');
    if (ts.isArrowFunction(bare) || ts.isFunctionExpression(bare)) return add('middleware');
    const entry = children.find(item => item.file === file && item.expression === text);
    if (!entry) { problems.add('unresolved-mount:' + lineOf(call)); return undefined; }
    used.add(entry);
    if (entry.kind === 'middleware') return add('middleware');
    if (entry.kind === 'router') routers.set(entry.source, [...(routers.get(entry.source) ?? []), ...at.map(({ path }) => ({ file, path }))]);
    return undefined;
  }
  for (const entry of children) if (!used.has(entry)) problems.add('stale-use-child:' + entry.file + '#' + entry.expression);

  // A router's paths stand under the path it is mounted on. A file that no entry names keeps its paths as they are.
  found.sort((a, b) => a.file.localeCompare(b.file) || a.call.end - b.call.end);
  const under = file => routers.get(file)?.flatMap(({ file: from, path }) => under(from).map(start => start + path)) ?? [''];
  const all = found.flatMap(({ path, ...item }) => under(item.file).map(start => ({ ...item, path: start + path || NO_PATH }))).map(item => ({ ...item, key: item.method + ' ' + item.path }));
  const of = kind => all.filter(item => item.kind === kind);
  return { routes: of('route'), assets: of('asset'), middleware: of('middleware'), problems: [...problems] };
}
