// 第二阶段实机验证：主宿主机锚定/指纹对齐/代理批量导入/窗口列表平铺聚焦
// 用法: node scripts/verify2.mjs [数据目录] [Chrome路径]，只开 example.com
import { createRequire } from 'module';
import path from 'path';
const require = createRequire(import.meta.url);
const { EnvStore, BrowserManager } = require('../src/core.js');
const dataDir = process.argv[2] || path.join(process.cwd(), 'verify2-data');
const store = new EnvStore(dataDir, { hostId: 'PC-2', hostName: '二号机' });
const mgr = new BrowserManager(store, { chromePath: process.argv[3] || process.env.CHROME_PATH });
console.log('chrome:', mgr.chromePath, 'host:', store.hostId);
if (!mgr.chromePath) { console.error('FAIL no chrome'); process.exit(1); }
for (const e of store.list({ search: 'VERIFY2', pageSize: 100 }).rows) {
  await mgr.stop(e.id); store.remove(e.id, { deleteProfile: true });
}
const imp = store.importProxies(
  'socks5://u:p@1.2.3.4:1080\n5.6.7.8:8080|美国\n坏行');
console.log('proxy import', imp.added, imp.skipped, imp.errors.length);
const e1 = store.create({ name: 'VERIFY2-01', platform: 'Test', group: '验证组',
  startUrl: 'https://example.com',
  proxy: null, fingerprint: { timezone: 'America/New_York', language: 'en-US', width: 900, height: 700 } });
const e2 = store.create({ name: 'VERIFY2-02', platform: 'Test', group: '验证组',
  startUrl: 'https://example.com', homeHostId: 'PC-1', homeHostName: '一号机' });
console.log('home', e1.homeHostId, store.isHome(e1), 'away', e2.homeHostId, store.isHome(e2));
console.log('fp args', mgr.buildArgs(store.get(e1.id), null).filter(a =>
  a.startsWith('--lang') || a.startsWith('--window-size')));
let rejected = false;
try { await mgr.launch(e2.id); } catch (err) {
  rejected = err.code === 'NON_HOME_HOST';
  console.log('non-home rejected:', err.code);
}
const rs = await mgr.batchLaunch([e1.id, e2.id],
  { tile: true, screen: { width: 1024, height: 728 }, force: true });
console.log('batchLaunch force', rs.map(r => ({ id: r.id, ok: r.ok, pid: r.pid })));
await new Promise(r => setTimeout(r, 6000));
console.log('openWindows', mgr.openWindows());
const tile = await mgr.tileOpen({ width: 1024, height: 728 });
console.log('tileOpen', tile);
const focus = await mgr.focusWindow(e1.id);
console.log('focus', focus);
console.log('HOLD_FOR_SCREENSHOT 10s');
await new Promise(r => setTimeout(r, 10000));
await mgr.batchStop([e1.id, e2.id]);
await new Promise(r => setTimeout(r, 2000));
console.log('status after stop', store.get(e1.id).status, store.get(e2.id).status);
const pass = imp.added >= 1 && rejected && rs.every(r => r.ok) &&
  store.get(e1.id).status === 'stopped';
console.log(pass ? 'VERIFY2 PASS' : 'VERIFY2 FAIL');
process.exit(pass ? 0 : 1);
