'use strict';
// SyncHealService 服务层测试：假 store / 假 check·relogin / 注入 export·import / 临时目录
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { SyncHealService } = require('../src/sync-heal-service');
const { SyncStore } = require('../src/sync-core');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'bm-svc-'));
const payload = n => ({ exportedAt: new Date().toISOString(),
  cookies: [{ name: 'probe', value: 'synthetic-' + n, domain: '.example.com', path: '/' }],
  localStorage: { 'https://example.com': { probe: 'v' + n } } });

function fakeStore() {
  const envs = new Map([[1, { id: 1, name: 'env-1', status: 'running',
    syncOrigins: ['https://example.com'], vaultEntryId: 8 }]]);
  return {
    envs, statusLog: [],
    get(id) { return envs.get(id) || null; },
    setStatus(id, status) {
      const env = envs.get(id);
      if (!env) throw new Error(`环境不存在: ${id}`);
      env.status = status; this.statusLog.push([id, status]);
      return env;
    },
  };
}
// 基础服务：口令可变、CDP 端口可变、export/import 假实现可观察
function makeService(over = {}) {
  const ctx = { pw: 'correct horse', port: 9222, exportedOrigins: null,
    imported: null, exportPayload: payload(1), store: fakeStore() };
  const svc = new SyncHealService({
    store: ctx.store, syncDir: tmp(), hostId: 'host-a',
    passphraseProvider: () => ctx.pw,
    cdpPortFor: () => ctx.port,
    exportSession: async (port, origins) => {
      ctx.exportedOrigins = origins; ctx.exportPort = port;
      return ctx.exportPayload;
    },
    importSession: async (port, p) => {
      ctx.imported = p; ctx.importPort = port;
      return { imported: p.cookies.length, total: p.cookies.length,
        failed: [], lsOrigins: Object.keys(p.localStorage || {}) };
    },
    heartbeatMs: 0,
    ...over,
  });
  return { svc, ctx };
}
const rejectsCode = async (promise, code) => {
  await assert.rejects(promise, e => e.code === code);
};

test('getSettings/setSyncDir：只报 hasPassphrase，口令不回显', async () => {
  const { svc, ctx } = makeService();
  const s = svc.getSettings();
  assert.strictEqual(s.hasPassphrase, true);
  assert.strictEqual(s.hostId, 'host-a');
  assert.ok(!JSON.stringify(s).includes('correct horse'));
  ctx.pw = '';
  assert.strictEqual(svc.getSettings().hasPassphrase, false);
  ctx.pw = 'correct horse';
  const dir2 = tmp();
  const s2 = svc.setSyncDir(dir2);
  assert.strictEqual(s2.syncDir, dir2);
  await svc.push(1); // 切目录后写入新目录
  assert.strictEqual(svc.syncStatus(1).current, 1);
  assert.ok(fs.existsSync(path.join(dir2, 'env-1', 'manifest.json')));
  assert.throws(() => svc.setSyncDir(''), e => e.code === 'NO_SYNC_DIR');
});

test('未设同步目录：syncStatus/push 抛 NO_SYNC_DIR', async () => {
  const svc = new SyncHealService({ store: fakeStore(),
    passphraseProvider: () => 'pw', cdpPortFor: () => 9222 });
  assert.strictEqual(svc.getSettings().syncDir, null);
  assert.throws(() => svc.syncStatus(1), e => e.code === 'NO_SYNC_DIR');
  await rejectsCode(svc.push(1), 'NO_SYNC_DIR');
});

test('push/pull 往返：syncOrigins 透传、租约释放、明文不进返回值', async () => {
  const { svc, ctx } = makeService();
  const pushed = await svc.push(1);
  assert.strictEqual(pushed.version, 1);
  assert.strictEqual(pushed.cookieCount, 1);
  assert.deepStrictEqual(ctx.exportedOrigins, ['https://example.com']);
  assert.strictEqual(ctx.exportPort, 9222);
  assert.ok(!JSON.stringify(pushed).includes('synthetic-1'));
  assert.strictEqual(svc.leaseStatus(1).held, false); // push 后已释放
  const st = svc.syncStatus(1);
  assert.strictEqual(st.current, 1);
  assert.strictEqual(st.hasPackage, true);
  assert.strictEqual(st.versions.length, 1);
  assert.strictEqual(st.versions[0].fromHost, 'host-a');
  const pulled = await svc.pull(1);
  assert.strictEqual(pulled.version, 1);
  assert.strictEqual(pulled.imported, 1);
  assert.strictEqual(ctx.imported.cookies[0].value, 'synthetic-1');
  assert.strictEqual(ctx.imported.localStorage['https://example.com'].probe, 'v1');
  assert.ok(!JSON.stringify(pulled).includes('synthetic-1'));
  assert.strictEqual(svc.leaseStatus(1).held, false);
});

test('push/pull/patrol 无 CDP 端口抛 NOT_RUNNING，状态机不被污染', async () => {
  const { svc, ctx } = makeService();
  ctx.port = null;
  await rejectsCode(svc.push(1), 'NOT_RUNNING');
  await rejectsCode(svc.pull(1), 'NOT_RUNNING');
  await rejectsCode(svc.patrol(1), 'NOT_RUNNING'); // 默认探针需 CDP
  assert.strictEqual(svc.healState(1).state, 'IDLE');
});

test('无口令 push/pull 抛 NO_PASSPHRASE；错口令 pull 抛 BAD_PASSPHRASE', async () => {
  const { svc, ctx } = makeService();
  await svc.push(1);
  ctx.pw = '';
  await rejectsCode(svc.push(1), 'NO_PASSPHRASE');
  await rejectsCode(svc.pull(1), 'NO_PASSPHRASE');
  ctx.pw = 'wrong';
  await rejectsCode(svc.pull(1), 'BAD_PASSPHRASE');
  assert.strictEqual(svc.leaseStatus(1).held, false); // 失败也释放租约
});

test('他机租约：push 抛 LEASE_HELD，pull force 接管，forceTakeover/leaseStatus', async () => {
  const { svc, ctx } = makeService();
  await svc.push(1);
  const other = new SyncStore(svc.syncDir, { hostId: 'host-b' });
  other.acquireLease(1);
  const view = svc.leaseStatus(1);
  assert.strictEqual(view.held, true);
  assert.strictEqual(view.heldByMe, false);
  assert.strictEqual(view.holder, 'host-b');
  assert.strictEqual(view.lease.fencingToken, undefined); // 不回显 fencing
  await rejectsCode(svc.push(1), 'LEASE_HELD');
  await rejectsCode(svc.pull(1), 'LEASE_HELD');
  const pulled = await svc.pull(1, { force: true }); // 强制接管后拉取
  assert.strictEqual(pulled.version, 1);
  assert.strictEqual(ctx.imported.cookies[0].value, 'synthetic-1');
  other.acquireLease(1, { force: true });
  const taken = svc.forceTakeover(1);
  assert.strictEqual(taken.takenOver, true);
  assert.strictEqual(taken.heldByMe, true);
  assert.strictEqual(svc.releaseLease(1).released, true);
  assert.strictEqual(svc.leaseStatus(1).held, false);
});

test('rollback 切指针、pull 指定版、缺版抛 VERSION_NOT_FOUND', async () => {
  const { svc, ctx } = makeService();
  await svc.push(1);
  ctx.exportPayload = payload(2);
  await svc.push(1);
  assert.strictEqual(svc.syncStatus(1).current, 2);
  const rb = svc.rollback(1, 1);
  assert.strictEqual(rb.current, 1);
  await svc.pull(1);
  assert.strictEqual(ctx.imported.cookies[0].value, 'synthetic-1');
  await svc.pull(1, { version: 2 });
  assert.strictEqual(ctx.imported.cookies[0].value, 'synthetic-2');
  assert.throws(() => svc.rollback(1, 99), e => e.code === 'VERSION_NOT_FOUND');
  assert.throws(() => svc.rollback(1, 0), e => e.code === 'INVALID_VERSION');
  await rejectsCode(svc.pull(1, { version: 99 }), 'VERSION_NOT_FOUND');
});

test('无同步包 pull 抛 NO_SYNC_PACKAGE；环境不存在抛 ENV_NOT_FOUND', async () => {
  const { svc } = makeService();
  await rejectsCode(svc.pull(1), 'NO_SYNC_PACKAGE');
  await rejectsCode(svc.push(999), 'ENV_NOT_FOUND');
  await rejectsCode(svc.patrol(999), 'ENV_NOT_FOUND');
  assert.throws(() => svc.forceTakeover(999), e => e.code === 'ENV_NOT_FOUND');
  // syncStatus 不要求本地有环境（新机导入前可查）
  assert.strictEqual(svc.syncStatus(999).hasPackage, false);
});

test('export 失败也释放租约', async () => {
  const { svc } = makeService({
    exportSession: async () => { throw new Error('CDP 断了'); },
  });
  await assert.rejects(svc.push(1), /CDP 断了/);
  assert.strictEqual(svc.leaseStatus(1).held, false);
});

test('patrol 健康：ONLINE_HEALTHY + store 状态 logged_in', async () => {
  const { svc, ctx } = makeService({ checkFn: async () => 'healthy' });
  const r = await svc.patrol(1);
  assert.strictEqual(r.state, 'ONLINE_HEALTHY');
  assert.strictEqual(r.envStatus, 'logged_in');
  assert.strictEqual(ctx.store.get(1).status, 'logged_in');
  assert.strictEqual(svc.healState(1).state, 'ONLINE_HEALTHY');
});

test('patrol 掉线自动重登成功：healing→logged_in，reloginFn 收到 env', async () => {
  let loggedIn = false; let reloginEnv = null;
  const { svc, ctx } = makeService({
    checkFn: async () => loggedIn ? 'healthy' : 'logged_out',
    reloginFn: async env => { reloginEnv = env; loggedIn = true; return { ok: true }; },
  });
  const r = await svc.patrol(1);
  assert.strictEqual(r.state, 'ONLINE_HEALTHY');
  assert.strictEqual(r.healed, true);
  assert.strictEqual(reloginEnv.vaultEntryId, 8);
  assert.strictEqual(ctx.store.get(1).status, 'logged_in');
  assert.ok(ctx.store.statusLog.some(([, s]) => s === 'healing'));
});

test('patrol 验证命中：NEED_HUMAN + notify 透传 + needs_verify，resetHeal 后可再巡检', async () => {
  const notices = [];
  let verdict = 'need_human';
  const { svc, ctx } = makeService({
    checkFn: async () => verdict,
    reloginFn: async () => ({ ok: true }),
    notify: (env, state, detail) => notices.push([env.id, state, detail]),
  });
  const r = await svc.patrol(1);
  assert.strictEqual(r.state, 'NEED_HUMAN');
  assert.strictEqual(ctx.store.get(1).status, 'needs_verify');
  assert.strictEqual(notices.length, 1);
  assert.strictEqual(notices[0][1], 'NEED_HUMAN');
  assert.strictEqual(svc.healState(1).state, 'NEED_HUMAN');
  svc.resetHeal(1);
  assert.strictEqual(svc.healState(1).state, 'IDLE');
  verdict = 'healthy';
  assert.strictEqual((await svc.patrol(1)).state, 'ONLINE_HEALTHY');
});

test('patrol 默认探针：probePageFn 页面经 classifyPage 判定后自愈', async () => {
  let page = { url: 'https://www.tiktok.com/login', title: 'Log in', text: '' };
  const { svc } = makeService({
    probePageFn: async port => { assert.strictEqual(port, 9222); return page; },
    reloginFn: async () => {
      page = { url: 'https://www.tiktok.com/foryou', title: 'TikTok', text: '' };
      return { ok: true };
    },
  });
  const r = await svc.patrol(1);
  assert.strictEqual(r.state, 'ONLINE_HEALTHY');
  assert.strictEqual(r.healed, true);
});

test('patrol 未配置 runner：掉线直接转真人（不空转重试）', async () => {
  const notices = [];
  const { svc, ctx } = makeService({
    checkFn: async () => 'logged_out',
    notify: (env, state) => notices.push(state),
  });
  assert.strictEqual(svc.getSettings().hasRunner, false);
  const r = await svc.patrol(1);
  assert.strictEqual(r.state, 'NEED_HUMAN');
  assert.strictEqual(r.attempts, 1);
  assert.deepStrictEqual(notices, ['NEED_HUMAN']);
  assert.strictEqual(ctx.store.get(1).status, 'needs_verify');
});

test('checkFn 返回页面对象走 classifyPage；未知判定抛 INVALID_CHECK_RESULT', async () => {
  const { svc } = makeService({
    checkFn: async () => ({ url: 'https://example.com/challenge/recaptcha',
      title: '', text: '' }),
    reloginFn: async () => ({ ok: true }),
  });
  assert.strictEqual((await svc.patrol(1)).state, 'NEED_HUMAN');
  const bad = makeService({ checkFn: async () => 'whatever' }).svc;
  await rejectsCode(bad.patrol(1), 'INVALID_CHECK_RESULT');
});
