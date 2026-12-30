import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { createWorld } from '../../http-mcp/test/helpers/effect-boundary-doubles.mjs';
import { makeTempDir, REPO_ROOT } from '../lib/gate-fixtures.mjs';

const ALLOWLIST = [
  'http-mcp/public/portal/embedded-wallet/effect-boundary.mjs',
  'http-mcp/public/portal/embedded-wallet/effect-records.mjs',
  'http-mcp/test/',
  'test/ci/effect-boundary-unwired.test.mjs',
  'PROVENANCE.md', // Manifest rows describe files; they do not wire runtime imports.
];
// The signer and transmitter both re-read authority and stop at the effect tail.
// Require their exact imports and keep checking the rest of each adapter.
const ADAPTER_IMPORTS = new Map([
  ['http-mcp/public/portal/embedded-wallet/effect-transport.mjs', [
    "import { ebTransmit } from './effect-boundary.mjs';",
  ]],
  ['http-mcp/public/portal/embedded-wallet/inner-signer.mjs', [
    "import { checkKeyNow, ebSign } from './effect-boundary.mjs';",
  ]],
  ['http-mcp/public/portal/embedded-wallet/session-boundary.mjs', [
    "import { createDurableEffectBoundary, createDurableRecordStore } from './effect-records.mjs';",
    "import { ebTransmit, passHoldFor } from './effect-boundary.mjs';",
  ]],
]);
// These buyer tests name the module of the same name in the pinned client package, not the portal's.
// Require their exact lines, compared like the adapter imports.
const PINNED_CLIENT_LINES = new Map([
  ['stdio-mcp/buyer/test/buyer/barrier-pay.test.mjs', [
    "const { createEffectBoundary } = await import(new URL('./effect-boundary.mjs', nodeWalletUrl));",
  ]],
  ['stdio-mcp/buyer/test/buyer/counts-helper.test.mjs', [
    "  const installed = new URL('./effect-boundary.mjs', import.meta.resolve('@kynesyslabs/dacs-client/node-wallet')), source = readFileSync(installed, 'utf8');",
    "    writeFileSync(join(client, 'effect-boundary.mjs'), text);",
  ]],
  ['stdio-mcp/buyer/test/buyer/listing-real-protocol.test.mjs', [
    "    names: ['./effect-boundary.mjs', './test-counts.mjs', '@kynesyslabs/dacs-client/node-wallet', 'module',",
  ]],
  ['stdio-mcp/buyer/test/buyer/stop-client.test.mjs', [
    "const { createEffectBoundary } = await import(new URL('./effect-boundary.mjs', nodeWalletUrl));",
  ]],
  ['stdio-mcp/buyer/test/helpers/barrier-world.mjs', [
    "const { createEffectBoundary } = await import(new URL('./effect-boundary.mjs', nodeWalletUrl));",
  ]],
  ['stdio-mcp/buyer/test/helpers/counts-child.mjs', [
    "  const [{createEffectBoundary}, {createEffectFence}, {createEffectHistory}] = await Promise.all(['./effect-boundary.mjs', './effect-fence.mjs', './effect-history.mjs'].map(boundaryPart));",
  ]],
  ['stdio-mcp/buyer/test/helpers/keystore-sign-hook.mjs', [
    "const target = new URL('./effect-boundary.mjs', import.meta.resolve('@kynesyslabs/dacs-client/node-wallet')).href;",
  ]],
]);
const GUARD_MESSAGE = 'Only the reviewed wallet adapters may import the effect modules.';

function matchesUnwiredModule(file, source) {
  if (ALLOWLIST.some((allowed) => allowed.endsWith('/') ? file.startsWith(allowed) : file === allowed)) return false;
  return /effect-(?:boundary|records)\.mjs/.test(source);
}

function assertUnwired(files) {
  const wired = [];
  for (const { file, source } of files) {
    const expected = ADAPTER_IMPORTS.get(file) ?? PINNED_CLIENT_LINES.get(file);
    if (expected) {
      const imports = source.split(/\r?\n/).filter((line) => matchesUnwiredModule(file, line));
      assert.deepEqual(imports, expected, `${GUARD_MESSAGE}\n${file}`);
    } else if (matchesUnwiredModule(file, source)) wired.push(file);
  }
  assert.deepEqual(wired, [], `${GUARD_MESSAGE}\n${wired.join('\n')}`);
}

/** The `files` under `root` with their text, without those that are not on disk: git lists a deleted file until the deletion is staged. */
function readTracked(root, files) {
  return files.flatMap((file) => {
    try {
      return [{ file, source: readFileSync(path.join(root, file), 'utf8') }];
    } catch (error) {
      if (error.code === 'ENOENT') return [];
      throw error;
    }
  });
}

test('effect modules stay unwired in the tracked tree', () => {
  const files = execFileSync('git', ['-C', REPO_ROOT, 'ls-files', '-z'], { encoding: 'utf8' }).split('\0').filter(Boolean);
  for (const file of [...ADAPTER_IMPORTS.keys(), ...PINNED_CLIENT_LINES.keys()]) assert.ok(files.includes(file), file);
  assertUnwired(readTracked(REPO_ROOT, files));
});

test('a listed file that is not on disk is skipped, the others are still checked and any other read error fails', () => {
  const root = makeTempDir('unwired');
  writeFileSync(path.join(root, 'wired.mjs'), "import './effect-boundary.mjs';\n");
  assert.deepEqual(readTracked(root, ['deleted.mjs']), []);
  assert.throws(() => assertUnwired(readTracked(root, ['deleted.mjs', 'wired.mjs'])), /wired\.mjs/);
  assert.throws(() => readTracked(root, ['.']), { code: 'EISDIR' });
});

for (const tail of ['sign', 'send']) {
  test(`the ${tail} tail must re-read authority before invoking the primitive`, async () => {
    const world = createWorld();
    const revoke = () => {
      world.checks.readAuthority = async () => {
        throw Object.assign(new Error('authority revoked'), { code: 'authority_revoked' });
      };
    };
    const sign = (handle) => {
      if (tail === 'sign') revoke();
      return world.sign(handle);
    };
    const send = (handle, bytes) => {
      if (tail === 'send') revoke();
      return world.send(handle, bytes);
    };
    await assert.rejects(world.runPass({ sign, stages: [{ name: 'dispatch', send }] }), { code: 'authority_revoked' });
    assert.equal(world.counts.signer, tail === 'sign' ? 0 : 1);
    assert.equal(world.counts.transport, 0);
  });
}

for (const [file, imports] of ADAPTER_IMPORTS) {
  test(`${file} must have exactly the reviewed effect imports`, () => {
    const check = (lines) => assertUnwired([{ file, source: lines.join('\n') }]);
    check(imports);
    for (const line of imports) {
      assert.throws(() => check(imports.filter((entry) => entry !== line)), assert.AssertionError);
      assert.throws(() => check([...imports, line]), assert.AssertionError);
    }
    for (const name of ['effect-boundary', 'effect-records']) {
      assert.throws(() => check([...imports, `await import('./${name}.mjs');`]), assert.AssertionError);
    }
  });
}

for (const [file, expected] of PINNED_CLIENT_LINES) {
  test(`${file} must name the pinned client's module in exactly the reviewed lines`, () => {
    const check = (lines, name = file) => assertUnwired([{ file: name, source: lines.join('\n') }]);
    check(['const other = 1;', ...expected]);
    for (const [index, line] of expected.entries()) {
      assert.throws(() => check(expected.filter((entry) => entry !== line)), assert.AssertionError);
      assert.throws(() => check(expected.with(index, `${line} `)), assert.AssertionError);
      assert.throws(() => check([...expected, line]), assert.AssertionError);
    }
    for (const name of ['effect-boundary', 'effect-records']) {
      assert.throws(() => check([...expected, `const further = './${name}.mjs';`]), assert.AssertionError);
    }
    assert.throws(() => check(expected, 'stdio-mcp/buyer/test/helpers/fixture.mjs'), assert.AssertionError);
  });
}

for (const moduleName of ['effect-boundary.mjs', 'effect-records.mjs']) {
  const target = `../portal/embedded-wallet/${moduleName}`;
  const imports = [
    ['a static import', `import { effect }\nfrom '${target}';`],
    ['a side-effect import', `import '${target}';`],
    ['a dynamic import', `await import(\n"${target}?mode=page");`],
    ['a require call', `const effect = require( '${target}' );`],
    ['a named re-export', `export { effect } from '${target}';`],
    ['a star re-export', `export * from '${target}';`],
  ];
  for (const [kind, source] of imports) {
    test(`matches ${kind} of ${moduleName} in a public file and a route`, () => {
      for (const file of ['http-mcp/public/fixture.mjs', 'http-mcp/src/routes/fixture.mjs']) {
        assert.equal(matchesUnwiredModule(file, source), true, file);
      }
    });
  }

  test(`matches ${moduleName} imports at different relative depths`, () => {
    for (const prefix of ['./', '../', '../../another/path/', './nested/../']) {
      assert.equal(matchesUnwiredModule('http-mcp/src/routes/fixture.mjs', `import '${prefix}${moduleName}';`), true);
    }
  });

  test(`matches a module script source for ${moduleName}`, () => {
    const source = `<script type="module" src="/portal/embedded-wallet/${moduleName}"></script>`;
    assert.equal(matchesUnwiredModule('http-mcp/public/fixture.html', source), true);
  });

  test(`matches a plain public string reference to ${moduleName}`, () => {
    const source = `const moduleFile = '${moduleName}';`;
    assert.equal(matchesUnwiredModule('http-mcp/public/nested/fixture.js', source), true);
    assert.equal(matchesUnwiredModule('http-mcp/src/fixture.mjs', source), true);
  });

  test(`matches non-relative references to ${moduleName} in a file under http-mcp/src/`, () => {
    const forms = [
      ['an asset-list entry', `const assets = ['embedded-wallet/${moduleName}'];`],
      ['an absolute-path import', `const loaded = import('/portal/assets/embedded-wallet/${moduleName}');`],
      ['an absolute script src in a template string', `const page = \`<script type="module" src="/portal/embedded-wallet/${moduleName}"></script>\`;`],
      ['a new URL call', `const url = new URL('./embedded-wallet/${moduleName}', base);`],
      ['a package exports entry', `{ "exports": { "./wallet-effect": "./http-mcp/public/portal/embedded-wallet/${moduleName}" } }`],
    ];
    for (const [kind, source] of forms) {
      assert.equal(matchesUnwiredModule('http-mcp/src/portal/fixture.mjs', source), true, kind);
      const page = { file: 'http-mcp/src/portal/fixture.mjs', source };
      assert.throws(() => assertUnwired([page]), (error) => {
        assert.ok(error.message.includes(GUARD_MESSAGE), kind);
        assert.ok(error.message.includes(page.file), kind);
        return true;
      }, kind);
    }
  });

  test(`allows ${moduleName} imports only in the listed files and test directory`, () => {
    const source = `import '${target}';`;
    for (const file of [...ALLOWLIST.slice(0, 2), 'http-mcp/test/browser/fixture.test.mjs']) {
      assert.equal(matchesUnwiredModule(file, source), false, file);
    }
    for (const file of ['test/ci/fixture.test.mjs', 'http-mcp/tests/fixture.mjs', `${ALLOWLIST[0]}.copy`]) {
      assert.equal(matchesUnwiredModule(file, source), true, file);
    }
  });

  test(`allows ${moduleName} provenance rows only in the root manifest`, () => {
    const source = `| \`http-mcp/public/portal/embedded-wallet/${moduleName}\` | current blob | added |`;
    assert.doesNotThrow(() => assertUnwired([{ file: 'PROVENANCE.md', source }]));
    for (const file of ['PROVENANCE.md.copy', 'docs/PROVENANCE.md', 'http-mcp/public/PROVENANCE.md', 'http-mcp/src/fixture.mjs']) {
      assert.equal(matchesUnwiredModule(file, source), true, file);
      assert.throws(() => assertUnwired([{ file, source }]), assert.AssertionError, file);
    }
  });

  test(`rejects an in-memory fixture page importing ${moduleName} with the wiring restriction`, () => {
    const page = { file: 'http-mcp/public/fixture.html', source: `<script type="module">import '${target}';</script>` };
    assert.throws(() => assertUnwired([page]), (error) => {
      assert.ok(error.message.includes(GUARD_MESSAGE));
      assert.ok(error.message.includes(page.file));
      return true;
    });
  });
}
