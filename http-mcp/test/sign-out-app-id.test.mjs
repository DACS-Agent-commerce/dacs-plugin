import assert from 'node:assert/strict';
import test from 'node:test';
import { purchasePathHeld } from '../src/sdk/purchase-hold.mjs';
import { CALLBACK_URL, startHarness } from './helpers/harness.mjs';
import { CookieJar } from './helpers/oauth.mjs';

test('sign-out distinguishes a registered app name from an assigned id with purchases held', async t => {
  assert.equal(purchasePathHeld(), true);
  const h = await startHarness();
  t.after(() => h.close());
  const metadata = await (await fetch(h.origin + '/oauth/.well-known/openid-configuration')).json();
  for (const name of [undefined, 'Sample & Co']) {
    const registration = await fetch(metadata.registration_endpoint, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ client_name: name, redirect_uris: [CALLBACK_URL], token_endpoint_auth_method: 'none' }),
    });
    assert.equal(registration.status, 201);
    const client = await registration.json();
    assert.equal(client.client_name, name);
    assert.match(client.client_id, /^[\w-]+$/);
    const jar = new CookieJar();
    const form = await fetch(metadata.end_session_endpoint + '?' + new URLSearchParams({ client_id: client.client_id }), { redirect: 'manual' });
    jar.store(form);
    const html = await form.text(), action = /action="([^"]+)"/.exec(html)[1], xsrf = /name="xsrf" value="([^"]+)"/.exec(html)[1];
    const done = await fetch(action, { method: 'POST', redirect: 'manual', headers: { cookie: jar.header(action) }, body: new URLSearchParams({ xsrf }) });
    await done.body?.cancel();
    const page = await fetch(new URL(done.headers.get('location'), action));
    assert.equal(page.status, 200);
    const label = name ? 'calls itself: Sample &amp; Co' : 'has the id ' + client.client_id;
    assert.ok((await page.text()).endsWith('<p>The app you signed out of ' + label + '</p>'));
  }
});
