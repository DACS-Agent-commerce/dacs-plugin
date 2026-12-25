// The wallet link page's code field submits once on Enter, ignores repeated or composing Enter,
// ignores other keys, and does not submit again while the Continue button is working.
import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { portalHarness, tabStorage } from './helpers/portal-auto-harness.mjs';

function openLinkCodePage(transport) {
  const token = 't'.repeat(43);
  const nonce = 'n'.repeat(22);
  const expires = Date.now() + 60_000;
  const page = portalHarness(null, null, {
    auto: false,
    storage: tabStorage(),
    token: `${token}&a=acct-test&e=${expires}&n=${nonce}`,
    transport,
  });
  const proto = Object.getPrototypeOf(page.document.body);
  if (typeof proto.click !== 'function') proto.click = function click() { return this.fire('click'); };
  const flow = page.document.getElementById('flow');
  return {
    page,
    flow,
    start: () => vm.runInContext('linkFlow()', page.context),
    input: () => flow.querySelector('input'),
    button: () => flow.querySelectorAll('button').find(({ text }) => text.includes('Continue')),
    async pressKey(key, extra = {}) {
      let prevented = false;
      await flow.querySelector('input').fire('keydown', { key, repeat: false, isComposing: false, preventDefault: () => { prevented = true; }, ...extra });
      return prevented;
    },
  };
}

test('pressing Enter in the link code field submits once and calls preventDefault', async () => {
  const calls = [];
  const p = openLinkCodePage(async (path, options) => {
    calls.push({ path, body: JSON.parse(options.body) });
    return new Response(JSON.stringify({
      state: 'valid',
      accountId: 'acct-test',
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
      accountWallets: 'none linked yet',
    }), { status: 200, headers: { 'content-type': 'application/json' } });
  });
  await p.start();
  p.input().value = ' AB12 ';
  assert.equal(await p.pressKey('a'), false);
  assert.equal(calls.length, 0);
  assert.equal(await p.pressKey('Enter', { repeat: true }), false);
  assert.equal(calls.length, 0);
  assert.equal(await p.pressKey('Enter', { isComposing: true }), false);
  assert.equal(calls.length, 0);
  // Some browsers report the Enter that ends a composition with key code 229 alone.
  assert.equal(await p.pressKey('Enter', { isComposing: false, keyCode: 229 }), false);
  assert.equal(calls.length, 0);
  assert.equal(await p.pressKey('Enter'), true);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(calls.length, 1);
  assert.equal(calls[0].path, '/portal/api/link/view');
  assert.equal(calls[0].body.proofCode, 'ab12');
  assert.ok(p.flow.text.includes('acct-test'));
});

test('pressing Enter while Continue is in flight does not send a second request', async () => {
  const calls = [];
  const pending = Promise.withResolvers();
  const p = openLinkCodePage(async (path, options) => {
    calls.push({ path, body: JSON.parse(options.body) });
    await pending.promise;
    return new Response(JSON.stringify({
      state: 'valid',
      accountId: 'acct-test',
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
      accountWallets: 'none linked yet',
    }), { status: 200, headers: { 'content-type': 'application/json' } });
  });
  await p.start();
  p.input().value = 'abcd';
  const first = p.pressKey('Enter');
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(calls.length, 1);
  assert.equal(p.button().disabled, true);
  assert.equal(await p.pressKey('Enter'), false);
  assert.equal(calls.length, 1);
  pending.resolve();
  assert.equal(await first, true);
  await new Promise((resolve) => setImmediate(resolve));
  assert.ok(p.flow.text.includes('acct-test'));
});
