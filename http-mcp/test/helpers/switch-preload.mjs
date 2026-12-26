import fs from 'node:fs';
import child from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
function started(stage) { fs.writeFileSync(process.env.SETUP_MARKER, stage); throw new Error(stage); }
fs.mkdtempSync = () => started('mirror setup');
child.spawnSync = () => started('test execution');
syncBuiltinESMExports();
