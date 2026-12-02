#!/usr/bin/env node
// Starts the DACS ChatGPT plugin server. Configuration comes only from the
// environment (see .env.example); nothing here reads wallet or credential files.
import { loadConfig, ConfigError } from '../src/config.mjs';
import { createApp } from '../src/app.mjs';
import { createLogger } from '../src/util/log.mjs';

// With SDK purchases on, the evidence recorder comes only from its package subpath, imported once before the
// configuration is read. A client without that subpath leaves the namespace null, which loadConfig refuses as the
// missing recorder part; any other import error stops the bin with its own cause. Off imports nothing.
let recorderNamespace = null;
if (process.env.DACS_SDK_PURCHASES === 'on') {
  try {
    recorderNamespace = await import('@kynesyslabs/dacs-client/purchase/evidence-recorder');
  } catch (error) {
    if (error?.code !== 'ERR_PACKAGE_PATH_NOT_EXPORTED') throw error;
  }
}

let config;
try {
  config = loadConfig(process.env, { recorderNamespace });
} catch (error) {
  if (error instanceof ConfigError) {
    process.stderr.write(`configuration error: ${error.message}\n`);
    process.exit(2);
  }
  throw error;
}

const logger = createLogger({ level: config.logLevel });
const { app, close } = await createApp({ config, logger });
const server = app.listen(config.port, config.host, () => {
  const address = server.address();
  logger.info('listening', { host: address.address, port: address.port, mcp: config.mcpUrl, authMode: config.authMode });
});
server.requestTimeout = 60_000;
server.headersTimeout = 20_000;

let stopping = false;
async function shutdown(signal) {
  if (stopping) return;
  stopping = true;
  logger.info('shutdown', { signal });
  const force = setTimeout(() => process.exit(1), 10_000);
  force.unref();
  server.close(async () => {
    await close().catch((error) => logger.error('shutdown_error', { message: error.message }));
    process.exit(0);
  });
  server.closeIdleConnections?.();
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
