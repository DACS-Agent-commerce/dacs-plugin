// Shows that a check on the installed client can fail. A case of installed-cases.mjs runs again in its own process, where one text
// of one client file is replaced as the file loads, and the named check must fail there. Nothing on disk changes.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { registerHooks } from 'node:module';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const CUT = 'DACS_TEST_CLIENT_CUT', SELF = fileURLToPath(import.meta.url);

/**
 * Runs the case `name` on a client whose `file`, named from the client's root entry, has `from` replaced by `to`. The file must
 * hold `from` exactly once. Fails unless the case then fails with `message`.
 */
export async function assertCutFails({ name, file, from, to, message }) {
  // The child reports as a test run of its own, not as a part of this one.
  const env = { ...process.env, NODE_TEST_CONTEXT: undefined, [CUT]: JSON.stringify({ name, file, from, to }) }, output = [];
  const child = spawn(process.execPath, ['--no-warnings', SELF], { env });
  for (const stream of [child.stdout, child.stderr]) stream.on('data', chunk => output.push(chunk));
  const [code] = await once(child, 'close'), text = Buffer.concat(output).toString();
  assert.equal(code, 1, `the case ${name} passed on the changed client:\n${text}`);
  assert.ok(text.includes(message), `the case ${name} failed for another reason:\n${text}`);
}

if (process.argv[1] === SELF) {
  const { name, file, from, to } = JSON.parse(process.env[CUT]), target = new URL(file, import.meta.resolve('@kynesyslabs/dacs-client')).href;
  registerHooks({ load(url, context, nextLoad) {
    const loaded = nextLoad(url, context);
    if (url !== target) return loaded;
    const source = String(loaded.source);
    assert.equal(source.split(from).length, 2, `${file} holds the replaced text once`);
    return { ...loaded, source: source.replace(from, () => to) };
  } });
  const cases = await import('./installed-cases.mjs');
  test(name, t => cases[name](t));
}
