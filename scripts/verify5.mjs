// v0.5.0 实机验证：内置 WS 群控（模拟 Electron33/Node20 无全局 WebSocket）
// + 窗口缩略图墙抓图。用法: node scripts/verify5.mjs [dataDir]，只开 data: 页。
delete globalThis.WebSocket; // 关键：证明不依赖全局 WebSocket
import fs from 'fs'; import path from 'path';
import { createRequire } from 'module';
const require = createRequire(import.meta.url);
const { EnvStore, BrowserManager } = require('../src/core.js');
const { GroupController, defaultConnect } = require('../src/group-control.js');
const { captureThumbnails } = require('../src/thumbnail.js');
const cft = require('../src/cft-manager.js');

const dataDir = process.argv[2] || fs.mkdtempSync(path.join(process.cwd(), 'verify5-data-'));
fs.mkdirSync(dataDir, { recursive: true });
let fails = 0;
const check = (name, ok, extra = '') => {
  console.log(ok ? 'PASS' : 'FAIL', name, extra); if (!ok) fails++;
};
check('已删除全局 WebSocket（Node20 模拟）', typeof WebSocket === 'undefined');

const store = new EnvStore(dataDir, { hostId: 'verify5', hostName: 'verify5' });
const page = 'data:text/html,' + encodeURIComponent(
  '<title>BM-VERIFY5</title><body style="background:#123;color:#fff">' +
  '<h1>BrowserManager v0.5.0</h1>' +
  '<button id=b style="display:block;width:200px;height:80px">0</button><input id=i>' +
  '<script>b.onclick=()=>b.textContent=+b.textContent+1</script></body>');
const e1 = store.create({ name: 'GC-MASTER', startUrl: page });
const e2 = store.create({ name: 'GC-FOLLOWER', startUrl: page });
const mgr = new BrowserManager(store, {});
console.log('chrome', mgr.chromePath, 'node', process.version);
await mgr.launch(e1.id, { force: true });
await mgr.launch(e2.id, { force: true });
await new Promise(r => setTimeout(r, 3000));

// 1) 群控经内置 WS 启动 + 镜像
const gc = new GroupController({ delayMs: 0 });
gc.setMaster(e1.id, mgr.cdpPortFor(e1.id));
gc.addFollower(e2.id, mgr.cdpPortFor(e2.id));
const st = await gc.start();
check('群控启动（内置WS）', st.running === true && st.masterEventChannel === 'binding');
await gc.handleMasterEvent({ type: 'click', x: 60, y: 120, button: 'left' });
await new Promise(r => setTimeout(r, 400));
const conn = await defaultConnect(mgr.cdpPortFor(e2.id));
const evalRes = await conn.send('Runtime.evaluate', {
  expression: "document.getElementById('b').textContent", returnByValue: true });
const val = evalRes && evalRes.result && evalRes.result.value;
check('子窗收到镜像点击', val === '1', String(val));
conn.close();
await gc.stop();

// 2) 缩略图墙批量抓图
const shots = await captureThumbnails([
  { envId: e1.id, cdpPort: mgr.cdpPortFor(e1.id) },
  { envId: e2.id, cdpPort: mgr.cdpPortFor(e2.id) },
]);
check('缩略图双窗抓取', shots.every(s => s.ok && s.dataUrl.startsWith('data:image/jpeg')),
  shots.map(s => `${s.envId}:${s.ok ? s.bytes + 'B' : s.error}`).join(' '));
if (shots[0].ok) {
  const out = path.join(dataDir, 'thumb-master.jpg');
  fs.writeFileSync(out, Buffer.from(shots[0].dataUrl.split(',')[1], 'base64'));
  console.log('THUMB_SAVED', out);
}

await mgr.batchStop([e1.id, e2.id]);
console.log('CfT锁定版', cft.CFT_VERSION);
console.log(fails ? `VERIFY5 FAIL ${fails}` : 'VERIFY5 PASS');
process.exit(fails ? 1 : 0);
