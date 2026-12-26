import test from 'node:test';
import { checkMirror } from './helpers/output-mirror.mjs';
const purchasePath = '/portal/api/purchase/:id';

test('the inventory checks route chains, reply fields and response headers', async () => {
  const mutants = [
    ['src/portal/start-intent.mjs', '{ delegation: draftOf(p) });', '{ echo: p, delegation: draftOf(p) });', 'portal:POST ' + purchasePath + '/intent/begin#answer.echo'],
    ['src/portal/stop-state.mjs', 'return router;', "router.route('/portal/api/extra').get((_req, res) => res.json({})).post((_req, res) => res.json({})); return router;", 'route:GET /portal/api/extra'],
    ['src/portal/stop-state.mjs', "res.set('cache-control', 'no-store').json({ stopped: blocked });", "res.set('cache-control', 'no-store').set('x-extra', '1').json({ stopped: blocked });", 'header:src/portal/stop-state.mjs#set:x-extra'],
    ['src/portal/stop-state.mjs', "res.set('cache-control', 'no-store').json({ stopped: blocked });", "res.cookie('x-extra', '1').set('cache-control', 'no-store').json({ stopped: blocked });", 'header:src/portal/stop-state.mjs#cookie:x-extra'],
    ['src/portal/stop-state.mjs', "res.set('cache-control', 'no-store').json({ stopped: blocked });", "res.type('text/plain').set('cache-control', 'no-store').json({ stopped: blocked });", 'header:src/portal/stop-state.mjs#type:content-type'],
    ['src/app.mjs', "app.use((_req, res) => res.status(404).json({ error: 'not_found' }));", "app.use((req, res) => { res.setHeader(req.headers['x-name'], '1'); res.status(404).json({ error: 'not_found' }); });", 'header:src/app.mjs#setHeader:<dynamic>'],
  ];
  await checkMirror([]);
  for (const [file, find, replace, diagnostic] of mutants) await checkMirror([{ file, find, replace }], diagnostic);
  await checkMirror([
    { file: 'src/portal/start-intent.mjs', find: "router.post('/portal/api/purchase/:id/intent/begin',", replace: "router.route('/portal/api/purchase/:id/intent/begin').post(" },
    { file: 'src/portal/start-intent.mjs', find: '{ delegation: draftOf(p) });', replace: '{ echo: p, delegation: draftOf(p) });' },
  ], 'portal:POST ' + purchasePath + '/intent/begin#answer.echo');
});
