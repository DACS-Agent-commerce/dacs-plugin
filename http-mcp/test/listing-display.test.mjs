import test from 'node:test';
import assert from 'node:assert/strict';
import { sellerIdentityPanel } from '../public/portal/seller-identity.mjs';
import { sellerData, SELLER_DATA_MAX, modelSellerIdentity } from '../src/mcp/seller-content.mjs';
import { showInApp } from './helpers/app-output-dom.mjs';
import { publicationBaseSurface } from './helpers/publication-base-surface.mjs';

const identity = {
  status: 'observed', label: 'Observed', otherAssociations: 0, unrecognizedEntries: 0,
  evidence: { mode: 'fixture', observedAt: 'today', note: 'Observation', readLimits: { authority: 'Fixture' } },
  identities: { github: [{
    value: 'name\u202e one', url: 'https://example.invalid/\naccount',
    signals: { label: 'Display only', stars: { top: [
      { name: 'project\u0000<one>', url: 'https://example.invalid/\u2029repo', stars: 2 },
    ] } },
  }] },
};

test('the identity panel shows account and repository names and addresses as plain lines', () => {
  const spans = [];
  sellerIdentityPanel(identity, (tag, props, ...children) => {
    if (tag === 'span' && children.length === 1) spans.push(children[0]);
    return { tag, props, children };
  });
  assert.deepEqual(spans, ['name one', 'https://example.invalid/ account', 'project <one>', 'https://example.invalid/ repo']);
});

const row = {
  seller: 'seller', listingId: 'example', version: 1, title: sellerData('Verified\u202e <service>'),
  category: sellerData('A\nB'), priceHint: sellerData('1\u00002'), currency: sellerData('D\u2028EM'),
  sellerName: sellerData('Seller\u0007 name'),
};
const search = (fields = {}) => ({ results: [{ ...row, ...fields }] });
const advertised = async (signals, sellerIdentities = 'on') => {
  const { tools, html } = await publicationBaseSurface({ sellerIdentities, identityGithubSignals: signals });
  const listings = JSON.parse(tools).filter(tool => ['search_agents', 'get_listing'].includes(tool.name));
  const uri = listings[0]._meta.ui.resourceUri;
  const page = html.find(view => view.uri === uri);
  return { listings, render: structuredContent => showInApp(page.html, { structuredContent }) };
};

for (const signals of ['off', 'on']) {
  test(`both listing tools select the seller-labelled view with signals ${signals}`, async () => {
    const { listings } = await advertised(signals);
    assert.equal(listings.length, 2);
    for (const { _meta } of listings) {
      assert.equal(_meta.ui.resourceUri, 'ui://dacs/listings-v7.html');
      assert.equal(_meta['openai/outputTemplate'], _meta.ui.resourceUri);
    }
  });
}

test('search labels the seller name with and without identity observations', async () => {
  for (const setting of ['off', 'on']) {
    const { render } = await advertised('off', setting);
    const fields = setting === 'on' ? { sellerIdentity: modelSellerIdentity(identity) } : {};
    assert.ok(render(search(fields)).text.includes('Seller-provided name (not verified): Seller name'), setting);
  }
});

test('search labels the seller title, category and price hint and keeps each field on one line', async () => {
  const { render } = await advertised('off');
  const doc = render(search());
  assert.ok(doc.text.includes('Seller-provided title: Verified <service>'));
  assert.ok(doc.text.includes('Seller-provided category: A B'));
  assert.ok(doc.text.includes('Seller-provided price hint: 1 2 D EM'));
  assert.ok(doc.text.includes('Seller name'));
  assert.ok(doc.text.includes('Seller-provided name (not verified): Seller name'));
  assert.deepEqual(doc.querySelectorAll('bdi').map(node => node.text), ['Verified <service>', 'A B', 'Seller name', '1 2', 'D EM']);
  assert.ok(render(search({ priceHint: undefined })).text.includes('Seller-provided price hint: ? D EM'));
  assert.equal(doc.querySelector('service'), null);
  assert.match(doc.text, /Not yet verified/);
});

test('search shows the seller claim without a name label when the display name is empty', async () => {
  const { render } = await advertised('on');
  for (const sellerIdentity of [undefined, modelSellerIdentity(identity)]) {
    for (const sellerName of [undefined, sellerData(''), sellerData(' \u202e\n')]) {
      const doc = render(search({ sellerName, sellerIdentity }));
      assert.doesNotMatch(doc.text, /Seller-provided name/);
      assert.equal(doc.querySelector('code').text, sellerIdentity ? 'seller' : 'seller…');
      assert.equal(doc.text.includes('Observed'), Boolean(sellerIdentity));
      assert.ok(doc.querySelectorAll('bdi').every(node => node.text.length));
    }
  }
});

test('listing details distinguish seller text from the verification result and checks', async () => {
  const { render } = await advertised('on');
  const doc = render({ ...row, description: sellerData('line\r\nnext'), price: { amount: '2\u2066 3' },
    transactable: false, checks: [{ name: 'Owner', ok: false }] });
  assert.ok(doc.text.includes('Seller-provided title: Verified <service>'));
  assert.ok(doc.text.includes('Seller-provided description: line next'));
  assert.ok(doc.text.includes('Seller-provided price: 2 3 DEM'));
  assert.deepEqual(doc.querySelectorAll('bdi').map(node => node.text), ['Verified <service>', '2 3', 'line next']);
  assert.equal(doc.querySelector('span[class=bad]').text, 'Not transactable');
  assert.match(doc.text, /✗ Owner/);
  const fallback = render({ listingId: 'sample', transactable: true });
  assert.ok(fallback.text.includes('sample'));
  assert.doesNotMatch(fallback.text, /Seller-provided/);
});

test('each shortened listing field ends in an ellipsis and a complete field keeps its last character', async () => {
  const { render } = await advertised('off');
  const full = '🟢'.repeat(SELLER_DATA_MAX);
  const cut = sellerData(full + 'z');
  const results = render(search({ title: cut, category: cut, priceHint: cut, currency: cut, sellerName: cut }));
  assert.equal(results.text.split(full + '…').length - 1, 5);
  const detail = render({ title: sellerData(full), description: cut });
  assert.equal(detail.text.split(full + '…').length - 1, 1);
  assert.ok(detail.text.includes('Seller-provided title: ' + full));
  assert.ok(detail.text.includes('Seller-provided description: ' + full + '…'));
  assert.ok(render({ price: { amount: '1'.repeat(SELLER_DATA_MAX + 1) } }).text.includes('1'.repeat(SELLER_DATA_MAX) + '… DEM'));
});

test('the App shows identity and decoded repository fields as single lines of text', async () => {
  const { render } = await advertised('on');
  const sellerIdentity = modelSellerIdentity(identity);
  const doc = render(search({ sellerIdentity }));
  for (const value of ['name one', 'https://example.invalid/ account', 'project <one>', 'https://example.invalid/ repo', '2 stars']) {
    assert.ok(doc.text.includes(value), value);
  }
  assert.deepEqual(doc.querySelectorAll('a,one'), []);
  assert.doesNotMatch(doc.text, /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u);
  const entry = sellerIdentity.identities.github[0];
  assert.ok(doc.text.includes('Seller-provided name (not verified): Seller name'));
  assert.doesNotMatch(doc.text, /punycode|archived/);
  entry.punycode = true;
  entry.signals.stars.top[0].archived = true;
  sellerIdentity.identities.web = [];
  const marked = render(search({ sellerIdentity }));
  assert.match(marked.text, /account \(punycode \/ IDNA A-label\)/);
  assert.match(marked.text, /2 stars \(archived\)/);
  assert.match(marked.text, /web: None observed/);
  const long = 'a'.repeat(SELLER_DATA_MAX + 1);
  entry.value = entry.url = long;
  entry.signals.stars.top[0].name = entry.signals.stars.top[0].url = sellerData(long);
  assert.equal(render(search({ sellerIdentity })).text.split(long.slice(1) + '…').length - 1, 4);
});
