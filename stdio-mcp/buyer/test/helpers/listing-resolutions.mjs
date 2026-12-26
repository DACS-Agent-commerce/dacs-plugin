// Records the Listing reader's imports and the module selected by the preload.
import {registerHooks} from 'node:module';

const seen = [];
registerHooks({resolve(specifier, context, next) {
  const resolved = next(specifier, context);
  seen.push([context.parentURL, specifier, resolved.url]);
  return resolved;
}});
await import(process.env.READER);
const reader = seen.splice(0).filter(([parent]) => parent.startsWith('file:'));
const {PURCHASE_ADMISSION} = await import(process.env.REPLACED);
console.log(JSON.stringify({reader, replaced: seen[0][2], PURCHASE_ADMISSION}));
