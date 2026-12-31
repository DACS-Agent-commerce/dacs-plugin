import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';

const workflow = readFileSync(new URL('../../.github/workflows/http-mcp-tests.yml', import.meta.url), 'utf8');
const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));

test('CI runs in a digest-pinned container matching the locked browser version', () => {
  const image = workflow.match(/image: (mcr\.microsoft\.com\/playwright:v([^@]+)@sha256:([a-f0-9]{64}))\n/);
  assert.ok(image, 'the job must select immutable container bytes');
  assert.equal(image[2], `${pkg.devDependencies['playwright-core']}-noble`);
  const images = [...workflow.matchAll(/^ {6}image: (\S+)$/gm)].map((match) => match[1]);
  assert.deepEqual(images, [image[1], image[1]], 'the archive job and the shards run in the same container');
  assert.match(workflow, /options: --init --ipc=host/);
  assert.match(workflow, /shell: bash/);
  assert.match(workflow, /require\('playwright-core'\)\.chromium\.executablePath\(\)/);
  assert.doesNotMatch(workflow, /npx playwright-core install/);
});

test('CI resolves the exact terminal driver only from isolated signed snapshot sources', () => {
  assert.match(workflow, /https:\/\/snapshot\.ubuntu\.com\/ubuntu\/20251020T000000Z noble main universe/);
  assert.match(workflow, /signed-by=\/usr\/share\/keyrings\/ubuntu-archive-keyring\.gpg/);
  assert.match(workflow, /Dir::Etc::sourcelist=\$apt_root\/sources\.list/);
  assert.match(workflow, /Dir::Etc::sourceparts=-/);
  assert.match(workflow, /Dir::State::lists=\$apt_root\/lists/);
  assert.match(workflow, /apt-get "\$\{apt_options\[@\]\}" -o APT::Update::Error-Mode=any update/);
  assert.match(workflow, /apt-get "\$\{apt_options\[@\]\}" install -y --no-install-recommends expect=5\.45\.4-3 tcl-expect=5\.45\.4-3/);
  assert.doesNotMatch(workflow, /sudo apt-get|trusted=yes|allow-unauthenticated/);
});

test('CI gives the checkout and HOME to pwuser before running tests without root privileges', () => {
  const prepare = workflow.indexOf('- name: Prepare the test user');
  const run = workflow.indexOf('- name: Run tests as pwuser');
  assert.ok(prepare > workflow.indexOf('apt-get "${apt_options[@]}" install'), 'install system packages before dropping privileges');
  assert.ok(run > prepare, 'make the checkout and npm HOME writable before running tests');
  assert.match(workflow.slice(prepare, run), /test "\$\(id -u pwuser\)" = 1001/);
  assert.match(workflow.slice(prepare, run), /test "\$\(id -g pwuser\)" = 1001/);
  assert.match(workflow.slice(prepare, run), /chown -R 1001:1001 "\$GITHUB_WORKSPACE" "\$HOME"/);
  assert.match(workflow.slice(run), /setpriv --reuid=1001 --regid=1001 --clear-groups bash -c '[\s\S]*umask 0022[\s\S]*exec npm run test:shard -- --shard \$\{\{ matrix\.shard \}\}\/4\n\s*'/);
  assert.equal((workflow.match(/npm run test\b/g) ?? []).length, 1, 'the suite must only run after dropping privileges');
});

// The overnight-acceptance browser helper (test/helpers/overnight-acceptance-browser.mjs) fails every file that uses
// it unless DACS_TEST_DOWNLOAD_PARENT names a directory outside /tmp; the other browser files use it when it is set.
test('CI gives the browser tests a download parent outside /tmp in pwuser\'s HOME, set before the suite starts', () => {
  const run = workflow.slice(workflow.indexOf('- name: Run tests as pwuser'), workflow.indexOf('- name: Upload per-file results'));
  const parent = run.match(/^\s*export DACS_TEST_DOWNLOAD_PARENT="\$HOME\/([\w.-]+)"$/m);
  assert.ok(parent, 'the run step exports DACS_TEST_DOWNLOAD_PARENT under "$HOME", which the prepare step gives to pwuser');
  assert.ok(run.indexOf(parent[0]) < run.indexOf('exec npm run test:shard'), 'exported before the suite starts');
  assert.ok(run.indexOf(parent[0]) > run.indexOf('setpriv --reuid=1001'), 'exported in the pwuser shell, where HOME is the prepared one');
});

test('CI runs the whole suite, browser files included, in the digest-pinned container with no seller-reference checkout, and uploads results even on failure', () => {
  assert.match(pkg.scripts['test:ci'], /^node scripts\/run-test-files\.mjs \. test-results\.jsonl \d+ --browser /, 'test:ci adds the browser files');
  assert.equal(pkg.scripts['test:ci'], `${pkg.scripts['test:shard']} && node scripts/audit-deferred-passes.mjs test-events.jsonl`, 'the shards run the suite of test:ci');
  assert.equal((workflow.match(/\bnpm run test:shard\b/g) ?? []).length, 1);
  assert.equal((workflow.match(/run: node scripts\/audit-deferred-passes\.mjs test-events\.jsonl\n/g) ?? []).length, 1, 'the audit runs once, over the joined results');
  const container = workflow.match(/^ {6}image: (\S+)$/m);
  assert.ok(container, 'the job runs in one container');
  const [repository, digest] = container[1].split('@');
  assert.match(repository, /^mcr\.microsoft\.com\/playwright:v\d+\.\d+\.\d+-noble$/);
  assert.match(digest, /^sha256:[a-f0-9]{64}$/, 'the container is pinned by digest');
  assert.ok(workflow.includes(`echo "- container: ${container[1]}"`), 'the runner record names the same container');

  assert.doesNotMatch(workflow, /seller-reference|DACS_SELLER_INTEROP_REFERENCE|seller-interop/i, 'no seller-reference env, checkout, cache path or install');
  assert.equal((workflow.match(/uses: actions\/checkout@/g) ?? []).length, 3, 'one checkout in each of the three jobs');
  assert.doesNotMatch(workflow, /^\s*repository:/m, 'each of this repository');
  assert.match(workflow, /cache-dependency-path: \|\n {12}http-mcp\/package-lock\.json\n {12}http-mcp\/wallet-build\/package-lock\.json\n/);

  const upload = workflow.slice(workflow.indexOf('- name: Upload per-file results'));
  assert.match(upload, /^ {8}if: always\(\)$/m);
  assert.match(upload, /^ {10}name: http-mcp-test-results$/m);
  assert.match(upload, /^ {12}http-mcp\/test-results\.jsonl$/m);
  assert.doesNotMatch(upload, /continue-on-error/);

  const docs = readFileSync(new URL('../docs/CI.md', import.meta.url), 'utf8');
  assert.doesNotMatch(docs, /seller-reference|DACS_SELLER_INTEROP_REFERENCE|Frozen seller reference/, 'the docs drop the seller reference with the job');
  assert.match(docs, /node \.\.\/scripts\/ci\/sdk-input\.mjs --prepare http-mcp/, 'the docs name the validation step');
});

test('the suite does not run as root on GitHub Actions', { skip: !process.env.GITHUB_ACTIONS }, () => {
  assert.notEqual(process.getuid(), 0, 'root bypasses file ownership and permission checks');
  assert.notEqual(process.getgid(), 0, 'the test user must not retain the root group');
});

test('CI runs the pinned SDK relay authorization tests at the lockfile commit and needs all seven to pass', (t) => {
  const name = '- name: Run the pinned SDK relay authorization tests';
  const pack = workflow.indexOf('- name: Pack the pinned SDK source'), step = workflow.indexOf(name), next = workflow.indexOf('- name: Complete the offline package candidate');
  assert.ok(pack > 0 && step > pack && step < next);
  const block = workflow.slice(step, next);
  assert.doesNotMatch(block, /^\s*(if|continue-on-error):/m);
  const script = block.split('run: |\n')[1].replace(/^ {10}/gm, '');
  assert.match(script, /cd "\$sdk_source\/packages\/dacs-client" && node --test --test-concurrency=1 test\/relay-authorization.test.mjs/);
  const root = mkdtempSync(join(tmpdir(), 'authorization-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dir = join(root, 'http-mcp-sdk-work/sdk-source/packages/dacs-client/test');
  mkdirSync(dir, { recursive: true });
  const sha = JSON.parse(readFileSync(new URL('../package-lock.json', import.meta.url))).dacsSdkSourceCommit;
  writeFileSync(join(root, 'git'), '#!/bin/sh\n[ "$*" = "-C $RUNNER_TEMP/http-mcp-sdk-work/sdk-source rev-parse HEAD" ] && echo "$REVISION"\n', { mode: 0o700 });
  function run(count, last = 'test("last", () => {});', revision = sha) {
    const env = { ...process.env, RUNNER_TEMP: root, REVISION: revision, PATH: root + ':' + process.env.PATH };
    delete env.NODE_TEST_CONTEXT;
    writeFileSync(join(dir, 'relay-authorization.test.mjs'), "import test from 'node:test';\n" +
      'for (let i=1;i<' + count + ';i++) test(String(i), () => {});\n' + last);
    return spawnSync('bash', ['-eo', 'pipefail', '-c', script], { env, cwd: new URL('../', import.meta.url) }).status;
  }
  assert.equal(run(7), 0);
  assert.equal(run(6), 1);
  assert.equal(run(8, 'test.skip("extra", () => {});'), 1);
  assert.equal(run(7, 'test("failed", () => { throw Error(); });'), 1);
  assert.equal(run(7, 'test.skip("skipped", () => {});'), 1);
  assert.equal(run(7, undefined, '0'.repeat(40)), 1);
});
