// Loaded with --import into a program that a test starts: it refuses every connection to a host outside this machine. When the
// program exits, it writes the refused hosts as a JSON list to the file that REFUSED_HOSTS_FILE names.
import { writeFileSync } from 'node:fs';
import net from 'node:net';

const LOOPBACK = /^(?:localhost|127(?:\.\d{1,3}){3}|\[?::1\]?)$/;
const refused = [], { connect } = net.Socket.prototype;

// The forms of Socket.connect: options (alone or in Node's own argument list), a port with an optional host, or a local path.
function hostOf([first, second]) {
  const options = Array.isArray(first) ? first[0] : first;
  if (options !== null && typeof options === 'object') return options.path ? 'localhost' : options.host ?? 'localhost';
  return /^\d+$/.test(String(first)) && typeof second === 'string' ? second : 'localhost';
}

net.Socket.prototype.connect = function loopbackConnect(...args) {
  const host = String(hostOf(args));
  if (LOOPBACK.test(host)) return connect.apply(this, args);
  refused.push(host);
  throw new Error(`TEST: a connection outside this machine is refused: ${host}`);
};

process.on('exit', () => writeFileSync(process.env.REFUSED_HOSTS_FILE, JSON.stringify(refused)));
