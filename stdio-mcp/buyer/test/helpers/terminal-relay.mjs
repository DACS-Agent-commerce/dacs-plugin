// Runs one program on the private terminal that pty-launcher.py opened. The first message is {command, args, env}. The program gets the standard
// streams of this process and a message channel of its own. The parent gets {pid}, each {message} of the program and at its end {code, signal},
// and reads on descriptor 4 what the terminal shows. {sync: true} is answered once everything that the program sent before it is passed on.
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {createWriteStream} from 'node:fs';
import {ReadStream} from 'node:tty';

async function run({command, args, env}) {
  const program = spawn(command, args, {env, stdio: ['inherit', 'inherit', 'inherit', 'ipc']}), ended = Promise.all([once(program, 'exit'), once(program, 'disconnect')]);
  for (const event of ['SIGTERM', 'SIGHUP', 'disconnect']) process.on(event, () => program.kill('SIGKILL'));
  process.send({pid: program.pid});
  program.on('message', message => process.send({message}));
  new ReadStream(Number(process.env.DEMO_MASTER)).pipe(createWriteStream(null, {fd: 4}));
  const [[code, signal]] = await ended;
  process.send({code, signal}, () => process.exit());
}
process.on('message', given => {
  if (given.sync) setImmediate(() => process.send({synced: true})); else run(given);
});
