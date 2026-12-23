// The child side of a scenario fixture. It opens the store, says ready, waits for go, runs one scenario and answers once with plain data.
// A failure is answered by its code only; what went wrong in words goes to stderr, for the person who reads the test run.
import { once } from 'node:events';
import { openAdmittedService, requirePlainData } from './admitted-service.mjs';

// The approval page keeps no process alive, as in the server. The open connection to the parent does, until the answer is sent.
process.channel.ref();
const asked = once(process, 'message');
process.send({ type: 'started' });
const [{ scenario, job }] = await asked;
let service, answer;
try {
  service = await openAdmittedService(job);
  const go = once(process, 'message');
  process.send({ type: 'ready', storeProof: service.storeProof });
  await go;
  const { default: run } = await import(scenario);
  answer = { type: 'result', value: requirePlainData(await run(service.scenario)) };
} catch (error) {
  console.error(error);
  answer = { type: 'refused', code: typeof error?.code === 'string' ? error.code : 'scenario_failed' };
  service ??= error;
}
try { await service.close?.(); } catch (error) {
  console.error(error);
  answer = { type: 'refused', code: error.code ?? 'fixture_close_failed' };
}
const { storeProof, counts: fixtureCounts } = service;
process.send({ ...answer, storeProof, fixtureCounts }, () => process.disconnect());
