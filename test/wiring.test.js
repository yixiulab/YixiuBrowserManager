'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs'); const os = require('os'); const path = require('path');
const { EnvStore, BrowserManager, normalizeOrigins } = require('../src/core');

function tmpStore() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bm-wire-'));
  return new EnvStore(dir, { hostId: 'h1', hostName: 'H1' });
}
test('环境 vaultEntryId/syncOrigins/autoHeal/anchorExitIp 字段', () => {
  const s = tmpStore();
  const e = s.create({ name: 'TK', vaultEntryId: 9,
    syncOrigins: 'https://www.tiktok.com/, https://example.com bad',
    anchorExitIp: '1.2.3.4' });
  assert.equal(e.vaultEntryId, '9');
  assert.deepEqual(e.syncOrigins, ['https://www.tiktok.com', 'https://example.com']);
  assert.equal(e.autoHeal, true);
  const u = s.update(e.id, { vaultEntryId: '', autoHeal: false, syncOrigins: [] });
  assert.equal(u.vaultEntryId, ''); assert.equal(u.autoHeal, false);
  const c = s.copy(e.id);
  assert.equal(c.anchorExitIp, '1.2.3.4');
  assert.deepEqual(normalizeOrigins(null), []);
});
test('settings 同步目录/runner/语言持久化，口令不进store', () => {
  const s = tmpStore();
  s.setSettings({ syncDir: '/tmp/sync', runnerCommand: 'node',
    runnerArgs: ['r.js'], language: 'it', syncPassphrase: 'secret' });
  const g = s.getSettings();
  assert.equal(g.syncDir, '/tmp/sync'); assert.equal(g.language, 'it');
  assert.deepEqual(g.runnerArgs, ['r.js']);
  assert.ok(!JSON.stringify(s.data).includes('secret'));
});
test('buildArgs 带代理桥URL与CDP端口', () => {
  const s = tmpStore();
  const e = s.create({ name: 'A', proxy: { type: 'socks5', host: 'h', port: 1080,
    username: 'u', password: 'p' } });
  const mgr = new BrowserManager(s, {});
  const args = mgr.buildArgs(e, null, { proxyUrl: 'http://127.0.0.1:9999', cdpPort: 9333 });
  assert.ok(args.includes('--proxy-server=http://127.0.0.1:9999'));
  assert.ok(args.includes('--remote-debugging-port=9333'));
  assert.ok(!args.join(' ').includes('p@'));
});
