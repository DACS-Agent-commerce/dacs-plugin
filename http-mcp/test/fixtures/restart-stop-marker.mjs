import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { loadConfig } from '../../src/config.mjs';
import { createApp } from '../../src/app.mjs';
import { createLogger } from '../../src/util/log.mjs';
const [, , dataDir, purchaseId] = process.argv;
const config = loadConfig({ DACS_PUBLIC_ORIGIN: 'http://127.0.0.1:9', DACS_ALLOW_INSECURE_LOCALHOST: '1', DACS_OAUTH_COOKIE_KEYS: 'k'.repeat(64), DACS_DATA_DIR: dataDir });
const app = await createApp({ config, logger: createLogger({ level: 'error', sink: () => {} }) });
try {
  const row = app.db.prepare('SELECT * FROM stop_suspensions WHERE operation_id = ?').get(purchaseId);
  const star = app.db.prepare("SELECT * FROM stop_suspensions WHERE operation_id = '*'").get();
  assert.ok(row, 'existing purchase suspended at restart');
  assert.ok(star, 'process-wide suspension recorded at restart');
  assert.equal(existsSync(join(dataDir, 'KILL.unrecorded')), false, 'marker removed once rows are committed');
} finally { await app.close(); }
