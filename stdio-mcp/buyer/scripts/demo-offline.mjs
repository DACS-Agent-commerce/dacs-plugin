#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import './stage-config.mjs';
const args = process.argv.slice(2);
if (process.exitCode) {
  // The staging step has already said which file is missing.
} else if (args.length > 1 || (args.length && args[0] !== '--fail')) {
  console.error('Usage: node buyer/scripts/demo-offline.mjs [--fail]');
  process.exitCode = 1;
} else {
  const path = name => fileURLToPath(new URL(name, import.meta.url));
  const child = spawnSync('python3', [path('./demo-pty.py'), process.execPath, path('../src/demo.mjs'), ...args],
    { stdio: 'inherit', env: { PATH: process.env.PATH, TMPDIR: process.env.TMPDIR } });
  process.exitCode = child.status ?? 1;
}
