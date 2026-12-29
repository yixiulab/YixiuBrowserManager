'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const net = require('net');
const { EnvStore, BrowserManager, probeProxy, tileRects } = require('../src/core');

function tmpStore() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bm-test-'));
  return { dir, store: new EnvStore(dir) };
}

test('环境增删改查/复制/筛选分页', () => {
  const { store } = tmpStore();
  const a = store.create({ name: 'TK-01', platform: 'TikTok', group: 'TK组',
    proxy: { type: 'socks5', host: '1.2.3.4', port: 1080, region: '美国' } });
  store.create({ name: 'YT-01', platform: 'YouTube', group: 'YT组' });
  const c = store.copy(a.id);
  assert.equal(c.name, 'TK-01 副本');
  assert.equal(store.list({}).total, 3);
  assert.equal(store.list({ search: 'tiktok' }).total, 2);
  assert.equal(store.list({ group: 'YT组' }).total, 1);
  assert.equal(store.list({ pageSize: 2 }).pages, 2);
  store.update(a.id, { name: 'TK-01改' });
  assert.equal(store.get(a.id).name, 'TK-01改');
  assert.ok(fs.existsSync(a.profileDir));
  assert.equal(store.remove(c.id), true);
  assert.equal(store.list({}).total, 2);
  assert.equal(store.stats().total, 2);
});

test('平铺网格计算', () => {
  const r = tileRects(4, { width: 1920, height: 1040 });
  assert.equal(r.length, 4);
  assert.deepEqual([r[3].x, r[3].y, r[3].width, r[3].height], [960, 520, 960, 520]);
  assert.equal(tileRects(1).length, 1);
  assert.equal(tileRects(0).length, 0);
});

test('HTTP代理探测（本地假代理）', async () => {
  const srv = net.createServer(sock => {
    sock.on('data', () => sock.end('HTTP/1.1 200 OK\r\nContent-Length: 0\r\n\r\n'));
  });
  await new Promise(r => srv.listen(0, '127.0.0.1', r));
  const port = srv.address().port;
  const ok = await probeProxy({ type: 'http', host: '127.0.0.1', port });
  assert.equal(ok.ok, true);
  const bad = await probeProxy({ type: 'http', host: '127.0.0.1', port: 1 }, { timeoutMs: 1500 });
  assert.equal(bad.ok, false);
  srv.close();
});

test('SOCKS5代理探测（本地假代理）', async () => {
  const srv = net.createServer(sock => {
    let stage = 0;
    sock.on('data', d => {
      if (stage === 0) { stage = 1; sock.write(Buffer.from([0x05, 0x00])); }
      else sock.write(Buffer.from([0x05, 0x00, 0x00, 0x01, 0, 0, 0, 0, 0, 0]));
    });
  });
  await new Promise(r => srv.listen(0, '127.0.0.1', r));
  const r = await probeProxy({ type: 'socks5', host: '127.0.0.1', port: srv.address().port });
  assert.equal(r.ok, true);
  srv.close();
});

test('启动/关闭浏览器（假Chrome脚本）', async () => {
  const { dir, store } = tmpStore();
  const fake = path.join(dir, 'fake-chrome.js');
  fs.writeFileSync(fake, 'setTimeout(()=>{}, 60000);\n');
  const wrapper = path.join(dir, process.platform === 'win32' ? 'fake-chrome.bat' : 'fake-chrome.sh');
  fs.writeFileSync(wrapper, process.platform === 'win32'
    ? `@echo off\r\n"${process.execPath}" "${fake}" %*\r\n`
    : `#!/bin/sh\nexec node "${fake}" "$@"\n`, { mode: 0o755 });
  const mgr = new BrowserManager(store, { chromePath: wrapper });
  const e1 = store.create({ name: 'TEST-01', startUrl: 'https://example.com' });
  const e2 = store.create({ name: 'TEST-02' });
  const args = mgr.buildArgs(store.get(e1.id), { x: 0, y: 0, width: 960, height: 520 });
  assert.ok(args.some(a => a.startsWith('--user-data-dir=')));
  assert.ok(args.includes('--window-size=960,520'));
  const rs = await mgr.batchLaunch([e1.id, e2.id], { tile: true });
  assert.ok(rs.every(r => r.ok));
  assert.equal(store.get(e1.id).status, 'running');
  await mgr.batchStop([e1.id, e2.id]);
  assert.equal(store.get(e1.id).status, 'stopped');
});

test('代理池增删/绑定环境', async () => {
  const { store } = tmpStore();
  const p = store.addProxy({ type: 'http', host: '127.0.0.1', port: 1, region: '测试' });
  assert.equal(store.proxies().length, 1);
  const e = store.create({ name: 'BIND-01' });
  store.bindProxy(e.id, p.id);
  assert.equal(store.get(e.id).proxy.host, '127.0.0.1');
  const checked = await store.checkProxy(p.id);
  assert.equal(checked.lastOk, false);
  assert.equal(store.removeProxy(p.id), true);
  assert.equal(store.proxies().length, 0);
});

test('环境用 proxyId 引用代理池：创建/编辑都带上密码与地区', () => {
  const { store } = tmpStore();
  const p = store.addProxy({ type: 'http', host: 'p.example.io', port: 80,
    region: '美国', username: 'u-1', password: 'secret' });
  const e = store.create({ name: 'PICK-01', proxyId: p.id });
  assert.equal(e.proxy.host, 'p.example.io');
  assert.equal(e.proxy.password, 'secret');
  assert.equal(e.proxyId, p.id);
  const e2 = store.create({ name: 'PICK-02' });
  store.update(e2.id, { proxyId: p.id });
  assert.equal(store.get(e2.id).proxy.username, 'u-1');
  assert.throws(() => store.create({ name: 'BAD', proxyId: 9999 }), /代理池里没有/);
});

const { fingerprintForRegion, parseProxyLines } = require('../src/core');

test('主宿主机锚定：非主启动警告、force 放行', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bm-host-'));
  const store = new EnvStore(dir, { hostId: 'PC-2', hostName: '二号机' });
  const fake = path.join(dir, process.platform === 'win32' ? 'fake-chrome.bat' : 'fake-chrome.sh');
  fs.writeFileSync(fake, process.platform === 'win32'
    ? '@echo off\r\nping -n 31 127.0.0.1 >nul\r\n' : '#!/bin/sh\nsleep 30\n', { mode: 0o755 });
  const mgr = new BrowserManager(store, { chromePath: fake });
  const home = store.create({ name: 'HOME-01' });
  assert.equal(home.homeHostId, 'PC-2');
  assert.equal(store.isHome(home), true);
  const away = store.create({ name: 'AWAY-01', homeHostId: 'PC-1', homeHostName: '一号机' });
  assert.equal(store.isHome(away), false);
  await assert.rejects(() => mgr.launch(away.id), e => e.code === 'NON_HOME_HOST');
  assert.equal(store.get(away.id).status, 'stopped');
  const rs = await mgr.batchLaunch([away.id]);
  assert.equal(rs[0].ok, false); assert.equal(rs[0].code, 'NON_HOME_HOST');
  const r = await mgr.launch(away.id, { force: true });
  assert.ok(r.pid);
  assert.equal(mgr.openWindows().length, 1);
  await mgr.stop(away.id);
});

test('指纹对齐：按代理地区派生时区/语言/分辨率并进启动参数', () => {
  assert.deepEqual(fingerprintForRegion('美国').timezone, 'America/New_York');
  assert.equal(fingerprintForRegion('意大利').language, 'it-IT');
  assert.equal(fingerprintForRegion('US').language, 'en-US');
  const { store } = tmpStore();
  const e = store.create({ name: 'FP-01',
    proxy: { type: 'socks5', host: '1.2.3.4', port: 1080, region: '英国' } });
  assert.equal(e.fingerprint.timezone, 'Europe/London');
  assert.equal(e.fingerprint.language, 'en-GB');
  const mgr = new BrowserManager(store, { chromePath: '/bin/true' });
  const args = mgr.buildArgs(store.get(e.id), null);
  assert.ok(args.includes('--lang=en-GB'));
  assert.ok(args.includes('--window-size=1920,1080'));
  assert.ok(args.some(a => a.includes('disable_non_proxied_udp')));
  // 换代理地区自动重新对齐；手动指纹优先
  store.update(e.id, { proxy: { type: 'http', host: '5.6.7.8', port: 8080, region: '日本' } });
  assert.equal(store.get(e.id).fingerprint.language, 'ja-JP');
  store.update(e.id, { fingerprint: { language: 'zh-CN', timezone: 'Asia/Shanghai', width: 1280, height: 800 } });
  assert.equal(store.get(e.id).fingerprint.width, 1280);
});

test('代理批量导入：多格式解析/去重/错误行报告', () => {
  const text = [
    'socks5://user1:pass1@1.2.3.4:1080',
    'http://5.6.7.8:8080',
    '9.9.9.9:3128',
    '10.0.0.1:1080:user2:pass2|美国',
    'user3:pass3@10.0.0.2:1080',
    '10.0.0.3,8080,user4,pass4,英国,socks5',
    'socks5://user1:pass1@1.2.3.4:1080',
    '这不是代理',
    '',
  ].join('\n');
  const { rows, errors } = parseProxyLines(text);
  assert.equal(rows.length, 7);
  assert.equal(errors.length, 1);
  assert.equal(rows[3].region, '美国');
  assert.equal(rows[5].type, 'socks5');
  const { store } = tmpStore();
  const r = store.importProxies(text);
  assert.equal(r.added, 6); assert.equal(r.skipped, 1); assert.equal(r.errors.length, 1);
  assert.equal(store.proxies().length, 6);
  const r2 = store.importProxies(text);
  assert.equal(r2.added, 0); assert.equal(r2.skipped, 7);
});

test('时区默认自动模式，手动保留', () => {
  const { store } = tmpStore();
  const e = store.create({ name: 'TZ-AUTO', proxy: { type: 'http', host: '127.0.0.1', port: 8080, region: '美国' } });
  assert.equal(e.fingerprint.timezoneMode, 'auto');
  const e2 = store.create({ name: 'TZ-MANUAL',
    fingerprint: { timezoneMode: 'manual', timezone: 'Asia/Tokyo' } });
  assert.equal(e2.fingerprint.timezoneMode, 'manual');
  assert.equal(e2.fingerprint.timezone, 'Asia/Tokyo');
});
