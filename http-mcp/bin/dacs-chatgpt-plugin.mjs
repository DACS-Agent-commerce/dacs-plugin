#!/usr/bin/env node
// Starts the DACS ChatGPT plugin server. Configuration comes only from the
// environment (see .env.example); nothing here reads wallet or credential files.
import { loadConfig } from '../src/config.mjs';
import { checkStoreDirectories } from '../src/store/database.mjs';
import { createApp } from '../src/app.mjs';
import { createLogger } from '../src/util/log.mjs';
import { createEnabledApp, startupFailure } from '../src/sdk/enabled-bin-startup.mjs';
import { prepareSwitchOnOwner } from '../src/sdk/switch-on.mjs';

// Resolve once before configuration. Only an absent subpath allows a passive start without a recorder.
let recorderNamespace = null;
try {
  recorderNamespace = await import('@kynesyslabs/dacs-client/purchase/evidence-recorder');
} catch (error) {
  if (error?.code !== 'ERR_PACKAGE_PATH_NOT_EXPORTED') throw error;
}

// A refused setting, node connection or startup check ends the process with one line and status 2, before any
// listener; any other error keeps its stack. With SDK purchases on, the app is built over the one node connection
// and the namespace imported above, and resolves only after its bounded startup binding has settled.
let config;
let logger;
let app;
let close;
try {
  config = loadConfig(process.env, { recorderNamespace });
  const warning = checkStoreDirectories(config);
  logger = createLogger({ level: config.logLevel });
  ({ app, close } = config.sdkPurchases === 'on'
    ? await createEnabledApp({ config, recorderNamespace, prepareSwitchOnOwner, createApp, logger })
    : await createApp({ config, logger, recorderNamespace }));
  if (warning) process.stderr.write(`${warning}\n`);
} catch (error) {
  const line = startupFailure(error);
  if (line === null) throw error;
  process.stderr.write(`${line}\n`);
  process.exit(2);
}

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
