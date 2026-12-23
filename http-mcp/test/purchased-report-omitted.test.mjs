import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { purchasedReportView, reportCanonicalJson, reportSha256Hex, PURCHASED_REPORT_SCRIPT } from '../public/portal/purchased-report.mjs';

const reasonOf = (view) => view.rows.find(([label]) => label === 'Reason')?.[1];

function sampleProjection() {
  const report = {
    kind: 'dacs-chatgpt-plugin/devnet-purchased-report',
    title: 'TEST purchased report',
    producer: 'TEST producer',
    content: { mediaType: 'text/plain; charset=utf-8', text: 'TEST signed report text' },
  };
  const hash = reportSha256Hex(reportCanonicalJson(report));
  return {
    stage: 'delivery-ready',
    sellerAgent: 'TEST seller',
    substrate: 'TEST demo',
    layers: { service: 'test-report-delivered-and-verified', completedCopies: 'not-exchanged' },
    delivery: {
      status: 'delivery-ready',
      substrate: 'source-native-one-node-delivery',
      deliverableRef: { anchor: { kind: 'storage-program', locator: 'dacs4:deliverable:TEST-job:3' }, contentHash: hash },
      payloadHash: hash,
      report,
    },
  };
}

function omittedProjection(reportOmitted, extra = {}) {
  const p = sampleProjection();
  delete p.delivery.report;
  p.delivery.reportOmitted = reportOmitted;
  return { ...p, ...extra };
}

test('omitted report reasons distinguish preview, too-long without preview, and hash mismatch', () => {
  const preview = purchasedReportView(omittedProjection('preview'));
  assert.equal(preview.available, false);
  assert.equal(reasonOf(preview), JSON.stringify('The report is too long to show here. The assistant can read the beginning of it with the purchase status.'));

  const tooLong = purchasedReportView(omittedProjection('too-long'));
  assert.equal(tooLong.available, false);
  assert.equal(reasonOf(tooLong), JSON.stringify('The report is too long to show here.'));
  assert.doesNotMatch(reasonOf(tooLong), /assistant|beginning/i);

  const mismatch = purchasedReportView(omittedProjection('hash-mismatch'));
  assert.equal(mismatch.available, false);
  assert.equal(reasonOf(mismatch), JSON.stringify('The report bytes do not match the verified SHA-256, so they are not shown.'));
});

test('purchasedReportView flags hashMismatch only for a shaped report whose bytes disagree with its SHA-256', () => {
  const matching = sampleProjection();
  assert.equal(purchasedReportView(matching).available, true);
  assert.equal(purchasedReportView(matching).hashMismatch, undefined);

  const altered = sampleProjection();
  altered.delivery.report.content.text += ' altered';
  const mismatch = purchasedReportView(altered);
  assert.equal(mismatch.available, false);
  assert.equal(mismatch.hashMismatch, true);
  assert.equal(reasonOf(mismatch), JSON.stringify('The report bytes do not match the verified SHA-256, so they are not shown.'));

  for (const mutate of [
    (p) => { p.stage = 'delivery-rejected'; },
    (p) => { p.layers.service = 'not-delivered'; },
    (p) => { p.delivery.report.kind = 'other'; },
    (p) => { p.delivery.deliverableRef.contentHash = 'bad'; },
  ]) {
    const unshaped = sampleProjection();
    unshaped.delivery.report.content.text += ' altered';
    mutate(unshaped);
    const view = purchasedReportView(unshaped);
    assert.equal(view.available, false);
    assert.equal(view.hashMismatch, undefined);
  }
});

test('unknown reportOmitted values are ignored, explicit errors take precedence, and the embedded script matches', () => {
  for (const value of [true, 'other', 'toString', null, undefined]) {
    const view = purchasedReportView(omittedProjection(value, { next: 'Check status later.' }));
    assert.equal(view.available, false);
    assert.equal(reasonOf(view), JSON.stringify('Check status later.'));
  }

  const failed = purchasedReportView(omittedProjection('preview'), 'Fresh purchase status read failed');
  assert.equal(failed.available, false);
  assert.equal(reasonOf(failed), JSON.stringify('Fresh purchase status read failed'));

  const context = vm.createContext({});
  vm.runInContext(PURCHASED_REPORT_SCRIPT, context);
  for (const kind of ['preview', 'too-long', 'hash-mismatch']) {
    const input = omittedProjection(kind);
    context.input = input;
    const embedded = vm.runInContext('purchasedReportView(input)', context);
    assert.equal(reasonOf(embedded), reasonOf(purchasedReportView(input)), kind);
    assert.match(reasonOf(embedded), /^"The report /, kind);
  }
});
