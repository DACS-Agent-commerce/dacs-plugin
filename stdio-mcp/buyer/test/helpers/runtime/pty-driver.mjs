import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { ReadStream } from 'node:tty';
const master = Number(process.env.DEMO_MASTER);
const s = new ReadStream(master);
let stdout = '', stderr = '', shown = '';
s.on('data', c => { shown += c.toString('utf8'); });
s.on('error', () => {});
const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', '--import', process.env.HOOK_FILE, process.env.ENTRY_PATH, process.env.PURCHASE_ID], {
  env: JSON.parse(process.env.CHILD_ENV), timeout: 55_000, stdio: ['pipe', 'pipe', 'pipe'],
});
child.stdout.on('data', c => { stdout += c; });
child.stderr.on('data', c => { stderr += c; });
child.stdin.end();
const [code] = await once(child, 'close');
await new Promise(r => setTimeout(r, 20));
process.stdout.write(JSON.stringify({ code, stdout, stderr, shown }) + '\n', () => process.exit(0));
