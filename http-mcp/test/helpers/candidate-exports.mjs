// Run inside an installed project: argument 2 is { entry: [names] }. Prints the entries that do not load and the names they lack.
import { createRequire } from 'node:module';

const missing = [];
for (const [entry, names] of Object.entries(JSON.parse(process.argv[2]))) {
  try {
    const loaded = await import(entry);
    missing.push(...names.filter((name) => loaded[name] === undefined).map((name) => `${entry} ${name}`));
  } catch (error) {
    missing.push(`${entry} (${error.code ?? error.message})`);
  }
}
let sqlite = 'absent';
try { createRequire(import.meta.url).resolve('better-sqlite3'); sqlite = 'resolves'; } catch { /* not installed */ }
console.log(JSON.stringify({ missing, sqlite }));
