// SDK purchases on: the native wallet relay is not mounted. The pinned client has the parts it needs (the fee ceiling
// and the evidence recorder subpath), but the server holds no buyer key and the keyless handoff is not wired.
import test from 'node:test';
import assert from 'node:assert/strict';
import * as installedClient from '@kynesyslabs/dacs-client';
import { DEVNET_NATIVE_RPC_PATH } from '@kynesyslabs/dacs-client';
import { requireNativeRelayParts } from '../src/sdk/switch-on.mjs';
import { switchOnHarness } from './helpers/switch-on-world.mjs';

const refusedWith = (code, message) => (error) => error.code === code && (message === undefined || error.message === message);

test('the pinned client leaves the native relay unmounted', async (t) => {
  // The installed root's positive decimal ceiling and the resolvable recorder subpath are recognised; the relay still refuses.
  await assert.rejects(requireNativeRelayParts(), refusedWith('native_relay_not_wired'));
  const recorderNamespace = await import('@kynesyslabs/dacs-client/purchase/evidence-recorder');
  await assert.rejects(requireNativeRelayParts({ recorderNamespace }), refusedWith('native_relay_not_wired'));
  // A missing or invalid part keeps its named refusal, in plain words.
  for (const PAID_WRITE_FEE_CEILING_OS of [undefined, '0', '1.5', 18000000000]) {
    await assert.rejects(requireNativeRelayParts({ clientNamespace: { ...installedClient, PAID_WRITE_FEE_CEILING_OS }, recorderNamespace }),
      refusedWith('sdk_part_missing', 'sdk_part_missing: client PAID_WRITE_FEE_CEILING_OS'), String(PAID_WRITE_FEE_CEILING_OS));
  }
  for (const absent of [null, {}, { createPurchaseEvidenceRecorder: 'not a function' }]) {
    await assert.rejects(requireNativeRelayParts({ recorderNamespace: absent }),
      refusedWith('sdk_part_missing', 'sdk_part_missing: evidence-recorder createPurchaseEvidenceRecorder'), JSON.stringify(absent));
  }
  const { h } = await switchOnHarness(t);
  assert.equal((await fetch(`${h.origin}${DEVNET_NATIVE_RPC_PATH}`)).status, 404);
});
