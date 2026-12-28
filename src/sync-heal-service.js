'use strict';
// 指纹浏览器管家 v0.3.0 · 同步/自愈服务层（并行线，主线整合 main/renderer/core 字段）
// 把 sync-core（E2EE 同步包 + 租约锁 + CDP 导出/注入）与 heal（8 状态机 +
// 保险库 runner）组装成主进程可直接挂 IPC 的服务：
//   设置（同步目录/口令只报有无）· push/pull/rollback · 租约状态/强制接管
//   · patrol 自愈巡检（状态映射回 EnvStore 色点，红灯 notify 透传）。
// 铁律：口令只经 passphraseProvider 现取现用，不落盘、不回显、不进返回值；
// 同步包明文（cookie/LS 值）不进返回值与日志；凭据不进本层（runner 自理）。
const os = require('os');
const { SyncStore, exportSession, importSession, CDP } = require('./sync-core');
const { HealController, classifyPage, vaultRunnerRelogin, ENV_STATUS } = require('./heal');

function fail(code, message, extra) {
  const err = new Error(message);
  err.code = code;
  if (extra) Object.assign(err, extra);
  return err;
}
const VERDICTS = ['healthy', 'logged_out', 'need_human'];

// 默认掉线探针：经 CDP 读当前页 url/title/text 后 classifyPage。
// 不常驻 Runtime.enable（只发一次 Runtime.evaluate），读完立即断 CDP。
async function defaultProbePage(port) {
  const cdp = await CDP.connect(port);
  try {
    const { targetInfos } = await cdp.send('Target.getTargets', {});
    const pages = (targetInfos || []).filter(t => t.type === 'page');
    const page = pages.find(t => /^https?:/.test(t.url || '')) || pages[0];
    if (!page) throw fail('NO_PAGE', '运行中环境没有可探针的页面');
    const { sessionId } = await cdp.send('Target.attachToTarget',
      { targetId: page.targetId, flatten: true });
    try {
      const r = await cdp.send('Runtime.evaluate', {
        expression: 'JSON.stringify({url:location.href,title:document.title,' +
          'text:(document.body?document.body.innerText:"").slice(0,4000)})',
        returnByValue: true,
      }, sessionId);
      if (r.exceptionDetails) throw fail('PROBE_FAILED', '页面探针 evaluate 失败');
      return JSON.parse(r.result.value);
    } finally {
      await cdp.send('Target.detachFromTarget', { sessionId }).catch(() => {});
    }
  } finally { cdp.close(); }
}

class SyncHealService {
  // opts:
  //   store              EnvStore-like：get(id)->env|null，setStatus(id,status)
  //   syncDir            同步目录（可后置 setSyncDir；内容全是密文）
  //   hostId             本机标识（租约持有者名，默认主机名）
  //   passphraseProvider ()->string 同步口令来源（主线本地加密存后注入）
  //   runner             {command,args} 保险库 runner，或 relogin 函数
  //   reloginFn          env->{ok,code}（优先于 runner，供单测/直连）
  //   notify             (env,state,detail) 红灯通知真人（透传 HealController）
  //   onState            (env,state,envStatus,detail) 可选，setStatus 之外再透传
  //   cdpPortFor         env->port|null 运行中环境的 CDP 端口（null=未运行）
  //   checkFn            可选掉线探针：env->verdict 或 {url,title,text}
  //   exportSession / importSession  可注入（单测假实现），默认 sync-core CDP 管线
  //   probePageFn        可注入默认探针的页面读取：(port,env)->{url,title,text}
  //   heartbeatMs        租约心跳间隔（默认 60s，0=只在关键点心跳）
  //   leaseTtlMs / maxRelogin  透传 SyncStore / HealController
  constructor(opts = {}) {
    const { store } = opts;
    if (!store || typeof store.get !== 'function' ||
        typeof store.setStatus !== 'function') {
      throw fail('NO_STORE', 'SyncHealService 需要 EnvStore-like store（get/setStatus）');
    }
    this.store = store;
    this.hostId = opts.hostId || os.hostname();
    this.passphraseProvider = opts.passphraseProvider || null;
    this.notify = opts.notify || (() => {});
    this.onState = opts.onState || null;
    this.cdpPortFor = opts.cdpPortFor || (() => null);
    this.checkFn = opts.checkFn || null;
    this.probePageFn = opts.probePageFn || null;
    this.exportSession = opts.exportSession || exportSession;
    this.importSession = opts.importSession || importSession;
    this.heartbeatMs = opts.heartbeatMs ?? 60000;
    this.leaseTtlMs = opts.leaseTtlMs;
    this.maxRelogin = opts.maxRelogin;

    // 重登：reloginFn > runner 函数 > runner{command,args} 保险库适配器 > 未配置
    if (typeof opts.reloginFn === 'function') this.reloginFn = opts.reloginFn;
    else if (typeof opts.runner === 'function') this.reloginFn = opts.runner;
    else if (opts.runner && opts.runner.command) {
      this.reloginFn = vaultRunnerRelogin(opts.runner);
    } else this.reloginFn = null;

    this.syncDir = null;
    this.syncStore = null;
    if (opts.syncDir) this.setSyncDir(opts.syncDir);

    this.healers = new Map();   // envId -> HealController（每环境独立状态机）
    this.inFlight = new Set();  // 同环境 push/pull/patrol 防重入
  }

  // ---------- 设置 ----------
  setSyncDir(dir) {
    if (!dir || typeof dir !== 'string') {
      throw fail('NO_SYNC_DIR', '同步目录必填');
    }
    this.syncDir = dir;
    this.syncStore = new SyncStore(dir,
      { hostId: this.hostId, leaseTtlMs: this.leaseTtlMs });
    return this.getSettings();
  }
  // 口令不落盘不回显：只报 hasPassphrase，绝不带口令值。
  getSettings() {
    let hasPassphrase = false;
    try {
      const pw = this.passphraseProvider && this.passphraseProvider();
      hasPassphrase = typeof pw === 'string' && pw.length > 0;
    } catch { hasPassphrase = false; }
    return { syncDir: this.syncDir, hostId: this.hostId,
      hasPassphrase, hasRunner: !!this.reloginFn };
  }

  // ---------- 内部守卫 ----------
  _syncStore() {
    if (!this.syncStore) throw fail('NO_SYNC_DIR', '未设置同步目录');
    return this.syncStore;
  }
  _env(envId) {
    const env = this.store.get(envId);
    if (!env) throw fail('ENV_NOT_FOUND', `环境不存在: ${envId}`);
    return env;
  }
  async _passphrase() {
    const pw = this.passphraseProvider ? await this.passphraseProvider() : '';
    if (!pw || typeof pw !== 'string') {
      throw fail('NO_PASSPHRASE', '未设置同步口令（E2EE 密钥来源）');
    }
    return pw;
  }
  async _cdpPort(env) {
    const port = await this.cdpPortFor(env);
    if (!port || !Number.isFinite(Number(port))) {
      throw fail('NOT_RUNNING', `环境 ${env.id} 未运行（无 CDP 端口）`);
    }
    return Number(port);
  }
  _guard(envId, kind) {
    const key = `${kind}:${envId}`;
    if (this.inFlight.has(key)) {
      throw fail('IN_PROGRESS', `环境 ${envId} 已有 ${kind} 在进行中`);
    }
    this.inFlight.add(key);
    return () => this.inFlight.delete(key);
  }
  // 租约包裹：acquire → 周期 heartbeat → finally release。
  // fn(lease, assertLease)：关键写操作前调 assertLease，被接管抛 LEASE_LOST 停手。
  async _withLease(envId, { force = false } = {}, fn) {
    const store = this._syncStore();
    const lease = store.acquireLease(envId, { force }); // 他机占用抛 LEASE_HELD
    let heartbeatError = null;
    let timer = null;
    if (this.heartbeatMs > 0) {
      timer = setInterval(() => {
        try { store.heartbeat(envId, lease.fencingToken); }
        catch (e) { heartbeatError = e; clearInterval(timer); }
      }, this.heartbeatMs);
      if (timer.unref) timer.unref();
    }
    const assertLease = () => {
      if (heartbeatError) throw heartbeatError;
      store.heartbeat(envId, lease.fencingToken);
    };
    try {
      return await fn(lease, assertLease);
    } finally {
      if (timer) clearInterval(timer);
      try { store.releaseLease(envId, lease.fencingToken); } catch { /* 已被接管则无事 */ }
    }
  }
  _leaseView(envId) {
    const lease = this._syncStore().lease(envId);
    if (!lease) {
      return { envId, held: false, heldByMe: false, expired: false, lease: null };
    }
    const expired = lease.expiresAt <= Date.now();
    return {
      envId, held: !expired, heldByMe: lease.hostId === this.hostId && !expired,
      expired, holder: lease.hostId, expiresAt: lease.expiresAt,
      // 不回显 fencingToken：它只在本层心跳/释放时用
      lease: { hostId: lease.hostId, acquiredAt: lease.acquiredAt,
        expiresAt: lease.expiresAt },
    };
  }

  // ---------- 同步状态 / 租约 ----------
  // 版本清单 + 租约（不要求本地已有该环境：新机导入前也能查）
  syncStatus(envId) {
    const m = this._syncStore().versions(envId);
    return { envId, current: m.current, hasPackage: m.current > 0,
      versions: m.versions.map(v => ({ ...v })), lease: this._leaseView(envId) };
  }
  leaseStatus(envId) { return this._leaseView(envId); }
  // 界面「强制接管」二次确认后调用：抢下他机租约，本机成为持有者。
  forceTakeover(envId) {
    this._env(envId);
    this._syncStore().acquireLease(envId, { force: true });
    return { ...this._leaseView(envId), takenOver: true };
  }
  // 打开环境前占租约（防双开）；force 同 forceTakeover。
  acquireLease(envId, { force = false } = {}) {
    this._env(envId);
    this._syncStore().acquireLease(envId, { force });
    return this._leaseView(envId);
  }
  // 只释放本机持有的租约（关环境时调用）；他机持有返回 released:false。
  releaseLease(envId) {
    const store = this._syncStore();
    const lease = store.lease(envId);
    const released = !!(lease && lease.hostId === this.hostId &&
      store.releaseLease(envId, lease.fencingToken));
    return { envId, released, lease: this._leaseView(envId) };
  }

  // ---------- push / pull / rollback ----------
  // 运行中环境导出（env.syncOrigins 白名单 LS）→ E2EE 入仓新版本。
  async push(envId, { force = false } = {}) {
    const env = this._env(envId);
    const passphrase = await this._passphrase();
    const port = await this._cdpPort(env);
    const done = this._guard(envId, 'sync');
    try {
      return await this._withLease(envId, { force }, async (lease, assertLease) => {
        const payload = await this.exportSession(port, env.syncOrigins || []);
        assertLease(); // 导出期间被接管则停手，不写仓
        const r = this._syncStore().push(envId, payload, passphrase);
        return { envId, version: r.version, cookieCount: r.cookieCount,
          lsOrigins: Object.keys(payload.localStorage || {}),
          exportedAt: payload.exportedAt || null };
      });
    } finally { done(); }
  }
  // 租约后拉取（version 缺省当前版；force=强制接管他机租约）→ 注入运行中环境。
  // 返回只含计数，不含同步包明文。
  async pull(envId, { version, force = false } = {}) {
    const env = this._env(envId);
    if (version !== undefined &&
        (!Number.isInteger(version) || version <= 0)) {
      throw fail('INVALID_VERSION', `版本号不合法: ${version}`);
    }
    const passphrase = await this._passphrase();
    const port = await this._cdpPort(env);
    const done = this._guard(envId, 'sync');
    try {
      return await this._withLease(envId, { force }, async (lease, assertLease) => {
        let pulled;
        try {
          pulled = this._syncStore().pull(envId, passphrase, version);
        } catch (e) { throw this._mapPullError(e, envId, version); }
        assertLease(); // 注入前确认租约仍在本机，防双开写
        const r = await this.importSession(port, pulled.payload);
        assertLease();
        return { envId, version: pulled.version, ...r };
      });
    } finally { done(); }
  }
  _mapPullError(e, envId, version) {
    if (e.code === 'ENOENT') {
      return fail('VERSION_NOT_FOUND', `同步包版本不存在: v${version}`);
    }
    if (e.code) return e;
    if (/没有同步包/.test(e.message)) {
      return fail('NO_SYNC_PACKAGE', `环境 ${envId} 没有同步包`);
    }
    // AES-GCM 验签失败基本就是口令不对（或包损坏）
    return fail('BAD_PASSPHRASE', '同步包解密失败（口令不对或包损坏）');
  }
  // 回滚当前版指针（不删新版）；他机持有租约时拒绝，force 可越过。
  rollback(envId, version, { force = false } = {}) {
    if (!Number.isInteger(version) || version <= 0) {
      throw fail('INVALID_VERSION', `版本号不合法: ${version}`);
    }
    const view = this._leaseView(envId);
    if (view.held && !view.heldByMe && !force) {
      throw fail('LEASE_HELD',
        `环境 ${envId} 正被 ${view.holder} 占用，回滚需先接管`,
        { holder: view.holder, expiresAt: view.expiresAt });
    }
    let m;
    try {
      m = this._syncStore().rollback(envId, version);
    } catch (e) {
      throw fail('VERSION_NOT_FOUND', e.message);
    }
    return { envId, current: m.current,
      versions: m.versions.map(v => ({ ...v })) };
  }

  // ---------- 自愈巡检 ----------
  _healer(envId) {
    if (!this.healers.has(envId)) {
      this.healers.set(envId, new HealController({
        check: env => this._check(env),
        relogin: env => this._relogin(env),
        notify: (env, state, detail) => this.notify(env, state, detail),
        onState: (env, state, envStatus, detail) => {
          try { this.store.setStatus(env.id, envStatus); } catch { /* 环境已删不阻断巡检 */ }
          if (this.onState) this.onState(env, state, envStatus, detail);
        },
        maxRelogin: this.maxRelogin,
      }));
    }
    return this.healers.get(envId);
  }
  async _check(env) {
    if (this.checkFn) {
      const r = await this.checkFn(env);
      if (typeof r === 'string') {
        if (!VERDICTS.includes(r)) {
          throw fail('INVALID_CHECK_RESULT', `checkFn 返回未知判定: ${r}`);
        }
        return r;
      }
      if (r && typeof r === 'object') return classifyPage(r);
      throw fail('INVALID_CHECK_RESULT', 'checkFn 须返回判定字符串或 {url,title,text}');
    }
    const port = await this._cdpPort(env); // 无 CDP 端口抛 NOT_RUNNING
    const page = this.probePageFn
      ? await this.probePageFn(port, env)
      : await defaultProbePage(port);
    return classifyPage(page);
  }
  async _relogin(env) {
    if (!this.reloginFn) {
      // 配置缺失不是重试能解决的：直接转真人，不空转 2 次
      return { ok: false, code: 'need_human',
        detail: '未配置保险库 runner / reloginFn，无法自动重登' };
    }
    return this.reloginFn(env);
  }
  // 巡检一轮：健康→logged_in；掉线→保险库重登（硬限见 heal.js）；
  // 验证命中/重登耗尽→needs_verify + notify 真人。
  async patrol(envId) {
    const env = this._env(envId);
    if (!this.checkFn) await this._cdpPort(env); // 未运行先抛，不污染状态机
    const done = this._guard(envId, 'patrol');
    try {
      const r = await this._healer(envId).patrol(env);
      return { envId, ...r, envStatus: ENV_STATUS[r.state] };
    } catch (e) {
      // 巡检中途环境没了：丢弃该环境状态机，下次巡检从 IDLE 重新开始
      if (e.code === 'NOT_RUNNING') this.healers.delete(envId);
      throw e;
    } finally { done(); }
  }
  healState(envId) {
    const healer = this.healers.get(envId);
    const rec = healer && healer.perEnv.get(envId);
    const state = rec ? rec.state : 'IDLE';
    return { envId, state, envStatus: ENV_STATUS[state],
      attempts: rec ? rec.attempts : 0,
      history: rec ? rec.history.map(h => ({ ...h })) : [] };
  }
  // 人工处理完（NEED_HUMAN 后）重置状态机，允许再次巡检。
  resetHeal(envId) {
    const env = this._env(envId);
    const healer = this.healers.get(envId);
    if (healer) {
      try { healer.reset(env); }
      catch { this.healers.delete(envId); } // 非法迁移状态直接弃机重来
    }
    return this.healState(envId);
  }
}

module.exports = { SyncHealService, defaultProbePage };
