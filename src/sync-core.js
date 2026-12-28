'use strict';
// 指纹浏览器管家 · 跨机同步核心（加速线A）
// 环境同步包：cookies + 白名单 localStorage，E2EE 信封加密（AES-256-GCM，
// 密钥由口令 scrypt 派生，服务端/同步目录只存密文零知识）；
// 租约锁防双开（fencing token + 心跳 + 过期接管）；10 版本历史可回滚。
// 纯 Node，Electron 主进程 / runner / 命令行验证共用。不打印任何 cookie 值。
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { createWebSocket } = require('./ws-client');

const MAX_VERSIONS = 10;
const LEASE_TTL_MS = 5 * 60 * 1000;

// ---------- E2EE 信封 ----------
function deriveKey(passphrase, salt) {
  return crypto.scryptSync(String(passphrase), salt, 32,
    { N: 16384, r: 8, p: 1, maxmem: 64 * 1024 * 1024 });
}
// payload: {envId, exportedAt, cookies:[], localStorage:{origin:{k:v}}, meta:{}}
function encryptPackage(payload, passphrase) {
  if (!passphrase) throw new Error('同步包口令必填（E2EE 密钥来源）');
  const salt = crypto.randomBytes(16);
  const iv = crypto.randomBytes(12);
  const key = deriveKey(passphrase, salt);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const body = Buffer.concat([cipher.update(JSON.stringify(payload), 'utf8'), cipher.final()]);
  return {
    format: 'bm-sync-1', envId: payload.envId ?? null,
    exportedAt: payload.exportedAt || new Date().toISOString(),
    cookieCount: (payload.cookies || []).length,
    lsOrigins: Object.keys(payload.localStorage || {}),
    salt: salt.toString('base64'), iv: iv.toString('base64'),
    tag: cipher.getAuthTag().toString('base64'),
    data: body.toString('base64'),
  };
}
function decryptPackage(pkg, passphrase) {
  if (!pkg || pkg.format !== 'bm-sync-1') throw new Error('同步包格式不支持');
  const key = deriveKey(passphrase, Buffer.from(pkg.salt, 'base64'));
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(pkg.iv, 'base64'));
  decipher.setAuthTag(Buffer.from(pkg.tag, 'base64'));
  const plain = Buffer.concat([decipher.update(Buffer.from(pkg.data, 'base64')), decipher.final()]);
  return JSON.parse(plain.toString('utf8'));
}

// ---------- 同步存储：版本 + 租约锁 ----------
// 目录布局（可放本地盘/NAS/VPS 同步目录，内容全是密文）：
//   <dir>/env-<id>/v<version>.json   加密包
//   <dir>/env-<id>/manifest.json     版本清单 + 当前版
//   <dir>/env-<id>/lease.json        租约锁
class SyncStore {
  constructor(dir, { hostId = 'unknown-host', leaseTtlMs = LEASE_TTL_MS } = {}) {
    this.dir = dir; this.hostId = hostId; this.leaseTtlMs = leaseTtlMs;
    fs.mkdirSync(dir, { recursive: true });
  }
  _envDir(envId) {
    const d = path.join(this.dir, `env-${envId}`);
    fs.mkdirSync(d, { recursive: true });
    return d;
  }
  _manifest(envId) {
    const f = path.join(this._envDir(envId), 'manifest.json');
    try { return JSON.parse(fs.readFileSync(f, 'utf8')); }
    catch { return { envId, current: 0, versions: [] }; }
  }
  _saveManifest(envId, m) {
    const f = path.join(this._envDir(envId), 'manifest.json');
    fs.writeFileSync(f + '.tmp', JSON.stringify(m, null, 2));
    fs.renameSync(f + '.tmp', f);
  }
  // 上传新版本（payload 明文只在内存，落盘即密文）；保留最近 10 版
  push(envId, payload, passphrase) {
    const m = this._manifest(envId);
    const version = (m.versions.length ? Math.max(...m.versions.map(v => v.version)) : 0) + 1;
    const pkg = encryptPackage({ ...payload, envId }, passphrase);
    fs.writeFileSync(path.join(this._envDir(envId), `v${version}.json`),
      JSON.stringify(pkg), { mode: 0o600 });
    m.versions.push({ version, exportedAt: pkg.exportedAt, cookieCount: pkg.cookieCount,
      lsOrigins: pkg.lsOrigins, fromHost: this.hostId });
    while (m.versions.length > MAX_VERSIONS) {
      const old = m.versions.shift();
      fs.rmSync(path.join(this._envDir(envId), `v${old.version}.json`), { force: true });
    }
    m.current = version;
    this._saveManifest(envId, m);
    return { version, cookieCount: pkg.cookieCount };
  }
  versions(envId) { return this._manifest(envId); }
  pull(envId, passphrase, version) {
    const m = this._manifest(envId);
    const v = version || m.current;
    if (!v) throw new Error(`环境 ${envId} 没有同步包`);
    const pkg = JSON.parse(fs.readFileSync(
      path.join(this._envDir(envId), `v${v}.json`), 'utf8'));
    return { version: v, payload: decryptPackage(pkg, passphrase) };
  }
  // 回滚：把当前版指针切回旧版（不删新版，可再切回）
  rollback(envId, version) {
    const m = this._manifest(envId);
    if (!m.versions.some(v => v.version === version)) {
      throw new Error(`版本不存在: v${version}`);
    }
    m.current = version;
    this._saveManifest(envId, m);
    return m;
  }
  // ---- 租约锁：同一环境同一时间只许一台机器打开 ----
  _leaseFile(envId) { return path.join(this._envDir(envId), 'lease.json'); }
  lease(envId) {
    try { return JSON.parse(fs.readFileSync(this._leaseFile(envId), 'utf8')); }
    catch { return null; }
  }
  acquireLease(envId, { force = false } = {}) {
    const now = Date.now();
    const cur = this.lease(envId);
    if (cur && cur.hostId !== this.hostId && cur.expiresAt > now && !force) {
      const err = new Error(`环境 ${envId} 正被 ${cur.hostId} 占用（租约到 ${new Date(cur.expiresAt).toISOString()}）`);
      err.code = 'LEASE_HELD'; err.holder = cur.hostId; err.expiresAt = cur.expiresAt;
      throw err;
    }
    const lease = { envId, hostId: this.hostId,
      fencingToken: (cur ? cur.fencingToken || 0 : 0) + 1,
      acquiredAt: now, expiresAt: now + this.leaseTtlMs };
    fs.writeFileSync(this._leaseFile(envId), JSON.stringify(lease), { mode: 0o600 });
    return lease;
  }
  heartbeat(envId, fencingToken) {
    const cur = this.lease(envId);
    if (!cur || cur.hostId !== this.hostId || cur.fencingToken !== fencingToken) {
      const err = new Error('租约已失效或被接管，停止操作防双开');
      err.code = 'LEASE_LOST'; throw err;
    }
    cur.expiresAt = Date.now() + this.leaseTtlMs;
    fs.writeFileSync(this._leaseFile(envId), JSON.stringify(cur), { mode: 0o600 });
    return cur;
  }
  releaseLease(envId, fencingToken) {
    const cur = this.lease(envId);
    if (cur && cur.hostId === this.hostId && cur.fencingToken === fencingToken) {
      fs.rmSync(this._leaseFile(envId), { force: true });
      return true;
    }
    return false;
  }
}

// ---------- CDP 导出 / 注入（管线与 Phase 0 实测一致） ----------
class CDP {
  constructor(ws) {
    this.ws = ws; this.id = 0; this.pending = new Map(); this.handlers = new Map();
    ws.onmessage = ev => {
      const m = JSON.parse(ev.data);
      if (m.id && this.pending.has(m.id)) {
        const p = this.pending.get(m.id); this.pending.delete(m.id);
        m.error ? p.reject(new Error(JSON.stringify(m.error))) : p.resolve(m.result);
      } else if (m.method && this.handlers.has(m.method)) {
        this.handlers.get(m.method).forEach(f => f(m.params, m.sessionId));
      }
    };
  }
  static async connect(port) {
    const v = await (await fetch(`http://127.0.0.1:${port}/json/version`)).json();
    const ws = createWebSocket(v.webSocketDebuggerUrl); // Electron33/Node20 无全局 WS，走内置实现
    await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
    return new CDP(ws);
  }
  send(method, params = {}, sessionId) {
    const id = ++this.id;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      setTimeout(() => {
        if (this.pending.delete(id)) reject(new Error('CDP timeout: ' + method));
      }, 20000);
      this.ws.send(JSON.stringify({ id, method, params,
        ...(sessionId ? { sessionId } : {}) }));
    });
  }
  on(method, fn) {
    if (!this.handlers.has(method)) this.handlers.set(method, []);
    this.handlers.get(method).push(fn);
  }
  close() { try { this.ws.close(); } catch {} }
}
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function evaluate(cdp, sessionId, expression) {
  const r = await cdp.send('Runtime.evaluate',
    { expression, returnByValue: true, awaitPromise: true }, sessionId);
  if (r.exceptionDetails) throw new Error('evaluate failed');
  return r.result.value;
}
async function openTarget(cdp, url) {
  const { targetId } = await cdp.send('Target.createTarget', { url: 'about:blank' });
  const { sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: true });
  await cdp.send('Page.enable', {}, sessionId);
  if (url) { await cdp.send('Page.navigate', { url }, sessionId).catch(() => {}); await sleep(2500); }
  return { targetId, sessionId };
}

// 从运行中环境导出（origins 为 localStorage 白名单，只导这些源）
async function exportSession(port, origins = []) {
  const cdp = await CDP.connect(port);
  try {
    const { cookies } = await cdp.send('Storage.getCookies', {});
    const localStorage = {};
    for (const origin of origins) {
      try {
        const t = await openTarget(cdp, origin + '/');
        localStorage[origin] = JSON.parse(await evaluate(cdp, t.sessionId,
          'JSON.stringify(Object.fromEntries(Object.entries(localStorage)))'));
        await cdp.send('Target.closeTarget', { targetId: t.targetId });
      } catch { localStorage[origin] = {}; }
    }
    return { exportedAt: new Date().toISOString(), cookies, localStorage };
  } finally { cdp.close(); }
}

// 注入到运行中环境；返回注入计数与失败名（不含值）。注入后立即断 CDP。
async function importSession(port, payload) {
  const cdp = await CDP.connect(port);
  try {
    const cookies = (payload.cookies || []).map(c => {
      const o = { name: c.name, value: c.value, domain: c.domain, path: c.path,
        secure: c.secure, httpOnly: c.httpOnly, sameSite: c.sameSite };
      if (c.expires > 0) o.expires = c.expires;
      if (c.partitionKey) o.partitionKey = c.partitionKey;
      if (c.name.startsWith('__Host-')) {
        o.url = 'https://' + String(c.domain || '').replace(/^\./, '') + '/';
        delete o.domain; o.path = '/'; o.secure = true;
      }
      return o;
    });
    let imported = 0; const failed = [];
    for (const c of cookies) {
      try { await cdp.send('Storage.setCookies', { cookies: [c] }); imported++; }
      catch {
        const c2 = { ...c }; delete c2.sameSite; delete c2.partitionKey;
        try { await cdp.send('Storage.setCookies', { cookies: [c2] }); imported++; }
        catch { failed.push(c.name); }
      }
    }
    // localStorage 经 Fetch 虚拟空页面写入，不带空 LS 打真实站点
    for (const [origin, items] of Object.entries(payload.localStorage || {})) {
      if (!items || !Object.keys(items).length) continue;
      const t = await openTarget(cdp, null);
      await cdp.send('Fetch.enable', { patterns: [{ urlPattern: origin + '/*' }] }, t.sessionId);
      const paused = new Promise((res, rej) => {
        cdp.on('Fetch.requestPaused', (p, sid) => { if (sid === t.sessionId) res(p); });
        setTimeout(() => rej(new Error('Fetch pause timeout ' + origin)), 15000);
      });
      cdp.send('Page.navigate', { url: origin + '/' }, t.sessionId).catch(() => {});
      const p = await paused;
      await cdp.send('Fetch.fulfillRequest', { requestId: p.requestId, responseCode: 200,
        responseHeaders: [{ name: 'Content-Type', value: 'text/html' }],
        body: Buffer.from('<html><body>bm</body></html>').toString('base64') }, t.sessionId);
      await sleep(600);
      await evaluate(cdp, t.sessionId,
        `(() => { const items = ${JSON.stringify(items)};` +
        ' for (const [k,v] of Object.entries(items)) localStorage.setItem(k,v); return 1; })()');
      await cdp.send('Fetch.disable', {}, t.sessionId);
      await cdp.send('Target.closeTarget', { targetId: t.targetId });
    }
    return { imported, total: cookies.length, failed,
      lsOrigins: Object.keys(payload.localStorage || {}) };
  } finally { cdp.close(); }
}

module.exports = { encryptPackage, decryptPackage, SyncStore,
  exportSession, importSession, CDP, MAX_VERSIONS, LEASE_TTL_MS };
