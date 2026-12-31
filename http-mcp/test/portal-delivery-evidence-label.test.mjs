import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { PURCHASED_REPORT_SCRIPT } from '../public/portal/purchased-report.mjs';
// portal.js imports the ledger renderer; it renders nothing without a ledger.
import { renderShowcaseProgress } from '../public/portal/showcase-progress.mjs';
import { sellerTextLine } from '../public/portal/seller-text.mjs';
import { savedEvidenceView } from '../src/portal/saved-state-view.mjs';
import { ReportNode, reportDocument, reportProjection } from './helpers/purchased-report-dom.mjs';

// The portal's layer labels and the purchase view that shows them, run from
// the shipped source against a minimal DOM.
const source=readFileSync(new URL('../public/portal/portal.js',import.meta.url),'utf8');
const slice=(from,to)=>{const start=source.indexOf(from),end=source.indexOf(to,start);assert.ok(start>=0&&end>start,from);return source.slice(start,end);};
class Node{constructor(tag){this.tag=tag;this.children=[];this.attributes={};}append(...items){this.children.push(...items);}setAttribute(k,v){this.attributes[k]=v;}addEventListener(){}
  get text(){return this.tag==='#text'?this.value:this.children.map(child=>child.text).join('');}}
const document={createElement:(tag)=>new Node(tag),createTextNode:(value)=>Object.assign(new Node('#text'),{value})};
const {LAYER_TEXT,deliveryEvidenceText,protocolNodes}=vm.runInNewContext(
  `${slice('const el = (tag','const log = (')}${slice('const details = (','// ---------------- wallet provider')}${slice('const LAYER_TEXT = {','async function purchaseFlow(')}; ({LAYER_TEXT,deliveryEvidenceText,protocolNodes})`,{Node,document,sellerTextLine});
// The rendered layer rows, as [label, text] pairs.
const layers=(p)=>{
  const box=protocolNodes(p).find(node=>node.attributes.id==='dacs-layers'),dl=box.children[0],pairs=[];
  for(let i=0;i<dl.children.length;i+=2)pairs.push([dl.children[i].text,dl.children[i+1].text]);
  return pairs;
};
const purchase=(delivery)=>({jobId:'01ARZ3NDEKTSV4RRFFQ69G5FAV',stage:delivery?.evidencePublication==='native-read-back'?'delivered':'delivery-ready',sellerAgent:'TEST-seller',substrate:'TEST',
  layers:{transfer:'not-observed',dacsPurchase:'payment-evidence-verified',service:'test-report-delivered-and-verified',completedCopies:'not-exchanged',humanAcceptance:'not-recorded'},...(delivery?{delivery}:{})});

test('"Delivered" claims only the verified report, and delivery evidence is shown separately for every server state',()=>{
  assert.doesNotMatch(LAYER_TEXT.service['test-report-delivered-and-verified'],/evidence/);
  // Every evidencePublication value the buyer's delivery readback can report (in the installed client package).
  const consumer=readFileSync(new URL('./dacs/dem-delivery-consumer.mjs',import.meta.resolve('@kynesyslabs/dacs-client')),'utf8');
  for(const value of ['native-read-back','pending-readback','held-evidence-rejected','deferred-to-explicit-sdk-finaliser']){
    assert.ok(consumer.includes(`'${value}'`),value);
    assert.notEqual(deliveryEvidenceText({evidencePublication:value}),'Unknown',value);
  }
  assert.match(deliveryEvidenceText({evidencePublication:'native-read-back'}),/^Verified/);
  const pending=deliveryEvidenceText({evidencePublication:'pending-readback',evidenceHold:{status:'pending',reason:'TEST no seller-owned demo CREATE intent'}});
  assert.match(pending,/^Not read back yet/);assert.match(pending,/TEST no seller-owned demo CREATE intent/);
  assert.match(deliveryEvidenceText({evidencePublication:'held-evidence-rejected',evidenceHold:{status:'rejected',reason:'differs'}}),/^Did not verify.*\(differs\)$/);
  assert.equal(deliveryEvidenceText({}),'Unknown');
});

// The reason that the installed client saves while the seller has offered no signed delivery record.
const NO_RECORD='the original signed SettlementEvidence CREATE is not available yet; nothing is inferred from its absence';

const client=(name)=>readFileSync(new URL(`./dacs/${name}`,import.meta.resolve('@kynesyslabs/dacs-client')),'utf8').replaceAll("\\'","'");
const PROMISE="The seller's delivery evidence has not read back yet (delivery.evidenceHold); verify_deal re-checks it. Do not pay again.";
// Each start of the installed client's next step that says a report verified.
const VERIFIES=['The purchased report (delivery.report) and its seller-written receipt verify. ','The purchased report and its seller-written canonical SR-2 receipt verify. ',
  'Payment evidence and the delivered test report verify. ','The purchased report, payment evidence and delivery evidence verify on fresh native readback. '];
const shown=(reason,more={},lead=VERIFIES[0])=>{const p=purchase({evidencePublication:'pending-readback',evidenceHold:{status:'pending',reason},...more});p.next=`${lead}${PROMISE}`;return p;};
const text=(p)=>protocolNodes(p).map(node=>node.text).join('\n');

test('a delivery record that is not there yet is told as not read back yet with a later check, never as one the seller does not publish',()=>{
  assert.ok(client('buyer-chain-readback.mjs').includes('`the original signed ${artifactKind} CREATE is not available yet; nothing is inferred from its absence`'),'the reason is the installed client\'s');
  assert.ok(client('protocol-purchases.mjs').includes(VERIFIES[0]+PROMISE),'the next step is the installed client\'s');
  for(const reason of [NO_RECORD,'native SettlementEvidence read: error']){
    assert.doesNotMatch(text(shown(reason)),/publishes no|no separate/i,reason);
    assert.match(layers(shown(reason)).find(([name])=>name==='Delivery evidence')[1],/^Not read back yet; checking the purchase again re-reads it/,reason);
    assert.ok(text(shown(reason)).includes(VERIFIES[0]+PROMISE),reason);
  }
  // Only the purchase profile, which is known, says that no record is published.
  assert.match(deliveryEvidenceText({evidencePublication:'deferred-to-explicit-sdk-finaliser'}),/^Not published in this purchase profile$/);
});

test('the page says that a report verifies, or that it is delivered, only with a report that verified',()=>{
  const source=client('protocol-purchases.mjs');
  for(const lead of VERIFIES)assert.ok(source.includes(lead),'the text is the installed client\'s');
  for(const lead of [...VERIFIES,'The report verifies. ']){
    assert.ok(text(shown(NO_RECORD,{},lead)).includes(lead),lead);
    const failed=text(shown(NO_RECORD,{reportOmitted:'hash-mismatch'},lead));
    assert.doesNotMatch(failed,/report[^.]*\bverify\b|The report verifies/,lead);
    assert.ok(failed.includes(`There is no report that verifies. ${PROMISE}`),lead);
  }
  // A report within the size limit reaches the page whole, and one whose bytes do not match is marked too.
  const kept=reportProjection();kept.layers={...purchase().layers,...kept.layers};kept.next=VERIFIES[0]+PROMISE;
  const view=()=>savedEvidenceView({protocol:kept},['protocol']).protocol;
  assert.match(text(view()),/Delivered: the test report verifies on chain/);
  assert.ok(text(view()).includes(VERIFIES[0]));
  kept.delivery.report.title='TEST changed title';
  assert.doesNotMatch(text(view()),/Delivered|receipt verify/);
  for(const p of [purchase(null),shown(NO_RECORD,{reportOmitted:'hash-mismatch'})]){
    assert.doesNotMatch(text(p),/Delivered|The report is verified/);
    assert.equal(layers(p).find(([name])=>name==='Service')[1],'Not confirmed: there is no report that verifies');
  }
  for(const reportOmitted of ['preview','too-long'])assert.match(text(shown(NO_RECORD,{reportOmitted})),/Delivered: the test report verifies on chain/,reportOmitted);
  const open=purchase(null);open.layers.service='not-confirmed';
  assert.equal(layers(open).find(([name])=>name==='Service')[1],'Paid, delivery not confirmed yet');
});

test('the purchase view renders a Delivery evidence row after Service for each evidence state, and none before delivery',()=>{
  const cases=[
    [{evidencePublication:'native-read-back'},/^Verified/],
    [{evidencePublication:'pending-readback',evidenceHold:{status:'pending',reason:'TEST pending reason'}},/^Not read back yet.*\(TEST pending reason\)$/],
    [{evidencePublication:'pending-readback',evidenceHold:{status:'pending',reason:NO_RECORD}},/^Not read back yet; checking the purchase again re-reads it \(the original signed SettlementEvidence CREATE is not available yet; nothing is inferred from its absence\)$/],
    [{evidencePublication:'held-evidence-rejected',evidenceHold:{status:'rejected',reason:'TEST differs'}},/^Did not verify.*\(TEST differs\)$/],
    [{evidencePublication:'deferred-to-explicit-sdk-finaliser'},/^Not published in this purchase profile$/]];
  for(const [delivery,expected] of cases){
    const rows=layers(purchase(delivery)),labels=rows.map(([label])=>label);
    assert.equal(labels.indexOf('Delivery evidence'),labels.indexOf('Service')+1,delivery.evidencePublication);
    assert.match(rows.find(([label])=>label==='Delivery evidence')[1],expected,delivery.evidencePublication);
    assert.equal(rows.find(([label])=>label==='Service')[1],'Delivered: the test report verifies on chain');
  }
  assert.deepEqual(layers(purchase(null)).map(([label])=>label),['Transfer','DACS purchase','Service','Completed bundle','Human acceptance']);
});


test('purchase page shows observation, pending confirmation and later delivery as text nodes', () => {
  const p = purchase({ evidencePublication: 'native-read-back' });
  p.deliveryDeadline = { deadlineIso: '2026-10-08T12:00:00.000Z', pastDueMs: 60001, overdue: { obligatedParty: 'seller' },
    message: "Demos can't prove a record is absent; <script>TEST</script> is plain text.", laterDelivery: { verifiedAt: 1 },
    deliveryMessage: 'A Deliverable was verified later. The earlier observation stays recorded.' };
  const nodes = protocolNodes(p), text = nodes.map(node => node.text).join(' ');
  assert.match(text, /Delivery deadline/); assert.match(text, /2026-10-08T12:00:00.000Z/); assert.match(text, /Deadline elapsed/); assert.match(text, /60 seconds/);
  const observation = nodes.find(node => node.attributes.id === 'delivery-deadline-observation');
  assert.equal(observation.text, p.deliveryDeadline.message); assert.equal(observation.children[0].tag, '#text');
  assert.equal(nodes.find(node => node.attributes.id === 'delivery-deadline-later-delivery').text, p.deliveryDeadline.deliveryMessage);
  p.deliveryDeadline = { deadlineIso: p.deliveryDeadline.deadlineIso, pastDueMs: 60001, message: 'Delivery is not confirmed yet; verify_deal checks the chain again.' };
  assert.match(protocolNodes(p).map(n => n.text).join(' '), /Delivery is not confirmed yet/);
  delete p.deliveryDeadline;
  assert.equal(protocolNodes(p).some(node => ['delivery-deadline-observation', 'delivery-deadline-later-delivery'].includes(node.attributes.id)), false);
});

function purchaseRenderer(enabled) {
  const dom = reportDocument();
  const start = source.indexOf('  const render = (view) => {', source.indexOf('async function purchaseFlow('));
  const end = source.indexOf('  async function pay(view)', start);
  const code = slice('  const unsignedAgreement =', '  async function savedPlan(') + source.slice(start, end);
  // lastSellerIdentity: the seller identity panel's memory, declared just above the render slice (no identity in these views).
  // ENDED: the statuses that remove a saved approval, none here. keptPayment: a payment kept for the right wallet, none here.
  // lastView: the view drawn before, none here. UNKNOWN_STATUSES: the statuses of an open payment, as the page names them.
  const context = vm.createContext({ Node: ReportNode, document: dom.document, showcaseReportView: enabled, renderShowcaseProgress, sellerTextLine, lastSellerIdentity: undefined, leaseNotice: null, ENDED: new Set(), keptPayment: null, lastView: null, UNKNOWN_STATUSES: new Set(['payment_handoff', 'payment_uncertain', 'broadcast_reported']),
    simulatedProfile: false, sim: (s) => s, simLabel: (s) => s, simulatedBanner: () => null,
    compact: (...nodes) => nodes.filter(Boolean), termsRows: () => [], flow: (...nodes) => dom.app.replaceChildren(...nodes),
    modeText: (s) => s ?? 'TEST mode', action: () => new ReportNode('button'), recheckAction: () => new ReportNode('button') });
  vm.runInContext(`${slice('const el = (tag','const log = (')}${slice('const details = (','// ---------------- wallet provider')}${slice('const LAYER_TEXT = {','async function purchaseFlow(')}${PURCHASED_REPORT_SCRIPT}${code}`, context);
  return { ...dom, context, render(view) { context.view = view; vm.runInContext('render(view)', context); return dom.app.innerHTML; } };
}

test('portal purchase hooks show the report in receipt and status branches, with no output change while off', () => {
  const p = reportProjection(); p.layers = { ...purchase().layers, ...p.layers };
  const view = { status: 'settled_verified', terms: { protocol: {}, price: { amount: '1', amountOs: '1000000000' }, seller: { payee: 'TEST seller' }, buyer: { wallet: 'TEST buyer' }, listing: { listingId: 'TEST report', version: 1 } }, evidence: { protocol: p, receipt: { verifiedAt: 1 } } };
  const on = purchaseRenderer(true), off = purchaseRenderer(false);
  assert.match(on.render(view), /TEST signed report text/);
  assert.ok(on.render(view).includes(p.delivery.deliverableRef.contentHash));
  assert.match(on.render(view), /On-chain Deliverable/);
  // Seller text appears in the portal only inside the marked seller-content block, never as a heading.
  assert.match(on.render(view), /<section class="seller-content"><p class="seller-content-label">[^<]*untrusted seller-supplied content[^<]*<\/p>.*&quot;TEST purchased report&quot;.*TEST signed report text.*<\/section>/s);
  assert.doesNotMatch(on.render(view), /<h\d>[^<]*TEST purchased report/);
  assert.match(readFileSync(new URL('../public/portal/portal.css', import.meta.url), 'utf8'), /^\.seller-content \{[^}]*border/m, 'the portal marks the block visibly');
  assert.doesNotMatch(off.render(view), /Purchased report|TEST signed report text/);
  const legacy = off.render(view);
  assert.equal(off.render({ ...view, evidence: { ...view.evidence, protocol: { ...p, delivery: { ...p.delivery, report: { ...p.delivery.report, title: 'TEST other title' } } } } }), legacy);
  const status = { ...view, status: 'broadcast_reported', evidence: { protocol: p } };
  assert.match(on.render(status), /TEST signed report text/);
  const rejected = { ...status, evidence: { protocol: { ...p, stage: 'delivery-rejected', lastAttempt: { reason: 'TEST readback rejected' } } } };
  assert.doesNotMatch(on.render(rejected), /TEST signed report text|[0-9a-f]{64}/);
  assert.match(on.render(rejected), /TEST readback rejected/);
});

test('portal failed status reads clear the shown report for transport, HTTP and JSON errors; successful unavailable projection also clears it', async () => {
  const dom = reportDocument(), context = vm.createContext({ document: dom.document, showcaseReportView: true, sellerTextLine,
    $: () => dom.app, fetch: async () => { throw new Error('TEST transport unavailable'); } });
  vm.runInContext(`${PURCHASED_REPORT_SCRIPT}${slice('const viewReceivedAt = new WeakMap();', '// Re-check DACS steps')}`, context);
  context.p = reportProjection();
  const fresh = () => vm.runInContext('renderPurchasedReport(document.getElementById("purchased-report"),p)', context);
  for (const fetch of [async () => { throw new Error('TEST transport unavailable'); }, async () => ({ ok: false, status: 503, json: async () => ({ message: 'TEST read unavailable' }) }), async () => ({ ok: true, json: async () => { throw new Error('TEST malformed JSON'); } })]) {
    context.fetch = fetch; fresh();
    await assert.rejects(vm.runInContext('api("/portal/api/purchase/TEST/view",{})', context));
    assert.doesNotMatch(dom.app.innerHTML, /TEST signed report text|[0-9a-f]{64}/);
    assert.match(dom.app.innerHTML, /Fresh purchase status read failed/);
  }
  for (const path of ['view', 'report', 'protocol/recheck']) {
    fresh(); context.fetch = async () => ({ ok: true, json: async () => ({ status: 'broadcast_reported', evidence: { protocol: { stage: 'payment-evidenced', lastAttempt: { reason: 'TEST fresh read absent' } } } }) });
    await vm.runInContext(`api('/portal/api/purchase/TEST/${path}',{})`, context);
    assert.doesNotMatch(dom.app.innerHTML, /TEST signed report text|[0-9a-f]{64}/);
    assert.match(dom.app.innerHTML, /TEST fresh read absent/);
  }
  fresh(); context.showcaseReportView = false; context.fetch = async () => { throw new Error('TEST off'); };
  await assert.rejects(vm.runInContext('api("/portal/api/purchase/TEST/view",{})', context));
  assert.match(dom.app.innerHTML, /TEST signed report text/, 'off switch retains the original API error behavior');
});

test('source-bound protocol and receipt labels reflect saved profile, commitment and delivery stage while keeping single-node wording', () => {
  const binding = { source: 'devnet-agreement-transport/v1' };
  const nativeTerms = { sellerCommitment: 'dacs-chatgpt-plugin/devnet-native-seller-commitment/v1', transportBinding: binding };
  const nativePending = {
    ...purchase(null),
    stage: 'payment-observed',
    commitment: { contentHash: 'a'.repeat(64), signer: 'TEST-seller', substrate: 'source-native-one-node' },
  };
  const pendingText = protocolNodes(nativePending, false, binding, { directoryMode: 'public-directory-read', simulated: false }, nativeTerms).map((n) => n.text).join('\n');
  assert.doesNotMatch(pendingText, /SIMULATED|TEST fixture/i);
  assert.match(pendingText, /Single-node inclusion is not consensus finality/);
  assert.match(pendingText, /native seller commitment/i);

  const nativeDelivered = {
    ...purchase({ evidencePublication: 'native-read-back', substrate: 'source-native-one-node-delivery' }),
    stage: 'delivered',
    commitment: { contentHash: 'a'.repeat(64), signer: 'TEST-seller', substrate: 'source-native-one-node' },
  };
  const deliveredText = protocolNodes(nativeDelivered, false, binding, { directoryMode: 'public-directory-read', simulated: false }, nativeTerms).map((n) => n.text).join('\n');
  assert.doesNotMatch(deliveredText, /SIMULATED|TEST fixture|delivery.*held/i);
  assert.match(deliveredText, /Single-node inclusion is not consensus finality/);
  assert.match(deliveredText, /Delivery and its evidence are saved/i);

  const mixedPending = {
    ...purchase(null),
    stage: 'payment-observed',
    commitment: { contentHash: 'a'.repeat(64), signer: 'TEST-seller', substrate: 'simulated-fixture' },
  };
  const mixedText = protocolNodes(mixedPending, false, binding, { directoryMode: 'public-directory-read', simulated: true }, { transportBinding: binding }).map((n) => n.text).join('\n');
  assert.match(mixedText, /SIMULATED/);
  assert.doesNotMatch(mixedText, /directory.*fixture/i);
  assert.match(mixedText, /Single-node inclusion is not consensus finality/);

  const receiptView = (protocol, directoryMode) => ({
    status: 'settled_verified',
    terms: { protocol: nativeTerms, price: { amount: '1', amountOs: '1000000000' }, seller: { payee: 'TEST-payee' }, buyer: { wallet: 'TEST-buyer' }, listing: { listingId: 'TEST-listing', version: 1 } },
    evidence: { protocol, directoryMode, receipt: { verifiedAt: 1, txHash: 'c'.repeat(64) } },
  });
  const renderer = purchaseRenderer(true);
  const nativeReceipt = renderer.render(receiptView(nativeDelivered, 'public-directory-read'));
  assert.match(nativeReceipt, /<h2>Native payment observation \(single RPC node, tuple-only\)<\/h2>/);
  assert.match(nativeReceipt, /Delivery evidence is saved; completion is not established\./);
  assert.doesNotMatch(nativeReceipt, /directory is a TEST fixture|directory and seller commitment are TEST fixtures/i);

  const simDirReceipt = renderer.render(receiptView(nativeDelivered, 'simulated-fixture'));
  assert.match(simDirReceipt, /<h2>Native payment observation \(single RPC node, tuple-only\)<\/h2>/);
  assert.match(simDirReceipt, /directory is a TEST fixture/);
  assert.doesNotMatch(simDirReceipt, /directory and seller commitment are TEST fixtures/);

  const mixedReceipt = renderer.render(receiptView(mixedPending, 'public-directory-read'));
  assert.match(mixedReceipt, /<h2>Native payment observation \(mixed fixture commitment\)<\/h2>/);
  assert.match(mixedReceipt, /seller commitment is a TEST fixture/);
  assert.doesNotMatch(mixedReceipt, /directory is a TEST fixture|directory and seller commitment are TEST fixtures/);

  const bothSimReceipt = renderer.render(receiptView(mixedPending, 'simulated-fixture'));
  assert.match(bothSimReceipt, /directory and seller commitment are TEST fixtures/);
});

test('source-bound anchors distinguish planned records from saved records and never claim an unread commitment', () => {
  const binding = { source: 'devnet-agreement-transport/v1' };
  const nativeTerms = { sellerCommitment: 'dacs-chatgpt-plugin/devnet-native-seller-commitment/v1', transportBinding: binding };
  const render = (p, terms = nativeTerms) => protocolNodes(p, false, binding, { directoryMode: 'public-directory-read', simulated: false }, terms).map((n) => n.text).join('\n');
  const agr = { hash: 'b'.repeat(64), payee: 'TEST-payee', price: { amount: '1', amountOs: '1000000000' } };
  const com = { contentHash: 'a'.repeat(64), signer: 'TEST-seller', substrate: 'source-native-one-node' };

  const none = render({ ...purchase(null), stage: 'identity' });
  assert.match(none, /Planned: native Agreement CREATE and native seller commitment.*No order record is saved yet\./);
  assert.doesNotMatch(none, /Saved:|read separately/i);

  const onlyAgr = render({ ...purchase(null), stage: 'agreement-anchored', agreement: agr });
  assert.match(onlyAgr, /Saved: Agreement\./);
  assert.doesNotMatch(onlyAgr, /Saved: Agreement and seller commitment|read separately/i);

  const separateNone = render({ ...purchase(null), stage: 'identity' }, { transportBinding: binding });
  assert.match(separateNone, /Planned: native Agreement CREATE on pinned source; separate seller commitment\. No order record is saved yet\./);
  assert.doesNotMatch(separateNone, /read separately/i);

  const both = render({ ...purchase(null), stage: 'payment-observed', agreement: agr, commitment: com });
  assert.match(both, /Saved: Agreement and seller commitment\./);
});

test('source-bound stage notes stay true for pending, awaiting-countersignature, and bundle-rejected states', () => {
  const binding = { source: 'devnet-agreement-transport/v1' };
  const nativeTerms = { sellerCommitment: 'dacs-chatgpt-plugin/devnet-native-seller-commitment/v1', transportBinding: binding };
  const render = (p) => protocolNodes(p, false, binding, { directoryMode: 'public-directory-read', simulated: false }, nativeTerms).map((n) => n.text).join('\n');

  const pending = render({ ...purchase(null), stage: 'payment-observed' });
  assert.match(pending, /Delivery and completion are not yet verified\./);
  assert.doesNotMatch(pending, /Vet, claims, delivery and completion remain held/i);

  for (const stage of ['awaiting-countersignature', 'bundle-rejected']) {
    const shown = render({ ...purchase({ evidencePublication: 'pending-readback' }), stage });
    assert.match(shown, /Report delivered\. Both completed copies have not been verified\./, stage);
    assert.doesNotMatch(shown, /\(delivery-ready\)|Vet, claims, delivery and completion remain held/i, stage);
  }
});

test('source-bound limits and banner refuse positive report claims when the report fails verification or service is unverified', () => {
  const binding = { source: 'devnet-agreement-transport/v1' };
  const nativeTerms = { sellerCommitment: 'dacs-chatgpt-plugin/devnet-native-seller-commitment/v1', transportBinding: binding };
  const { nativeSourceLabels } = vm.runInNewContext(
    `${slice('const reportFailed =', 'const nextText =')}${slice('function nativeSourceLabels(', 'function protocolNodes(')}; ({ nativeSourceLabels })`,
    {},
  );
  const bad = [
    ['completed', { evidencePublication: 'native-read-back', reportOmitted: 'hash-mismatch' }, { service: 'test-report-delivered-and-verified', completedCopies: 'both-copies-verified' }],
    ['delivered', { evidencePublication: 'native-read-back', reportOmitted: 'hash-mismatch' }, { service: 'test-report-delivered-and-verified', completedCopies: 'not-exchanged' }],
    ['delivery-ready', null, { service: 'test-report-delivered-and-verified', completedCopies: 'not-exchanged' }],
    ['awaiting-countersignature', { evidencePublication: 'pending-readback', reportOmitted: 'hash-mismatch' }, { service: 'test-report-delivered-and-verified', completedCopies: 'not-exchanged' }],
    ['bundle-rejected', { evidencePublication: 'pending-readback', reportOmitted: 'hash-mismatch' }, { service: 'test-report-delivered-and-verified', completedCopies: 'not-exchanged' }],
    ['delivery-ready', { evidencePublication: 'pending-readback' }, { service: 'not-delivered', completedCopies: 'not-exchanged' }],
  ];
  for (const [stage, delivery, extraLayers] of bad) {
    const p = { ...purchase(delivery), stage, layers: { ...purchase(delivery).layers, ...extraLayers } };
    const labels = nativeSourceLabels(p, { directoryMode: 'public-directory-read' }, nativeTerms);
    for (const text of [labels.limits, labels.banner]) {
      assert.match(text, /This view cannot verify the report\./, `${stage}: ${text}`);
      assert.doesNotMatch(text, /Report delivered|Delivery and its evidence are saved|Delivery and completion verified|Delivery evidence is saved/i, `${stage}: ${text}`);
      if (extraLayers.completedCopies === 'both-copies-verified') assert.match(text, /Both completed copies verified\./i, `${stage}: ${text}`);
    }
    assert.match(labels.banner, /One node observed the tuple;/, stage);
  }
  for (const reportOmitted of ['preview', 'too-long']) {
    const p = { ...purchase({ evidencePublication: 'native-read-back', reportOmitted }), stage: 'completed', layers: { ...purchase(null).layers, completedCopies: 'both-copies-verified' } };
    const labels = nativeSourceLabels(p, { directoryMode: 'public-directory-read' }, nativeTerms);
    assert.match(labels.limits, /Delivery and both completed copies verified\./, reportOmitted);
    assert.match(labels.banner, /Delivery and completion verified\./, reportOmitted);
  }
});
