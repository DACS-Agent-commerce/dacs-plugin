import test from 'node:test';
import assert from 'node:assert/strict';
import { Socket } from 'node:net';
import { chromeSkipReason } from '../helpers/embedded-wallet-fixtures.mjs';
import { createEphemeralWallet } from '../fixtures/wallet.mjs';
import { linkFields, linkOverHttp } from '../helpers/wallet-link.mjs';
import { checkLinkedWallet, openLinkedWallet, startLink } from '../helpers/linked-agreement.mjs';

const connect = Object.getOwnPropertyDescriptor(Socket.prototype, 'connect');
test.after(() => Object.defineProperty(Socket.prototype, 'connect', connect));

test('HTTPS wallet link accepts the issued code and proof with purchases off', async (t) => {
  const world = await startLink(t);
  const page = await world.fetch(new URL(world.link.linkUrl).pathname);
  assert.equal(page.status, 200);
  assert.match(page.headers.get('content-security-policy'), /frame-ancestors 'none'/);
  assert.match(await page.text(), /src="\/portal\/assets\/portal\.js"/);
  for (const name of ['portal.js', 'embedded-wallet-bridge.mjs', 'embedded-wallet/sdk-provider.mjs', 'embedded-wallet/demos-runtime.mjs']) {
    const asset = await world.fetch('/portal/assets/' + name);
    assert.equal(asset.status, 200, name);
    assert.ok((await asset.arrayBuffer()).byteLength > 0, name);
  }
  const wallet = createEphemeralWallet();
  const result = await linkOverHttp(world.origin, world.link, wallet, { fetchImpl: world.fetch });
  assert.equal(result.status, 200);
  assert.equal(result.body.address, wallet.address);
  const used = await world.fetch('/portal/api/link/view', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(linkFields(world.link.linkUrl)),
  });
  assert.equal(used.status, 200);
  assert.deepEqual(await used.json(), { state: 'used' });
  await checkLinkedWallet(world, wallet.address);
});

test('Chrome links the embedded wallet through the HTTPS portal with purchases off', { timeout: 120000, skip: chromeSkipReason() }, async (t) => {
  const world = await startLink(t);
  const { address } = await openLinkedWallet(t, world);
  await checkLinkedWallet(world, address);
});
