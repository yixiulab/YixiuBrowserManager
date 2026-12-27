// v0.4.0 实机验证：账密加密迁移/同步目标连通/本地更新包校验/群控镜像
// 用法: node scripts/verify4.mjs [dataDir]  只开 data: 页，不登录账号
import fs from 'fs'; import path from 'path';
import { createRequire } from 'module';
const require = createRequire(import.meta.url);
const { EnvStore, BrowserManager } = require('../src/core.js');
const syncTarget = require('../src/sync-target.js');
const updater = require('../src/updater.js');
const { GroupController, defaultConnect } = require('../src/group-control.js');
const cft = require('../src/cft-manager.js');

const dataDir = process.argv[2] || fs.mkdtempSync(path.join(process.cwd(), 'verify4-data-'));
fs.mkdirSync(dataDir, { recursive: true });
let fails = 0;
const check = (name, ok, extra = '') => {
  console.log(ok ? 'PASS' : 'FAIL', name, extra); if (!ok) fails++;
};

// 1) 明文 store 迁移加密
fs.writeFileSync(path.join(dataDir, 'store.json'), JSON.stringify({
  seq: 1, envs: [{ id: 1, name: 'LEGACY', platform: '', group: 'g', status: 'stopped',
    homeHostId: 'verify4', startUrl: 'about:blank',
    proxy: { type: 'http', host: '127.0.0.1', port: 9, username: 'u', password: 'plain-secret-1' } }],
  proxies: [{ id: 1, type: 'socks5', host: '127.0.0.1', port: 9, username: 'u2', password: 'plain-secret-2' }],
}));
const store = new EnvStore(dataDir, { hostId: 'verify4', hostName: 'verify4' });
const onDisk = fs.readFileSync(path.join(dataDir, 'store.json'), 'utf8');
check('迁移后落盘无明文密码', !onDisk.includes('plain-secret'));
check('迁移后含 passwordEnc', onDisk.includes('passwordEnc'));
check('内存还原密码', store.get(1).proxy.password === 'plain-secret-1' &&
  store.proxies()[0].password === 'plain-secret-2');
store.get(1).proxy = null; store.save();

// 2) 同步目标连通（本机目录探针）
const t = await syncTarget.testConnectivity(
  { type: 'local', path: path.join(dataDir, 'sync-target') }, { dataDir });
check('同步目标本机连通', t.ok && t.writable, JSON.stringify(t).slice(0, 160));
check('同步预设三类', syncTarget.getPresets().length === 3);

// 3) 本地更新包校验（假 0.4.1 包）
const pkgDir = path.join(dataDir, 'fake-update');
fs.mkdirSync(pkgDir, { recursive: true });
fs.writeFileSync(path.join(pkgDir, 'package.json'),
  JSON.stringify({ name: 'browser-manager', version: '0.4.1' }));
const v = await updater.validateUpdatePackage(pkgDir, { currentVersion: '0.4.0' });
check('本地更新包校验新版', v.ok && v.version === '0.4.1', JSON.stringify(v).slice(0, 160));
const gh = await updater.checkGithubRelease('', '0.4.0');
check('GitHub未配置跳过', gh.skipped === true);

// 4) CfT 状态（不真下载大文件）
const cs = cft.checkInstalled({ dataDir });
check('CfT锁定版本状态可查', cs.installed === false && !!cs.reason,
  `${cft.CFT_VERSION} ${cs.reason}`);

// 5) 群控镜像：两环境 data 页，主窗事件镜像子窗
const page = 'data:text/html,' + encodeURIComponent(
  '<button id=b style="display:block;width:200px;height:80px">0</button><input id=i>' +
  '<script>b.onclick=()=>b.textContent=+b.textContent+1</script>');
const e1 = store.create({ name: 'GC-MASTER', startUrl: page });
const e2 = store.create({ name: 'GC-FOLLOWER', startUrl: page });
const mgr = new BrowserManager(store, {});
console.log('chrome', mgr.chromePath);
await mgr.launch(e1.id, { force: true });
await mgr.launch(e2.id, { force: true });
await new Promise(r => setTimeout(r, 2500));
const gc = new GroupController({ delayMs: 0 });
gc.setMaster(e1.id, mgr.cdpPortFor(e1.id));
gc.addFollower(e2.id, mgr.cdpPortFor(e2.id));
const st = await gc.start();
check('群控启动', st.running === true);
await gc.handleMasterEvent({ type: 'click', x: 60, y: 40, button: 'left' });
await gc.handleMasterEvent({ type: 'click', x: 60, y: 98, button: 'left' });
await new Promise(r => setTimeout(r, 400));
await gc.handleMasterEvent({ type: 'text', text: 'hello-group' });
await new Promise(r => setTimeout(r, 800));
const conn = await defaultConnect(mgr.cdpPortFor(e2.id));
const evalRes = await conn.send('Runtime.evaluate', {
  expression: "document.getElementById('b').textContent + '|' + document.getElementById('i').value",
  returnByValue: true });
const val = evalRes && evalRes.result && evalRes.result.value;
check('子窗收到镜像点击+输入', val === '1|hello-group', String(val));
await gc.stop();
await mgr.batchStop([e1.id, e2.id]);
console.log(fails ? `VERIFY4 FAIL ${fails}` : 'VERIFY4 PASS');
process.exit(fails ? 1 : 0);
