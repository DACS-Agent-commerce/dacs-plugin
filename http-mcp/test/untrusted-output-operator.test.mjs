import test from 'node:test';
import { checkMirror } from './helpers/output-mirror.mjs';

test('every operator export and direct terminal write has an inventory entry', async () => {
  const mutants = [
    ['src/ops/purchase-timeline.mjs', 'export const MAX_TIMELINE_LOG_BYTES', 'export function extraOpsExport() { return ""; }\nexport const MAX_TIMELINE_LOG_BYTES', 'ops-export:src/ops/purchase-timeline.mjs#extraOpsExport'],
    ['src/ops/purchase-timeline.mjs', 'export const MAX_TIMELINE_LOG_BYTES', "export * from './health.mjs';\nexport const MAX_TIMELINE_LOG_BYTES", 'ops-export:src/ops/purchase-timeline.mjs#*'],
    ['src/ops/purchase-timeline.mjs', 'export const MAX_TIMELINE_LOG_BYTES', "export * as nsExport from './health.mjs';\nexport const MAX_TIMELINE_LOG_BYTES", 'ops-export:src/ops/purchase-timeline.mjs#nsExport'],
    ['src/ops/purchase-timeline.mjs', 'export const MAX_TIMELINE_LOG_BYTES', 'export const { a: destructuredExport } = { a: 1 };\nexport const MAX_TIMELINE_LOG_BYTES', 'ops-export:src/ops/purchase-timeline.mjs#destructuredExport'],
    ['src/ops/purchase-timeline.mjs', 'export const MAX_TIMELINE_LOG_BYTES', 'export default function () { return ""; }\nexport const MAX_TIMELINE_LOG_BYTES', 'ops-export:src/ops/purchase-timeline.mjs#default'],
    ['src/ops/purchase-timeline.mjs', "import { closeSync, fstatSync, openSync, readSync } from 'node:fs';", "import { stderr } from 'node:process';\nimport { closeSync, fstatSync, openSync, readSync } from 'node:fs';", 'output-sink:src/ops/purchase-timeline.mjs#stderr'],
    ['src/ops/purchase-timeline.mjs', "import { closeSync, fstatSync, openSync, readSync } from 'node:fs';", "import { closeSync, fstatSync, openSync, readSync, writeSync } from 'node:fs';", 'output-sink:src/ops/purchase-timeline.mjs#writeSync'],
  ];
  await checkMirror([]);
  for (const [file, find, replace, diagnostic] of mutants) await checkMirror([{ file, find, replace }], diagnostic);
});
