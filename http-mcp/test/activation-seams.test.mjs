// The SDK purchase parts read from the client namespace, and the refusal object handed on in place of a purchase reader or service.
import test from 'node:test';
import assert from 'node:assert/strict';
import * as installedClient from '@kynesyslabs/dacs-client';
import * as installedNodeWallet from '@kynesyslabs/dacs-client/node-wallet';
import { createRefusalObject, readActivationSeams } from '../src/sdk/activation-seams.mjs';
import { OperationError } from '../src/operations.mjs';

const RECORDER = { part: 'evidence-recorder', name: 'createPurchaseEvidenceRecorder' };
// The functions a buyer session's native inputs are made with, in their order: the first two are the node wallet's, the last the receipt subpath's.
const NATIVE = [{ part: 'keyless-evidence-source', name: 'createKeylessEvidenceSource' }, ...['admitTp1Authority', 'createDevnetNativeCommitmentCapability',
  'createNativePaymentEvidenceConsumer', 'createDemDeliveryContextRouteCaller', 'createNativeDemDeliveryCapability', 'createAuthenticatedReceiptReader'].map((name) => ({ part: 'dacs-client', name }))];

test('the activation seams read the evidence recorder only from its subpath namespace and name it as missing when that is absent', () => {
  const installed = readActivationSeams();
  assert.equal(installed.evidenceRecorderFactory, null);
  assert.deepEqual(installed.missing, [RECORDER]);
  const recorderFactory = () => ({});
  const rootOnly = readActivationSeams({ ...installedClient, createPurchaseEvidenceRecorder: recorderFactory });
  assert.equal(rootOnly.evidenceRecorderFactory, null, 'a root export is not the recorder subpath');
  assert.deepEqual(rootOnly.missing, [RECORDER]);
  const subpath = readActivationSeams(installedClient, { recorderNamespace: { createPurchaseEvidenceRecorder: recorderFactory } });
  assert.equal(subpath.evidenceRecorderFactory, recorderFactory);
  assert.deepEqual(subpath.missing, []);
  assert.deepEqual(readActivationSeams(installedClient, { recorderNamespace: null }).missing, [RECORDER], 'an absent subpath');
  assert.deepEqual(readActivationSeams(installedClient, { recorderNamespace: { createPurchaseEvidenceRecorder: 'not a function' } }).missing, [RECORDER],
    'a non-function under the name is absent');
});

test('the activation seams read the keyless purchase source from the node wallet namespace and name it as missing when that is absent', () => {
  const KEYLESS = { part: 'keyless-purchase-source', name: 'createKeylessPurchaseSource' };
  assert.equal(typeof installedNodeWallet.createKeylessPurchaseSource, 'function', 'the installed pin has the part');
  assert.equal(readActivationSeams().keylessPurchaseSource, installedNodeWallet.createKeylessPurchaseSource, 'with no namespace the installed one is read');
  const keylessPurchaseSource = () => ({});
  const given = readActivationSeams(installedClient, { nodeWalletNamespace: { createKeylessPurchaseSource: keylessPurchaseSource } });
  assert.equal(given.keylessPurchaseSource, keylessPurchaseSource);
  assert.equal(given.missing.some(({ part }) => part === KEYLESS.part), false);
  const { PAID_WRITE_FEE_CEILING_OS, ...rootWithoutCeiling } = installedClient;
  assert.equal(typeof PAID_WRITE_FEE_CEILING_OS, 'string');
  for (const nodeWalletNamespace of [{}, { createKeylessPurchaseSource: 'not a function' }, null]) {
    const absent = readActivationSeams(rootWithoutCeiling, { recorderNamespace: null, bridgeNamespace: null, nodeWalletNamespace });
    assert.equal(absent.keylessPurchaseSource, null);
    assert.deepEqual(absent.missing, [{ part: 'fee ceiling', name: 'PAID_WRITE_FEE_CEILING_OS' }, RECORDER,
      { part: 'wallet bridge', name: 'createPurchaseWalletBridge' }, KEYLESS, ...NATIVE.slice(0, 2)], String(nodeWalletNamespace));
  }
  const none = readActivationSeams({}, { bridgeNamespace: null, nodeWalletNamespace: null, receiptsNamespace: null });
  assert.deepEqual(none.missing.slice(4), NATIVE, 'the native session functions come after every earlier part');
  assert.deepEqual(Object.entries(none).filter(([name, value]) => name !== 'missing' && value !== null), []);
});

test('the refusal object has exactly the listed names; passive names refuse not_configured naming the missing part and active names refuse sdk_purchases_off, with no state kept', async () => {
  const passive = ['status', 'portalOperation'];
  const active = ['prepare', 'cancel', 'reportWalletResult'];
  const refusal = createRefusalObject({ passive, active, missing: RECORDER });
  assert.deepEqual(Object.keys(refusal).sort(), [...passive, ...active].sort());
  assert.ok(Object.isFrozen(refusal));
  for (const name of passive) {
    // A passive reader answers synchronously, so its refusal is thrown at the call, which also rejects an awaiting caller.
    assert.throws(() => refusal[name]({ operationId: 'op_1' }), (error) => error instanceof OperationError && error.code === 'not_configured' && error.message === 'sdk_part_missing: evidence-recorder createPurchaseEvidenceRecorder', name);
  }
  const partOnly = createRefusalObject({ passive: ['status'], active: [], missing: { part: 'P19' } });
  assert.throws(() => partOnly.status(), (error) => error.code === 'not_configured' && error.message === 'sdk_part_missing: P19' && error.details.name === undefined, 'a part with no public name is named by its part alone');
  for (const name of active) {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      await assert.rejects(refusal[name]({ operationId: 'op_1' }), (error) => error instanceof OperationError && error.code === 'sdk_purchases_off', name);
    }
  }
  assert.deepEqual(Object.keys(refusal).sort(), [...passive, ...active].sort(), 'refusing changes nothing on the object');
});

test('a name listed as both passive and active is refused when the refusal object is built', () => {
  assert.throws(() => createRefusalObject({ passive: ['status'], active: ['status'], missing: RECORDER }), TypeError);
});

test('the fee ceiling reads missing unless it is a positive decimal string', () => {
  const recorderNamespace = { createPurchaseEvidenceRecorder() {} };
  for (const value of [undefined, null, 18000000000, 0, '0', '01', '-1', '1.5', '18 DEM', '18e9', ' 1', '']) {
    const parts = readActivationSeams({ ...installedClient, PAID_WRITE_FEE_CEILING_OS: value }, { recorderNamespace });
    assert.deepEqual(parts.missing, [{ part: 'fee ceiling', name: 'PAID_WRITE_FEE_CEILING_OS' }], String(value));
    assert.equal(parts.feeCeilingOs, null);
  }
  for (const value of ['1', '18000000000']) {
    const parts = readActivationSeams({ ...installedClient, PAID_WRITE_FEE_CEILING_OS: value }, { recorderNamespace });
    assert.deepEqual(parts.missing, []);
    assert.equal(parts.feeCeilingOs, value);
  }
});

test('the wallet bridge is read only from the bridge namespace and is not read when none is given', () => {
  const root = { ...installedClient, get createPurchaseWalletBridge() { throw new Error('read the client root'); } };
  const recorderNamespace = { createPurchaseEvidenceRecorder() {} };
  const config = readActivationSeams(root, { recorderNamespace });
  assert.equal(config.walletBridgeFactory, null);
  assert.deepEqual(config.missing, []);
  for (const bridgeNamespace of [null, {}, { createPurchaseWalletBridge: true }]) {
    const parts = readActivationSeams(root, { recorderNamespace, bridgeNamespace });
    assert.equal(parts.walletBridgeFactory, null);
    assert.deepEqual(parts.missing, [{ part: 'wallet bridge', name: 'createPurchaseWalletBridge' }]);
  }
  const bridgeNamespace = { createPurchaseWalletBridge() {} };
  const parts = readActivationSeams(root, { recorderNamespace, bridgeNamespace });
  assert.equal(parts.walletBridgeFactory, bridgeNamespace.createPurchaseWalletBridge);
  assert.deepEqual(parts.missing, []);
});
