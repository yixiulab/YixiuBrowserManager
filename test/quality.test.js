'use strict';
// 质量校验补齐（并行线B）：持久化/异常路径/代理鉴权/批量混合/平铺边界/状态机
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const net = require('net');
const { EnvStore, BrowserManager, probeProxy, tileRects, normalizeProxy,
  proxyServerArg, fingerprintForRegion, normalizeFingerprint,
  parseProxyLines, STATUSES } = require('../src/core');

function tmpDir() { return fs.mkdtempSync(path.join(os.tmpdir(), 'bm-q-')); }
function tmpStore(opts) { const dir = tmpDir(); return { dir, store: new EnvStore(dir, opts) }; }
function fakeChrome(dir, secs = 30) {
  const fake = path.join(dir, process.platform === 'win32' ? 'fake-chrome.bat' : 'fake-chrome.sh');
  fs.writeFileSync(fake, process.platform === 'win32'
    ? `@echo off\r\nping -n ${secs + 1} 127.0.0.1 >nul\r\n`
    : `#!/bin/sh\nsleep ${secs}\n`, { mode: 0o755 });
  return fake;
}

test('持久化：重开 store 数据/序号/代理池不丢', () => {
  const dir = tmpDir();
  const s1 = new EnvStore(dir);
  const a = s1.create({ name: 'P-01', platform: 'TikTok', group: 'G1' });
  s1.addProxy({ type: 'http', host: '1.1.1.1', port: 8080, region: '美国' });
  s1.setStatus(a.id, 'logged_in');
  const s2 = new EnvStore(dir);
  assert.equal(s2.list({}).total, 1);
  assert.equal(s2.get(a.id).status, 'logged_in');
  assert.equal(s2.proxies().length, 1);
  const b = s2.create({ name: 'P-02' });
  assert.ok(b.id > a.id, 'seq 不回退');
  assert.notEqual(b.profileDir, a.profileDir);
});

test('损坏 store.json 时安全降级为空库', () => {
  const dir = tmpDir();
  fs.writeFileSync(path.join(dir, 'store.json'), '{不是json');
  const s = new EnvStore(dir);
  assert.equal(s.list({}).total, 0);
  const e = s.create({ name: 'RECOVER-01' });
  assert.equal(s.get(e.id).name, 'RECOVER-01');
});

test('异常路径：不存在环境/未知状态/非法代理类型', () => {
  const { store } = tmpStore();
  assert.equal(store.get(999), null);
  assert.throws(() => store.update(999, { name: 'x' }), /环境不存在/);
  assert.throws(() => store.copy(999), /环境不存在/);
  assert.throws(() => store.setStatus(999, 'running'), /环境不存在/);
  const e = store.create({ name: 'E-01' });
  assert.throws(() => store.setStatus(e.id, '乱写的状态'), /未知状态/);
  assert.throws(() => store.create({ proxy: { type: 'ftp', host: 'h', port: 21 } }), /只支持/);
  assert.throws(() => store.addProxy({ host: '', port: 0 }), /必填/);
  assert.throws(() => store.bindProxy(e.id, 999), /代理不存在/);
  assert.equal(store.remove(999), false);
  assert.equal(store.removeProxy(999), false);
  for (const st of STATUSES) store.setStatus(e.id, st);
  assert.equal(store.get(e.id).status, STATUSES[STATUSES.length - 1]);
});

test('删除环境可选择连 Profile 一起删', () => {
  const { store } = tmpStore();
  const a = store.create({ name: 'DEL-01' });
  fs.writeFileSync(path.join(a.profileDir, 'marker.txt'), 'x');
  store.remove(a.id);
  assert.ok(fs.existsSync(a.profileDir), '默认保留 Profile');
  const b = store.create({ name: 'DEL-02' });
  store.remove(b.id, { deleteProfile: true });
  assert.ok(!fs.existsSync(b.profileDir));
});

test('复制环境独立：改副本不影响原环境', () => {
  const { store } = tmpStore();
  const a = store.create({ name: 'SRC', group: 'G',
    proxy: { type: 'http', host: '2.2.2.2', port: 8080, region: '英国' } });
  const c = store.copy(a.id);
  store.update(c.id, { name: '副本改名', proxy: { type: 'http', host: '3.3.3.3', port: 8080, region: '日本' } });
  assert.equal(store.get(a.id).name, 'SRC');
  assert.equal(store.get(a.id).proxy.host, '2.2.2.2');
  assert.equal(store.get(a.id).fingerprint.language, 'en-GB');
  assert.notEqual(a.profileDir, c.profileDir);
});

test('列表：状态筛选/代理IP搜索/分页钳制/统计分组', () => {
  const { store } = tmpStore();
  for (let i = 1; i <= 7; i++) {
    store.create({ name: `L-${i}`, group: i % 2 ? '奇' : '偶',
      proxy: { type: 'http', host: `10.0.0.${i}`, port: 8080 } });
  }
  store.setStatus(1, 'running'); store.setStatus(2, 'running');
  store.setStatus(3, 'needs_verify');
  assert.equal(store.list({ status: 'running' }).total, 2);
  assert.equal(store.list({ search: '10.0.0.5' }).total, 1);
  assert.equal(store.list({ search: '不存在的东西' }).total, 0);
  const p = store.list({ page: 99, pageSize: 3 });
  assert.equal(p.pages, 3); assert.equal(p.page, 3); assert.equal(p.rows.length, 1);
  assert.equal(store.list({ page: 0, pageSize: 3 }).page, 1);
  const st = store.stats();
  assert.deepEqual([st.total, st.running, st.needs_verify, st.stopped], [7, 2, 1, 4]);
  assert.deepEqual(store.groups().sort(), ['偶', '奇']);
});

test('normalizeProxy/proxyServerArg 边界', () => {
  assert.equal(normalizeProxy(null), null);
  assert.equal(normalizeProxy({ host: 'h' }), null);
  assert.equal(normalizeProxy({ port: 8080 }), null);
  const p = normalizeProxy({ type: 'SOCKS5', host: 'h', port: '1080' });
  assert.equal(p.type, 'socks5'); assert.equal(p.port, 1080);
  assert.equal(proxyServerArg(p), 'socks5://h:1080');
  assert.equal(proxyServerArg(null), null);
});

test('HTTP代理探测带鉴权头；非200判失败', async () => {
  let seen = '';
  const srv = net.createServer(sock => {
    sock.on('data', d => { seen += d.toString();
      sock.end('HTTP/1.1 407 Proxy Authentication Required\r\nContent-Length: 0\r\n\r\n'); });
  });
  await new Promise(r => srv.listen(0, '127.0.0.1', r));
  const r = await probeProxy({ type: 'http', host: '127.0.0.1',
    port: srv.address().port, username: 'u1', password: 'p1' });
  assert.equal(r.ok, false);
  assert.match(seen, /Proxy-Authorization: Basic /);
  assert.ok(seen.includes(Buffer.from('u1:p1').toString('base64')));
  srv.close();
});

test('SOCKS5代理探测带账密鉴权', async () => {
  const srv = net.createServer(sock => {
    let stage = 0;
    sock.on('data', d => {
      if (stage === 0) { stage = 1;
        assert.equal(d[0], 0x05);
        sock.write(Buffer.from([0x05, 0x02])); }
      else if (stage === 1) { stage = 2;
        assert.equal(d[0], 0x01);
        sock.write(Buffer.from([0x01, 0x00])); }
      else sock.write(Buffer.from([0x05, 0x00, 0x00, 0x01, 0, 0, 0, 0, 0, 0]));
    });
  });
  await new Promise(r => srv.listen(0, '127.0.0.1', r));
  const r = await probeProxy({ type: 'socks5', host: '127.0.0.1',
    port: srv.address().port, username: 'u', password: 'p' });
  assert.equal(r.ok, true);
  srv.close();
});

test('代理探测：直连放行/拒绝连接/超时', async () => {
  assert.equal((await probeProxy(null)).ok, true);
  const refused = await probeProxy({ type: 'http', host: '127.0.0.1', port: 1 },
    { timeoutMs: 2000 });
  assert.equal(refused.ok, false);
  const srv = net.createServer(() => {}); // 连上不说话
  await new Promise(r => srv.listen(0, '127.0.0.1', r));
  const t = await probeProxy({ type: 'http', host: '127.0.0.1', port: srv.address().port },
    { timeoutMs: 600 });
  assert.equal(t.ok, false); assert.equal(t.detail, 'timeout');
  srv.close();
});

test('平铺边界：1/2/3/5/9 个窗口不重叠不越界', () => {
  const screen = { width: 1920, height: 1040 };
  for (const n of [1, 2, 3, 5, 9]) {
    const rects = tileRects(n, screen);
    assert.equal(rects.length, n);
    for (const r of rects) {
      assert.ok(r.x >= 0 && r.y >= 0);
      assert.ok(r.x + r.width <= screen.width, `n=${n} x越界`);
      assert.ok(r.y + r.height <= screen.height, `n=${n} y越界`);
      assert.ok(r.width > 0 && r.height > 0);
    }
    for (let i = 0; i < n; i++) for (let j = i + 1; j < n; j++) {
      const a = rects[i], b = rects[j];
      const overlap = a.x < b.x + b.width && b.x < a.x + a.width &&
        a.y < b.y + b.height && b.y < a.y + a.height;
      assert.ok(!overlap, `n=${n} 窗口${i}/${j}重叠`);
    }
  }
  assert.deepEqual(tileRects(0), []);
  assert.deepEqual(tileRects(-3), []);
});

test('启动参数：代理/UA/语言/WebRTC/Profile 全带上', () => {
  const { dir, store } = tmpStore();
  const mgr = new BrowserManager(store, { chromePath: fakeChrome(dir) });
  const e = store.create({ name: 'ARGS-01', startUrl: 'https://example.com',
    proxy: { type: 'socks5', host: '9.9.9.9', port: 1080, region: '美国' },
    fingerprint: { userAgent: 'TestUA/1.0' } });
  const args = mgr.buildArgs(store.get(e.id), null);
  assert.ok(args.includes('--proxy-server=socks5://9.9.9.9:1080'));
  assert.ok(args.includes('--user-agent=TestUA/1.0'));
  assert.ok(args.includes('--lang=en-US'));
  assert.ok(args.some(a => a === `--user-data-dir=${e.profileDir}`));
  assert.equal(args[args.length - 1], 'https://example.com');
  const noProxy = store.create({ name: 'ARGS-02' });
  assert.ok(!mgr.buildArgs(store.get(noProxy.id), null)
    .some(a => a.startsWith('--proxy-server')));
});

test('坏代理启动被拒且状态标 needs_verify（Fail-Closed）', async () => {
  const { dir, store } = tmpStore();
  const mgr = new BrowserManager(store, { chromePath: fakeChrome(dir) });
  const e = store.create({ name: 'BADPROXY',
    proxy: { type: 'http', host: '127.0.0.1', port: 1 } });
  await assert.rejects(() => mgr.launch(e.id), /代理探测失败/);
  assert.equal(store.get(e.id).status, 'needs_verify');
  assert.equal(mgr.isRunning(e.id), false);
});

test('批量混合结果：一个坏代理不拖垮其他；重复启动幂等', async () => {
  const { dir, store } = tmpStore();
  const mgr = new BrowserManager(store, { chromePath: fakeChrome(dir) });
  const good = store.create({ name: 'GOOD-01' });
  const bad = store.create({ name: 'BAD-01',
    proxy: { type: 'http', host: '127.0.0.1', port: 1 } });
  const rs = await mgr.batchLaunch([good.id, bad.id, 999], { tile: true });
  assert.equal(rs[0].ok, true);
  assert.equal(rs[1].ok, false);
  assert.equal(rs[2].ok, false);
  assert.equal(store.get(good.id).status, 'running');
  const again = await mgr.launch(good.id);
  assert.equal(again.already, true);
  assert.equal(mgr.openWindows().length, 1);
  assert.equal(mgr.openWindows()[0].name, 'GOOD-01');
  const stops = await mgr.batchStop([good.id, 999]);
  assert.equal(stops[0].ok, true);
  assert.equal(store.get(good.id).status, 'stopped');
  assert.equal(mgr.isRunning(good.id), false);
  assert.equal(await mgr.stop(999), false);
});

test('指纹对齐边界：未知地区/空地区/手动覆盖', () => {
  assert.equal(fingerprintForRegion('').language, 'zh-CN');
  assert.equal(fingerprintForRegion(null).timezone, 'Europe/Rome');
  assert.equal(fingerprintForRegion('火星').language, 'en-US');
  assert.equal(fingerprintForRegion(' us ').language, 'en-US');
  const fp = normalizeFingerprint({ width: '1280', height: 0 }, { region: '美国' });
  assert.equal(fp.width, 1280);
  assert.equal(fp.height, 1080);
  assert.equal(fp.language, 'en-US');
});

test('代理导入解析边界：注释行/URL地区参数/socks5h/密码含冒号', () => {
  const text = [
    '// 这是注释',
    'socks5h://u:p@1.2.3.4:1080?region=美国',
    '5.5.5.5:8080:user:pa:ss:word',
    'http://6.6.6.6:3128',
    'hostonly',
    '7.7.7.7:notaport',
  ].join('\n');
  const { rows, errors } = parseProxyLines(text);
  assert.equal(rows.length, 3);
  assert.equal(rows[0].type, 'socks5');
  assert.equal(rows[0].region, '美国');
  assert.equal(rows[1].password, 'pa:ss:word');
  assert.equal(errors.length, 2);
});

test('代理池测活成功路径回写健康状态', async () => {
  const srv = net.createServer(sock => {
    sock.on('data', () => sock.end('HTTP/1.1 200 OK\r\nContent-Length: 0\r\n\r\n'));
  });
  await new Promise(r => srv.listen(0, '127.0.0.1', r));
  const { store } = tmpStore();
  const p = store.addProxy({ type: 'http', host: '127.0.0.1',
    port: srv.address().port, region: '本地' });
  const checked = await store.checkProxy(p.id);
  assert.equal(checked.lastOk, true);
  assert.ok(checked.lastCheck);
  assert.equal(store.proxies()[0].lastOk, true);
  srv.close();
});
