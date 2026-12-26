// What the shipped entry did, as its own imports saw it, and the commands of the test that started it. Test processes only.

export const observation = {
  redirects: { runtime: false, entryEvents: false, stdio: false, mcp: false, tools: false, fees: false, terminal: false },
  factories: [], ports: [], buyRefusals: [], transports: [], handlers: {}, wiring: [], leftBeforeListener: false, foreignRequests: 0, permitEntries: 0, events: [],
};
/** The parts behind the numbers above. They never leave this process. */
export const live = { callbacks: new Map(), transport: null, walletLocks: [] };
/** What the test asked for: `factoryClose` and `transportClose` as 'reject', `holdDone`, `holdImport`, `holdClose`. */
export const armed = {};
const holds = new Map();

/** Record one permit entry without keeping permit or request bytes. */
export function notePermitEntry() { observation.permitEntries++; }

/** Tell the test about one moment, with everything seen until then. */
export const send = (kind, extra = {}) => { process.send({ kind, snapshot: { ...structuredClone(observation), walletLocks: live.walletLocks.map(locked => locked()) }, ...extra }); };
/** The same for one of the ordered events. */
export function note(event) { observation.events.push(event); send(event); }

/** Wait for the command `release`. One timer keeps the process until then. */
export function held(release) {
  const timer = setInterval(() => {}, 1000);
  return new Promise(resolve => { holds.set(release, () => { clearInterval(timer); resolve(); }); });
}
const letGo = release => { holds.get(release)?.(); return true; };

const commands = {
  snapshot: () => true,
  arm(options) { Object.assign(armed, options); return true; },
  releaseDone: () => letGo('releaseDone'),
  releaseImport: () => letGo('releaseImport'),
  releaseClose: () => letGo('releaseClose'),
  callHandler: ({ name, args }) => live.callbacks.get(name)(args, {}),
  notifyClose() { live.transport.onclose(); return true; },
  async closeTransport() { await live.transport.close(); return true; },
  async agreement({ jobId, logicalAddress, saved }) {
    const { doubles } = await import('../purchase-doubles.mjs');
    doubles.agreements.set(jobId, saved).set(logicalAddress, saved);
    return true;
  },
};
/** Run one command and answer it. An unknown one gets no answer, so the test ends by its time limit. */
export async function onCommand({ id, command, input }) {
  if (!Object.hasOwn(commands, command)) return;
  let result;
  try { result = await commands[command](input); } catch { result = 'command failed'; }
  send('entry-observation-answer', { id, result });
}
