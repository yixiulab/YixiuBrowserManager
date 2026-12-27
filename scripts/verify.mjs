// 实机验证：建2个测试环境→批量平铺启动→查状态→截图(可选)→批量关闭
// 用法: node scripts/verify.mjs [数据目录] [Chrome路径]
// 只开 example.com，不登录任何账号，不碰固定 Profile。
import { createRequire } from 'module';
import fs from 'fs';
import path from 'path';
const require = createRequire(import.meta.url);
const { EnvStore, BrowserManager, probeProxy } = require('../src/core.js');

const dataDir = process.argv[2] || path.join(process.cwd(), 'verify-data');
const chromePath = process.argv[3] || process.env.CHROME_PATH;
const store = new EnvStore(dataDir);
const mgr = new BrowserManager(store, { chromePath });
console.log('chrome:', mgr.chromePath);
if (!mgr.chromePath) { console.error('FAIL no chrome'); process.exit(1); }

// 清理旧测试环境
for (const e of store.list({ search: 'VERIFY', pageSize: 100 }).rows) {
  await mgr.stop(e.id); store.remove(e.id, { deleteProfile: true });
}
const e1 = store.create({ name: 'VERIFY-01', platform: 'Test', group: '验证组',
  startUrl: 'https://example.com' });
const e2 = store.create({ name: 'VERIFY-02', platform: 'Test', group: '验证组',
  startUrl: 'https://example.com',
  proxy: { type: 'http', host: '127.0.0.1', port: 1, region: '测试坏代理' } });
console.log('created', e1.id, e2.id, 'profiles', fs.existsSync(e1.profileDir), fs.existsSync(e2.profileDir));

// 坏代理应探测失败并拒绝启动
const probe = await probeProxy(e2.proxy, { timeoutMs: 2000 });
console.log('bad-proxy probe ok=', probe.ok, probe.detail);
let badLaunchRejected = false;
try { await mgr.launch(e2.id); } catch (err) {
  badLaunchRejected = true; console.log('bad-proxy launch rejected:', err.message);
}
store.update(e2.id, { proxy: null });
store.setStatus(e2.id, 'stopped');

// 批量平铺启动
const rs = await mgr.batchLaunch([e1.id, e2.id], { tile: true, screen: { width: 1024, height: 728 } });
console.log('batchLaunch', rs.map(r => ({ id: r.id, ok: r.ok, pid: r.pid, error: r.error })));
await new Promise(r => setTimeout(r, 6000));
console.log('status after launch', store.get(e1.id).status, store.get(e2.id).status,
  'running', mgr.isRunning(e1.id), mgr.isRunning(e2.id));
console.log('HOLD_FOR_SCREENSHOT 8s');
await new Promise(r => setTimeout(r, 8000));
const stops = await mgr.batchStop([e1.id, e2.id]);
console.log('batchStop', stops);
await new Promise(r => setTimeout(r, 2000));
console.log('status after stop', store.get(e1.id).status, store.get(e2.id).status);
const pass = !probe.ok && badLaunchRejected && rs.every(r => r.ok) &&
  store.get(e1.id).status === 'stopped' && store.get(e2.id).status === 'stopped';
console.log(pass ? 'VERIFY PASS' : 'VERIFY FAIL');
process.exit(pass ? 0 : 1);
