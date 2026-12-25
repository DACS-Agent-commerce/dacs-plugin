// Loaded before the shipped entry in a child of entry-shutdown.test.mjs. Refuses to load anywhere else.
import { onCommand, send } from './state.mjs';

if (process.env.NODE_ENV !== 'test' || process.env.DACS_TEST_ENTRY_OBSERVATION !== '1') throw new Error('test process required');
await import('./loader.mjs');
process.on('message', onCommand);
// The channel alone must not keep the entry alive.
process.channel.unref();
send('entry-observation-ready');
