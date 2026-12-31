import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';

const childFile = new URL('./purchase-tools-child.mjs', import.meta.url);
const activation = new URL('./activation-hook.mjs', import.meta.url);

export async function checkPurchase(t, scenario) {
  const env = { ...process.env, NODE_ENV: 'test', DACS_TEST_ACTIVATION_FIXTURE: 'testnet-tp1' };
  delete env.NODE_TEST_CONTEXT;
  const child = fork(childFile, [scenario], { env, execArgv: ['--import', activation.href], silent: true, timeout: 540_000, killSignal: 'SIGKILL' });
  const messages = [], output = [];
  t.after(() => { if (child.exitCode === null && !child.signalCode) child.kill('SIGKILL'); });
  child.on('message', message => messages.push(message));
  for (const stream of [child.stdout, child.stderr]) stream.on('data', data => output.push(data));
  const [code, signal] = await once(child, 'close');
  assert.equal(code, 0, [signal, Buffer.concat(output).toString()].join('\n'));
  assert.deepEqual(messages, [
    { kind: 'dacs-test-activation', shippedValue: 'testnet-tp1', activationValue: 'testnet-tp1' },
    'purchase checks complete',
  ]);
}
