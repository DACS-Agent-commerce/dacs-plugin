import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import ts from 'typescript';
import { checkThinPlugin } from '../../stdio-mcp/scripts/check-thin-plugin.mjs';
import { REPO_ROOT } from '../lib/gate-fixtures.mjs';
import { HTTP_CONFIG, STDIO_CONFIG } from '../lib/import-check-fixtures.mjs';

const HTTP_ROOT = path.join(REPO_ROOT, 'http-mcp');
const SERVER = 'src/mcp/server.mjs';
const NAME_ARGUMENT = new Map([['registerTool', 0], ['registerAppTool', 1], ['register', 0]]);
const readConfig = (file) => JSON.parse(readFileSync(path.join(REPO_ROOT, file), 'utf8'));

/** The text of every script under http-mcp/src, by its path from http-mcp. */
function readSources() {
  const files = readdirSync(path.join(HTTP_ROOT, 'src'), { recursive: true }).filter((file) => /\.(?:mjs|js|ts)$/.test(file));
  return new Map(files.map((file) => [path.posix.join('src', file), readFileSync(path.join(HTTP_ROOT, 'src', file), 'utf8')]));
}

/** Every tool registered in `sources` as "file:name", found without the checker's own scanner. Fails on a name it cannot read. */
function registeredTools(sources) {
  const found = [];
  for (const [file, text] of sources) {
    const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
    const visit = (node) => {
      if (ts.isCallExpression(node)) {
        const callee = ts.isPropertyAccessExpression(node.expression) ? node.expression.name : node.expression;
        const position = NAME_ARGUMENT.get(callee.getText(source));
        if (position !== undefined) {
          const name = node.arguments[position];
          const line = source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1;
          assert.ok(name && ts.isStringLiteralLike(name), `${file}:${line} registers a tool without a literal name`);
          found.push(`${file}:${name.text}`);
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
  }
  return found.sort();
}

function assertInventory(config, sources) {
  assert.deepEqual(Object.keys(config).sort(), ['dependencyRoots', 'entries', 'forbiddenDirs', 'registrationCalls', 'scanOnlyRoots']);
  assert.deepEqual(config.dependencyRoots, [{ path: '.' }]);
  assert.deepEqual(config.forbiddenDirs, ['src/dacs/', 'src/devnet-demo/']);
  assert.deepEqual(config.registrationCalls, [{ callee: 'registerAppTool', nameArg: 1 }]);
  assert.deepEqual(config.scanOnlyRoots, ['src/app.mjs']);
  // An entry is only its name and one module, so none can carry a mark that excuses a finding.
  assert.deepEqual(config.entries, config.entries.map(({ name, modules: [{ file }] }) => ({ name, modules: [{ file, registration: name }] })));
  assert.deepEqual(config.entries.map(({ name, modules: [{ file }] }) => `${file}:${name}`).sort(), registeredTools(sources));
}

/** The checker's report on http-mcp with stdio's primitives, the config the import-check command writes. */
const check = (changes = {}) => checkThinPlugin(HTTP_ROOT, { ...readConfig(HTTP_CONFIG), primitives: readConfig(STDIO_CONFIG).primitives, ...changes });
const details = (report, rule) => [...report.violations, ...report.unverifiable].filter((row) => row.rule === rule).map((row) => row.detail);

test('http-mcp config: every configured registration exists in its module and every registerTool or registerAppTool call under src is configured (13 tools in three modules); app.mjs is scan-only; dependency roots use the object form; forbidden directories are src/dacs/ and src/devnet-demo/; no primitives are copied', () => {
  const config = readConfig(HTTP_CONFIG);
  assertInventory(config, readSources());
  assert.equal(new Set(config.entries.map(({ name }) => name)).size, 13);
  assert.deepEqual([...new Set(config.entries.map(({ modules: [{ file }] }) => file))].sort(), ['src/mcp/payment-search.mjs', SERVER, 'src/mcp/showcase-start.mjs']);
});

test('the http-mcp inventory check fails for an unlisted tool, a dropped entry, a dropped registerAppTool selector, a copied primitives list and a tool name that is not a literal', () => {
  const config = readConfig(HTTP_CONFIG);
  const sources = readSources();
  const adding = (line) => new Map(sources).set(SERVER, `${sources.get(SERVER)}\n${line}\n`);
  const cases = [
    [config, adding("server.registerTool('extra_tool', {});"), /extra_tool/],
    [config, adding("registerAppTool(server, 'extra_app_tool', {});"), /extra_app_tool/],
    [{ ...config, entries: config.entries.filter(({ name }) => name !== 'get_profile') }, sources, /get_profile/],
    [{ ...config, registrationCalls: [] }, sources, /registerAppTool/],
    [{ ...config, primitives: readConfig(STDIO_CONFIG).primitives }, sources, /primitives/],
    [config, adding('server.registerTool(name, {});'), /src\/mcp\/server\.mjs:\d+ registers a tool without a literal name/],
    [config, adding('registerAppTool(server);'), /src\/mcp\/server\.mjs:\d+ registers a tool without a literal name/],
  ];
  for (const [changed, files, message] of cases) assert.throws(() => assertInventory(changed, files), { name: 'AssertionError', message });
});

test("the checker accepts the http-mcp config with stdio's primitives, finds all thirteen tools and scans app.mjs, and refuses a missing scan-only root", () => {
  const report = check();
  assert.deepEqual(details(report, 'invalid-config'), []);
  assert.deepEqual(details(report, 'missing-handler-registration'), []);
  assert.deepEqual(details(report, 'nonliteral-registration-name'), []);
  assert.equal(report.entries.length, 13);
  assert.ok(report.modules.includes('src/app.mjs'));
  assert.ok(!check({ scanOnlyRoots: undefined }).modules.includes('src/app.mjs'));
  assert.deepEqual(details(check({ registrationCalls: undefined }), 'missing-handler-registration'), ['search_agents:search_agents', 'get_listing:get_listing']);

  const refused = check({ scanOnlyRoots: ['src/absent.mjs'] });
  assert.equal(refused.exitCode, 2);
  assert.deepEqual(details(refused, 'invalid-config'), ['scanOnlyRoots:"src/absent.mjs"']);
  assert.deepEqual(refused.modules, []);
});
