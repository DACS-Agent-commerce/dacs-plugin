import { appendFileSync } from 'node:fs';
import { createServer } from 'node:http';

appendFileSync('starts', process.env.DACS_DATA_DIR + '\n');
const server = createServer((req, res) => {
  res.writeHead(req.url === '/health' ? 200 : 404);
  res.end();
  const stop = req.headers['x-stop-after-health'];
  if (stop === 'cookie') process.stderr.write(process.env.DACS_OAUTH_COOKIE_KEYS);
  if (stop) server.close();
}).listen(Number(process.env.PORT), '127.0.0.1');
