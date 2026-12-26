// Test observation wrappers for public/portal-intent/start.mjs: records the exact clock function passed to
// createIntentGate, createStage5 and runStart while delegating every call to the real modules unchanged.
import { createStage5 as realCreateStage5 } from '../../public/portal-intent/create-stage.mjs';
export { createEffectLane } from '../../public/portal-intent/create-stage.mjs';
import { createIntentGate as realCreateIntentGate } from '../../public/portal-intent/gate.mjs';
import { runStart as realRunStart } from '../../public/portal-intent/start-flow.mjs';

export const recordedClocks = { gate: null, stage: null, runStart: null };

export function resetRecordedClocks() {
  recordedClocks.gate = null;
  recordedClocks.stage = null;
  recordedClocks.runStart = null;
}

export function createIntentGate(options) {
  recordedClocks.gate = options?.now;
  return realCreateIntentGate(options);
}

export function createStage5(options) {
  recordedClocks.stage = options?.now;
  return realCreateStage5(options);
}

export function runStart(options) {
  recordedClocks.runStart = options?.now;
  return realRunStart(options);
}
