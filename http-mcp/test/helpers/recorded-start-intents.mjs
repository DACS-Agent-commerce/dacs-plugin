// What src/sdk/switch-on.mjs gets for ../portal/start-intent.mjs while the resolve hook of ./live-start-world.mjs is in
// place: the real module with every export, and a createStartIntents that the shared boot records. Nothing else imports it.
import { createStartIntents as realStartIntents } from '../../src/portal/start-intent.mjs';
import { recordStartIntents } from './live-start-world.mjs';

export * from '../../src/portal/start-intent.mjs';
export const createStartIntents = (options) => recordStartIntents(realStartIntents, options);
