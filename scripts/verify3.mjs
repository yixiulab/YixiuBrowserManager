// v0.3.0 实机验证：环境字段/启动CDP/合成cookie同步推拉/自愈巡检/代理桥
// 用法: node scripts/verify3.mjs [dataDir]  只开 example.com，不登录账号
import fs from 'fs'; import path from 'path'; import net from 'net';
import { createRequire } from 'module';
const require = createRequire(import.meta.url);
const { EnvStore, BrowserManager } = require('../src/core.js');
const { SyncHealService } = require('../src/sync-heal-service.js');
const { importSession, exportSession } = require('../src/sync-core.js');
const { createProxyBridge } = require('../src/proxy-bridge.js');

const dataDir = process.argv[2] || fs.mkdtempSync(path.join(process.cwd(), 'verify3-data-'));
const store = new EnvStore(dataDir, { hostId: 'verify3', hostName: 'verify3' });
const mgr = new BrowserManager(store, {});
console.log('chrome', mgr.chromePath);
const svc = new SyncHealService({ store, syncDir: path.join(dataDir, 'sync'),
  hostId: 'verify3', passphraseProvider: () => 'verify3-pass',
  cdpPortFor: env => mgr.cdpPortFor(env.id),
  reloginFn: async () => ({ ok: false, code: 'need_human' }),
  notify: (e, s, d) => console.log('NOTIFY', e.name, s, d) });

// 本地带账密 SOCKS5 上游（转发直连），验证代理桥鉴权
const socks = net.createServer(c => {
  let stage = 0, buf = Buffer.alloc(0);
  c.on('data', d => {
    if (stage === 2) return;
    buf = Buffer.concat([buf, d]);
    if (stage === 0 && buf.length >= 2) {
      c.write(Buffer.from([5, 2])); stage = 1; buf = Buffer.alloc(0);
    } else if (stage === 1 && buf.length >= 3) {
      const ul = buf[1]; if (buf.length < 2 + ul + 1) return;
      const pl = buf[2 + ul]; if (buf.length < 3 + ul + pl) return;
      const user = buf.slice(2, 2 + ul).toString();
      const pass = buf.slice(3 + ul, 3 + ul + pl).toString();
      if (user !== 'vu' || pass !== 'vp') { c.write(Buffer.from([1, 1])); c.end(); return; }
      c.write(Buffer.from([1, 0])); stage = 15; buf = Buffer.alloc(0);
    } else if (stage === 15 && buf.length >= 5) {
      const atyp = buf[3]; let host, off;
      if (atyp === 3) { const l = buf[4]; host = buf.slice(5, 5 + l).toString(); off = 5 + l; }
      else if (atyp === 1) { host = [...buf.slice(4, 8)].join('.'); off = 8; }
      else { c.end(); return; }
      if (buf.length < off + 2) return;
      const port = buf.readUInt16BE(off);
      const up = net.connect(port, host, () => {
        c.write(Buffer.from([5, 0, 0, 1, 0, 0, 0, 0, 0, 0]));
        stage = 2; c.pipe(up); up.pipe(c);
      });
      up.on('error', () => c.end());
    }
  });
  c.on('error', () => {});
});
await new Promise(r => socks.listen(0, '127.0.0.1', r));
const socksPort = socks.address().port;
const bridge = await createProxyBridge(
  { type: 'socks5', host: '127.0.0.1', port: socksPort, username: 'vu', password: 'vp' });
console.log('bridge', bridge.url);
const viaBridge = await new Promise(resolve => {
  const s = net.connect(bridge.port, '127.0.0.1', () =>
    s.write('GET http://example.com/ HTTP/1.1\r\nHost: example.com\r\nConnection: close\r\n\r\n'));
  let out = ''; s.on('data', d => out += d); s.on('end', () => resolve(out));
  s.on('error', e => resolve('ERR ' + e.message));
  setTimeout(() => resolve(out || 'TIMEOUT'), 10000);
});
console.log('bridge fetch', viaBridge.slice(0, 40).replace(/\r/g, ''));
await bridge.close(); socks.close();

const e1 = store.create({ name: 'V3-A', platform: 'Test', startUrl: 'https://example.com/',
  vaultEntryId: '99', syncOrigins: ['https://example.com'] });
const e2 = store.create({ name: 'V3-B', platform: 'Test', startUrl: 'https://example.com/',
  syncOrigins: ['https://example.com'] });
await mgr.launch(e1.id);
await new Promise(r => setTimeout(r, 3000));
console.log('cdpPort', mgr.cdpPortFor(e1.id), 'status', store.get(e1.id).status);
await importSession(mgr.cdpPortFor(e1.id), { cookies: [{ name: 'bm_verify3',
  value: 'synthetic', domain: '.example.com', path: '/', secure: true, httpOnly: false }],
  localStorage: { 'https://example.com': { bm_k: 'bm_v' } } });
const patrol = await svc.patrol(e1.id);
console.log('patrol', JSON.stringify(patrol), 'envStatus', store.get(e1.id).status);
const pushed = await svc.push(e1.id);
console.log('push', JSON.stringify(pushed));
await mgr.stop(e1.id);
await mgr.launch(e2.id);
await new Promise(r => setTimeout(r, 3000));
// 同步包属于 e1，注入 e2 前把包复制到 e2 目录模拟跨环境接力验证管线
fs.cpSync(path.join(dataDir, 'sync', `env-${e1.id}`),
  path.join(dataDir, 'sync', `env-${e2.id}`), { recursive: true });
const pulled = await svc.pull(e2.id, {});
console.log('pull', JSON.stringify(pulled));
const exp = await exportSession(mgr.cdpPortFor(e2.id), ['https://example.com']);
console.log('cookieNames', exp.cookies.map(c => c.name).join(','),
  'ls', JSON.stringify(exp.localStorage));
await mgr.stop(e2.id);
const ok = viaBridge.includes('200') && patrol.state === 'ONLINE_HEALTHY' &&
  exp.cookies.some(c => c.name === 'bm_verify3');
console.log(ok ? 'VERIFY3 PASS' : 'VERIFY3 FAIL');
process.exit(ok ? 0 : 1);
