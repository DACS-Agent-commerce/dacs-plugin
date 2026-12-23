import {test} from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {existsSync, globSync, mkdtempSync, readdirSync, readFileSync, rmSync} from 'node:fs';
import {registerHooks} from 'node:module';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {gunzipSync} from 'node:zlib';
import manifest from '../../../package.json' with {type: 'json'};
import owed from './listing-owed.json' with {type: 'json'};
import running from './listing-running.json' with {type: 'json'};

const stdio = fileURLToPath(new URL('../../../', import.meta.url));

test('only the named Listing cases are owed to P49b3a1a outside the buyer test glob', async () => {
  const pattern = manifest.scripts['test:buyer'].split(' ').at(-1);
  const included = globSync(pattern, {cwd: stdio});
  const folder = 'buyer/test/buyer';
  const listings = globSync(folder + '/**/listing*.test.mjs', {cwd: stdio});
  assert.ok(included.includes(join(folder, 'listing-reader.test.mjs')));
  assert.deepEqual(listings.filter(path => !included.includes(path)), [join(folder, owed.file)]);

  const {registerListingCases} = await import('./' + owed.file);
  const titles = [];
  registerListingCases((title, run) => {
    assert.equal(typeof run, 'function', title);
    titles.push(title);
  });
  assert.equal(titles.length, 47);
  assert.equal(new Set(titles).size, titles.length);
  assert.deepEqual(titles, owed.cases.map(entry => entry.title));
  const due = [];
  for (const {title, missing, card} of owed.cases) {
    assert.equal(card, 'P49b3a1a', title);
    const modules = [missing].flat();
    for (const path of modules) assert.match(path, /^src\/(server|tools-discovery|engine|protocol)\.mjs$/, title);
    if (modules.every(path => existsSync(join(stdio, 'buyer', path)))) due.push(title);
  }
  assert.deepEqual(due, [], 'every module these cases waited for exists, so they must run');
});

test('the Listing cases wait only while the real Listing reader cannot load', async () => {
  const instead = 'delete protocol-stand-in.mjs and listing-reader-hook.mjs, and run every Listing case against the real files';
  assert.equal(existsSync(join(stdio, 'buyer/src/protocol.mjs')), false, 'src/protocol.mjs exists: ' + instead);
  await assert.rejects(import('../../src/listing.mjs?without-stand-in'), {code: 'ERR_MODULE_NOT_FOUND'}, 'src/listing.mjs loads: ' + instead);
});

test('the running Listing cases are exactly the recorded ones, none skipped', async () => {
  const reader = new URL('./listing-reader.test.mjs?titles', import.meta.url).href;
  const collector = 'data:text/javascript,' + encodeURIComponent(
    'export const calls = [];\nexport function test(...args) { calls.push(args); }\nexport default test;');
  const hook = registerHooks({
    resolve: (specifier, context, nextResolve) => context.parentURL === reader && specifier === 'node:test'
      ? {url: collector, shortCircuit: true} : nextResolve(specifier, context),
  });
  try {
    await import(reader);
  } finally {
    hook.deregister();
  }
  const {calls} = await import(collector);
  for (const [title, run, ...rest] of calls) {
    // A case takes a title and a function: no options object that could skip it.
    assert.equal(typeof run, 'function', title);
    assert.equal(rest.length, 0, title);
  }
  const titles = calls.map(([title]) => title);
  assert.equal(running.file, 'listing-reader.test.mjs');
  assert.equal(titles.length, 40);
  assert.deepEqual(titles, running.titles);
  assert.equal(new Set([...titles, ...owed.cases.map(entry => entry.title)]).size, 87);
});

const testModules = ['protocol-stand-in', 'listing-reader-hook'];
function checkIsolation(path, bytes) {
  for (const name of testModules) {
    assert.ok(!path.includes(name) && !bytes.includes(name), `${path} names ${name}`);
  }
}

test('buyer and stdio sources and build output never reference the Listing test modules', () => {
  for (const dir of ['buyer/src', 'src', 'dist']) {
    const root = join(stdio, dir);
    if (dir === 'dist' && !existsSync(root)) continue;
    for (const path of readdirSync(root, {recursive: true, withFileTypes: true})) {
      if (!path.isFile()) continue;
      const file = join(path.parentPath, path.name);
      checkIsolation(file, readFileSync(file));
    }
  }
});

test('the packed stdio archive never names the Listing test modules', t => {
  const dest = mkdtempSync(join(tmpdir(), 'listing-pack-'));
  t.after(() => rmSync(dest, {recursive: true, force: true}));
  const archive = execFileSync('npm', ['pack', '--silent', '--ignore-scripts', '--pack-destination', dest],
    {cwd: stdio, encoding: 'utf8'}).trim();
  // Tar headers contain the packed names, followed by the actual file bytes.
  checkIsolation(archive, gunzipSync(readFileSync(join(dest, archive))));
});
