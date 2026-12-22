import {test} from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {existsSync, globSync, mkdtempSync, readdirSync, readFileSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {gunzipSync} from 'node:zlib';
import manifest from '../../../package.json' with {type: 'json'};
import owed from './listing-owed.json' with {type: 'json'};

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
  for (const {title, missing, card} of owed.cases) {
    assert.equal(card, 'P49b3a1a', title);
    assert.match(missing, /^src\/(server|tools-discovery|engine|protocol)\.mjs$/, title);
  }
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
