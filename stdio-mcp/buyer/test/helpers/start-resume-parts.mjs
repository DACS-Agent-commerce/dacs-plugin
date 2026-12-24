// Captures the parts that `createBuyerAdapter` passes to `createStartResume`, and forwards the call unchanged to the real factory.
// Import this module before anything loads `buyer-adapter.mjs`.
import { registerHooks } from 'node:module';

export const startResumeCalls = [];
export const lastStartResumeParts = () => startResumeCalls.at(-1)?.parts ?? null;

registerHooks({
  resolve(specifier, context, next) {
    const resolved = next(specifier, context);
    return specifier === './start-resume.mjs' && context.parentURL?.endsWith('/buyer/src/buyer-adapter.mjs')
      ? { ...resolved, url: `${resolved.url}?observe=start-resume` } : resolved;
  },
  load(url, context, next) {
    const [source, mode] = url.split('?observe=');
    if (mode !== 'start-resume') return next(url, context);
    return { format: 'module', shortCircuit: true, source: `
      import { createStartResume as realCreateStartResume } from '${source}';
      import { startResumeCalls } from '${import.meta.url}';
      export function createStartResume(parts) {
        const fn = realCreateStartResume(parts);
        const entry = { parts, fn, calls: 0 };
        startResumeCalls.push(entry);
        return function observedResumeStartStage(...args) { entry.calls++; return fn(...args); };
      }` };
  },
});
