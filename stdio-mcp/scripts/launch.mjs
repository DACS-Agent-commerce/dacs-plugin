#!/usr/bin/env node
// Plugin launcher: runs the built server, or explains how to build it.
// (stdout is the MCP stream, so diagnostics go to stderr only.)
import { existsSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

// The printed command is for a POSIX shell (sh, bash, zsh). Single quotes keep every
// character literal there, so the folder is wrapped in them and each ' is written '\''.
const shQuote = (s) => `'${s.replaceAll("'", `'\\''`)}'`;

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const entry = join(root, 'dist', 'index.js');
const packed = existsSync(join(root, 'package.json')) && !existsSync(join(root, 'tsconfig.json'));

function missing(file, dependency = false) {
  const message = file ? `Missing or incorrect: ${file}.\n` : '';
  const command = packed ? 'npm ci --prefix buyer' : 'npm ci && npm ci --prefix buyer && npm run build';
  const instruction = dependency ? 'A package is missing or has the wrong version. Run:' : 'demos-mcp is not built yet. Run:';
  const repair = packed && !dependency
    ? 'demos-mcp is missing files or packages. Install the plugin again, then restart Claude Code (or run /mcp to reconnect).\n'
    : `${instruction}\n  cd ${shQuote(root)} && ${command}\nthen restart Claude Code (or run /mcp to reconnect).\n`;
  process.stderr.write(message + repair);
  process.exit(1);
}

if (!existsSync(entry) || !existsSync(join(root, 'node_modules', '@kynesyslabs', 'demosdk'))) missing();

function manifest(file, dependency = false) {
  try { return JSON.parse(readFileSync(join(root, file), 'utf8')); }
  catch { missing(file, dependency); }
}

let checking = 'buyer/scripts/stage-config.mjs';
try {
  const { stagedFiles } = await import('../buyer/scripts/stage-config.mjs');
  for (const href of stagedFiles().keys()) {
    checking = relative(root, fileURLToPath(href));
    if (!statSync(join(root, checking)).isFile()) missing(checking);
  }
} catch (error) {
  missing(error.path ? relative(root, error.path) : checking);
}

const { dependencies } = manifest('buyer/package.json');
const { packages } = manifest('buyer/package-lock.json');
for (const name of Object.keys(dependencies)) {
  const file = `buyer/node_modules/${name}/package.json`;
  const installed = manifest(file, true);
  const pin = packages[`node_modules/${name}`];
  if (!pin?.version || installed.name !== name || installed.version !== pin.version) missing(file, true);
}
await import(pathToFileURL(entry).href);
