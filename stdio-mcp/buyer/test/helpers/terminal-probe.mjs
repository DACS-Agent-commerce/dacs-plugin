// Tells its parent how it was started: its whole environment, the files behind its open descriptors, its process number and that of its parent.
// It writes the text of its first argument to its terminal, repeats what it reads, and ends with its input. With a second argument it stays
// after that, also when its terminal is gone.
import {readdirSync, readlinkSync, writeFileSync} from 'node:fs';

const files = readdirSync('/proc/self/fd').flatMap(name => {
  try { return [readlinkSync(`/proc/self/fd/${name}`)]; } catch { return []; }
});
process.send({env: {...process.env}, files, pid: process.pid, parent: process.ppid});
if (process.argv[2]) writeFileSync('/dev/tty', process.argv[2]);
if (process.argv[3]) {
  process.on('SIGHUP', () => {});
  setInterval(() => {}, 60_000);
}
process.stderr.write('started');
process.stdin.pipe(process.stdout);
