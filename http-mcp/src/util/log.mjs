// Structured logger that never prints tokens, signatures or request bodies.
// Each event prints only its listed fields, cleaned and bounded (log-scrub.mjs).
import { displayText } from './display-text.mjs';
import { LOG_NOT_LOGGED, scrubFields } from './log-scrub.mjs';

const LEVELS = { debug: 10, info: 20, warn: 30, error: 40, silent: 100 };

export function createLogger({ level = 'info', sink = (line) => process.stderr.write(`${line}\n`) } = {}) {
  const threshold = LEVELS[level] ?? LEVELS.info;
  const emit = (lvl) => (event, fields) => {
    if (LEVELS[lvl] < threshold) return;
    sink(JSON.stringify({ at: new Date().toISOString(), level: lvl, event: typeof event === 'string' ? displayText(event) : LOG_NOT_LOGGED, ...scrubFields(fields, event) }));
  };
  return { debug: emit('debug'), info: emit('info'), warn: emit('warn'), error: emit('error') };
}
