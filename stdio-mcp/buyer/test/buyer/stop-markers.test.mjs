// Exercise each stop path with the other markers absent. Each case opens a fresh wallet and state directory.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { createFactoryWorld, forget, observed, settle } from '../helpers/factory-world.mjs';

const entries = {
  'an empty file': file => fs.writeFileSync(file, ''),
  'a file with contents': file => fs.writeFileSync(file, 'stop'),
  'a link to a file': (file, w) => fs.symlinkSync(w.keystorePath, file),
  'a directory': file => fs.mkdirSync(file, { mode: 0o700 }),
  'a dangling link': file => fs.symlinkSync(file + '.missing', file),
  'a pipe': file => execFileSync('mkfifo', ['-m', '600', file], { timeout: 5000 }),
  ENAMETOOLONG: null,
  EACCES: null,
};

function row(w, id) {
  const db = new DatabaseSync(w.keystorePath + '.purchases.sqlite', { readOnly: true });
  try { return db.prepare('SELECT * FROM operations WHERE id = ?').get(id); } finally { db.close(); }
}

function observe(t, marker, error, w) {
  const seen = [], opened = [], mocks = [];
  for (const name of ['lstatSync', 'realpathSync', 'openSync', 'readFileSync']) {
    const original = fs[name];
    mocks.push(t.mock.method(fs, name, (path, ...args) => {
      if (path === marker) {
        if (name === 'openSync' || name === 'readFileSync') {
          opened.push(name);
          throw Error('marker contents requested');
        }
        if (name === 'lstatSync') {
          seen.push('marker');
          if (error) throw Object.assign(Error('probe failed'), { code: error });
        }
      }
      const result = original(path, ...args);
      if (name === 'lstatSync' && path === w.stateDir) seen.push('state');
      if (name === 'realpathSync' && path === w.keystorePath) seen.push('keystore');
      return result;
    }));
  }
  syncBuiltinESMExports();
  return { seen, opened, restore() { for (const method of mocks) method.mock.restore(); syncBuiltinESMExports(); } };
}

for (const besideKeys of [false, true]) for (const name of ['KILL', 'STOP']) {
  const path = name + (besideKeys ? ' beside the keystore' : ' in the state folder');
  for (const kind of ['no entry', ...Object.keys(entries), 'a linked state folder', 'a missing folder or keystore']) {
    test(path + ' with ' + kind, async t => {
      forget();
      const linked = kind === 'a linked state folder';
      const w = await createFactoryWorld(t, { answer: () => 'deny', openInitial: !linked });
      const parent = join(w.dir, 'parent');
      if (linked) fs.symlinkSync(w.dir, parent);
      const { factory } = linked ? w.openFactory({ changes: { stateDir: join(parent, 'state') } }) : w;
      const { adapter, readers } = await factory.get();
      const { guards, page } = observed.calls.createBuyerAdapter[0].args[0];
      const stopped = factory.stoppedCallback(), marker = join(besideKeys ? w.keyDir : w.stateDir, name);
      assert.equal(stopped(), false);
      assert.equal(guards.effectsStoppedReason(), null);
      const effects = w.effects();
      if (kind === 'no entry') {
        const view = await adapter.buy(w.request);
        assert.equal(view.outcome.code, 'approval_declined');
        assert.equal(w.links.length, 1);
        assert.ok(!readers.operation(view.purchaseId).state.protocol.sellerSuspension);
        const saved = row(w, view.purchaseId);
        assert.equal(saved.status, view.status);
        await factory.close();
        assert.deepEqual(row(w, view.purchaseId), saved);
        assert.deepEqual(w.effects(), effects);
        return;
      }

      const { service, accountId } = observed.calls.buildPurchaseService[0].made;
      const { operation } = await service.prepare({ accountId, ...w.request, protocol: 'dacs-sr2-wallet-agreement', idempotencyKey: 'prior-order' });
      const saved = row(w, operation.id), reserved = w.reserved();
      const refused = async () => {
        assert.equal(stopped(), true, 'the factory observes the stop');
        assert.equal(guards.effectsStoppedReason(), 'kill');
        await assert.rejects(page.prepare({ expiresAt: w.clock.now() + 60_000, stopped: () => false }), /Writes are stopped/);
        assert.equal((await settle(adapter.buy(w.request))).code, 'writes_stopped');
      };
      if (Object.hasOwn(entries, kind)) {
        const create = entries[kind];
        create?.(marker, w);
        const probe = observe(t, marker, create ? null : kind, w);
        try {
          await refused();
          assert.deepEqual(probe.seen.slice(0, 3), ['state', 'keystore', 'marker']);
          assert.deepEqual(probe.opened, []);
        } finally { probe.restore(); }
      } else {
        const file = !linked && besideKeys ? w.keystorePath : w.stateDir;
        const moved = file + '.moved';
        fs.renameSync(file, moved);
        try {
          if (linked) fs.symlinkSync(moved, file);
          await refused();
          if (!linked) {
            if (file === w.keystorePath) fs.symlinkSync(file, file);
            else fs.writeFileSync(file, '');
            await refused();
          }
        } finally {
          fs.rmSync(file, { force: true });
          fs.renameSync(moved, file);
        }
      }
      await factory.close();
      assert.deepEqual([w.links, w.effects(), w.reserved()], [[], effects, reserved]);
      assert.deepEqual(row(w, operation.id), saved);
    });
  }
}
