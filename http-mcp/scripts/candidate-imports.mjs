import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

export async function inventory(candidate) {
  // These members are read from the root namespace, outside brace imports.
  const names = new Map([['@kynesyslabs/dacs-client', new Set([
    'createPurchaseService', 'createProtocolPurchases', 'PAID_WRITE_FEE_CEILING_OS',
  ])]]);
  for (const dir of ['src', 'bin', 'public']) {
    for (const path of readdirSync(dir, { recursive: true }).filter(file => file.endsWith('.mjs'))) {
      const imports = /(?:import|export)\s*\{([^{}]+)\}\s*from\s*['"](@kynesyslabs\/dacs(?:-client)?[^'"]*)['"]/g;
      for (const [, list, entry] of readFileSync(join(dir, path), 'utf8').matchAll(imports)) {
        const members = names.get(entry) ?? new Set();
        for (const field of list.split(',')) if (field.trim()) members.add(field.trim().split(/\s/)[0]);
        names.set(entry, members);
      }
    }
  }
  names.set('@kynesyslabs/dacs-client/purchase/wallet-bridge', ['createPurchaseWalletBridge']);
  names.set('@kynesyslabs/dacs-client/purchase/evidence-recorder', ['createPurchaseEvidenceRecorder']);
  const present = [], absent = [];
  for (const [entry, fields] of names) {
    const module = await candidate(entry);
    for (const field of fields) (module[field] === undefined ? absent : present).push(entry + '#' + field);
  }
  return { present: present.sort(), absent: absent.sort() };
}
