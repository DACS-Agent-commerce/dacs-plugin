import { registerHooks } from 'node:module';
import { writeFileSync } from 'node:fs';
const seen = [];
registerHooks({ resolve(specifier, context, next) { const r = next(specifier, context); seen.push([context.parentURL ?? '', r.url]); return r; } });
process.on('exit', () => writeFileSync(process.env.RESOLUTIONS, JSON.stringify(seen)));
