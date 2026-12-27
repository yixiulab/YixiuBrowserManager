'use strict';
// 同步包 E2EE / 租约锁 / 版本回滚 / 自愈状态机测试（全合成数据）
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { encryptPackage, decryptPackage, SyncStore } = require('../src/sync-core');
const { HealController, classifyPage, MAX_RELOGIN } = require('../src/heal');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'bm-sync-'));
const payload = n => ({ envId: 1, exportedAt: new Date().toISOString(),
  cookies: [{ name: 'probe', value: 'synthetic-' + n, domain: '.example.com', path: '/' }],
  localStorage: { 'https://example.com': { probe: 'v' + n } } });

test('E2EE 包往返且密文不含明文，错口令解密失败', () => {
  const pkg = encryptPackage(payload(1), 'correct horse');
  assert.ok(!JSON.stringify(pkg).includes('synthetic-1'));
  assert.strictEqual(decryptPackage(pkg, 'correct horse').cookies[0].value, 'synthetic-1');
  assert.throws(() => decryptPackage(pkg, 'wrong'));
});

test('版本保留 10 版、回滚切指针不删新版', () => {
  const store = new SyncStore(tmp(), { hostId: 'host-a' });
  for (let i = 1; i <= 12; i++) store.push(1, payload(i), 'pw');
  const m = store.versions(1);
  assert.strictEqual(m.versions.length, 10);
  assert.strictEqual(m.current, 12);
  assert.strictEqual(store.pull(1, 'pw').payload.cookies[0].value, 'synthetic-12');
  store.rollback(1, 5);
  assert.strictEqual(store.pull(1, 'pw').payload.cookies[0].value, 'synthetic-5');
  assert.strictEqual(store.versions(1).versions.length, 10);
  assert.throws(() => store.rollback(1, 1)); // 已被淘汰
});

test('租约锁防双开：他机占用拒绝、过期可接管、fencing 防旧持有者', () => {
  const dir = tmp();
  const a = new SyncStore(dir, { hostId: 'host-a', leaseTtlMs: 50 });
  const b = new SyncStore(dir, { hostId: 'host-b', leaseTtlMs: 50 });
  const lease = a.acquireLease(7);
  assert.throws(() => b.acquireLease(7), /占用/);
  a.heartbeat(7, lease.fencingToken);
  assert.throws(() => a.heartbeat(7, lease.fencingToken + 99), /失效/);
  // 过期后 b 接管，a 的旧 fencing 心跳被拒
  return new Promise(res => setTimeout(() => {
    const lb = b.acquireLease(7);
    assert.ok(lb.fencingToken > lease.fencingToken);
    assert.throws(() => a.heartbeat(7, lease.fencingToken), /失效/);
    assert.strictEqual(b.releaseLease(7, lb.fencingToken), true);
    res();
  }, 80));
});

test('页面分类：验证命中优先、登录页判掉线、正常页健康', () => {
  assert.strictEqual(classifyPage({ url: 'https://accounts.google.com/v3/signin/challenge/recaptcha' }), 'need_human');
  assert.strictEqual(classifyPage({ url: 'https://www.tiktok.com/login' }), 'logged_out');
  assert.strictEqual(classifyPage({ url: 'https://www.tiktok.com/foryou', title: 'TikTok' }), 'healthy');
});

test('自愈：掉线自动重登成功回 ONLINE_HEALTHY', async () => {
  let loggedIn = false;
  const states = [];
  const heal = new HealController({
    check: async () => loggedIn ? 'healthy' : 'logged_out',
    relogin: async () => { loggedIn = true; return { ok: true }; },
    onState: (env, s) => states.push(s),
  });
  const r = await heal.patrol({ id: 1 });
  assert.strictEqual(r.state, 'ONLINE_HEALTHY');
  assert.deepStrictEqual(states,
    ['PREFLIGHT', 'LAUNCHING', 'SESSION_SUSPECT', 'AUTO_RELOGIN', 'HEALED', 'ONLINE_HEALTHY']);
});

test('自愈：重登命中验证立即停红灯，只试 1 次', async () => {
  let tries = 0; const notices = [];
  const heal = new HealController({
    check: async () => 'logged_out',
    relogin: async () => { tries++; return { ok: false, code: 'need_human' }; },
    notify: (env, s) => notices.push(s),
  });
  const r = await heal.patrol({ id: 2 });
  assert.strictEqual(r.state, 'NEED_HUMAN');
  assert.strictEqual(tries, 1);
  assert.deepStrictEqual(notices, ['NEED_HUMAN']);
});

test('自愈：连续失败硬限 2 次后停手', async () => {
  let tries = 0;
  const heal = new HealController({
    check: async () => 'logged_out',
    relogin: async () => { tries++; return { ok: false, code: 'failed' }; },
  });
  const r = await heal.patrol({ id: 3 });
  assert.strictEqual(r.state, 'NEED_HUMAN');
  assert.strictEqual(tries, MAX_RELOGIN);
});
