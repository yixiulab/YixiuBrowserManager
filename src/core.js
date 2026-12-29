'use strict';
// 指纹浏览器管家核心层：环境存储 / 代理探测 / 浏览器启动关闭 / 窗口平铺
// 纯 Node 实现，Electron 主进程与命令行验证共用同一套逻辑。
const fs = require('fs');
const path = require('path');
const net = require('net');
const os = require('os');
const crypto = require('crypto');
const { spawn, execFile } = require('child_process');
const { encryptSecrets, decryptSecrets, needsMigration } = require('./secret-store');

const STATUSES = ['stopped', 'running', 'logged_in', 'healing', 'needs_verify'];


// ---- 指纹对齐：按代理地区对齐时区/语言/分辨率（不做 JS 伪造，老师结论）----
const REGION_PROFILES = {
  '美国': { timezone: 'America/New_York', language: 'en-US', width: 1920, height: 1080 },
  'US': { timezone: 'America/New_York', language: 'en-US', width: 1920, height: 1080 },
  '英国': { timezone: 'Europe/London', language: 'en-GB', width: 1920, height: 1080 },
  'GB': { timezone: 'Europe/London', language: 'en-GB', width: 1920, height: 1080 },
  '意大利': { timezone: 'Europe/Rome', language: 'it-IT', width: 1920, height: 1080 },
  'IT': { timezone: 'Europe/Rome', language: 'it-IT', width: 1920, height: 1080 },
  '德国': { timezone: 'Europe/Berlin', language: 'de-DE', width: 1920, height: 1080 },
  'DE': { timezone: 'Europe/Berlin', language: 'de-DE', width: 1920, height: 1080 },
  '法国': { timezone: 'Europe/Paris', language: 'fr-FR', width: 1920, height: 1080 },
  'FR': { timezone: 'Europe/Paris', language: 'fr-FR', width: 1920, height: 1080 },
  '西班牙': { timezone: 'Europe/Madrid', language: 'es-ES', width: 1920, height: 1080 },
  '荷兰': { timezone: 'Europe/Amsterdam', language: 'nl-NL', width: 1920, height: 1080 },
  '日本': { timezone: 'Asia/Tokyo', language: 'ja-JP', width: 1920, height: 1080 },
  'JP': { timezone: 'Asia/Tokyo', language: 'ja-JP', width: 1920, height: 1080 },
  '新加坡': { timezone: 'Asia/Singapore', language: 'en-SG', width: 1920, height: 1080 },
  'SG': { timezone: 'Asia/Singapore', language: 'en-SG', width: 1920, height: 1080 },
  '中国': { timezone: 'Asia/Shanghai', language: 'zh-CN', width: 1920, height: 1080 },
  'CN': { timezone: 'Asia/Shanghai', language: 'zh-CN', width: 1920, height: 1080 },
  '香港': { timezone: 'Asia/Hong_Kong', language: 'zh-HK', width: 1920, height: 1080 },
  '台湾': { timezone: 'Asia/Taipei', language: 'zh-TW', width: 1920, height: 1080 },
  '加拿大': { timezone: 'America/Toronto', language: 'en-CA', width: 1920, height: 1080 },
  '澳大利亚': { timezone: 'Australia/Sydney', language: 'en-AU', width: 1920, height: 1080 },
  '巴西': { timezone: 'America/Sao_Paulo', language: 'pt-BR', width: 1920, height: 1080 },
  '印度': { timezone: 'Asia/Kolkata', language: 'en-IN', width: 1920, height: 1080 },
  '肯尼亚': { timezone: 'Africa/Nairobi', language: 'en-KE', width: 1920, height: 1080 },
  '尼日利亚': { timezone: 'Africa/Lagos', language: 'en-NG', width: 1920, height: 1080 },
};
function fingerprintForRegion(region) {
  if (!region) return { timezone: 'Europe/Rome', language: 'zh-CN', width: 1920, height: 1080, userAgent: '' };
  const hit = REGION_PROFILES[String(region).trim()] ||
    REGION_PROFILES[String(region).trim().toUpperCase()];
  return { ...(hit || { timezone: 'Europe/Rome', language: 'en-US', width: 1920, height: 1080 }), userAgent: '' };
}
function normalizeFingerprint(fp, proxy) {
  const base = fingerprintForRegion(proxy && proxy.region);
  if (!fp) return { ...base, timezoneMode: 'auto' };
  return {
    // 时区默认自动：启动时按代理出口 IP 地理位置确定；手动模式才用填写值
    timezoneMode: fp.timezoneMode === 'manual' ? 'manual' : 'auto',
    timezone: fp.timezone || base.timezone,
    language: fp.language || base.language,
    width: Number(fp.width) || base.width,
    height: Number(fp.height) || base.height,
    userAgent: fp.userAgent || '',
  };
}
// 代理批量导入解析：每行一条，支持
// socks5://user:pass@host:port | http://host:port | host:port | host:port:user:pass
// user:pass@host:port | host,port,user,pass,地区,类型 ；行尾 |地区 或 #地区
function parseProxyLines(text) {
  const rows = [], errors = [];
  String(text || '').split(/\r?\n/).forEach((raw, i) => {
    let line = raw.trim();
    if (!line || line.startsWith('//')) return;
    let region = '';
    const rm = line.match(/[|#]\s*([^|#]+)$/);
    if (rm && !line.includes('://')) { region = rm[1].trim(); line = line.slice(0, rm.index).trim(); }
    try {
      let type = 'http', host, port, username = '', password = '';
      if (line.includes('://')) {
        const u = new URL(line);
        type = u.protocol.replace(':', '').replace('socks5h', 'socks5');
        host = u.hostname; port = Number(u.port);
        username = decodeURIComponent(u.username || '');
        password = decodeURIComponent(u.password || '');
        if (u.searchParams.get('region')) region = u.searchParams.get('region');
      } else if (line.includes(',')) {
        const parts = line.split(',').map(x => x.trim());
        [host, port, username = '', password = '', region = region, type = 'http'] = parts;
        port = Number(port);
      } else if (line.includes('@')) {
        const [cred, hp] = line.split('@');
        [username, password = ''] = cred.split(':');
        [host, port] = hp.split(':'); port = Number(port);
      } else {
        const parts = line.split(':');
        if (parts.length === 2) { [host, port] = parts; }
        else if (parts.length >= 4) { host = parts[0]; port = parts[1]; username = parts[2]; password = parts.slice(3).join(':'); }
        else throw new Error('格式无法识别');
        port = Number(port);
      }
      const proxy = normalizeProxy({ type, host, port, username, password, region });
      if (!proxy) throw new Error('地址/端口缺失');
      rows.push(proxy);
    } catch (e) { errors.push({ line: i + 1, text: raw.trim(), error: e.message }); }
  });
  return { rows, errors };
}

function defaultDataDir() {
  if (process.env.BROWSER_MANAGER_DATA) return process.env.BROWSER_MANAGER_DATA;
  return path.join(__dirname, '..', 'data');
}

// 无 safeStorage 时（CLI/验证脚本）的本机密钥文件 cipher：AES-256-GCM，
// 密钥文件 0600 存数据目录。Electron 主进程优先注入 safeStorage cipher。
function makeFileKeyCipher(dataDir) {
  const keyFile = path.join(dataDir, '.secret-key');
  let key;
  try { key = Buffer.from(fs.readFileSync(keyFile, 'utf8').trim(), 'base64'); }
  catch { key = crypto.randomBytes(32); fs.mkdirSync(dataDir, { recursive: true });
    fs.writeFileSync(keyFile, key.toString('base64'), { mode: 0o600 }); }
  if (key.length !== 32) throw new Error('本机密钥文件损坏，拒绝读写代理账密');
  return {
    encrypt(str) { const iv = crypto.randomBytes(12);
      const c = crypto.createCipheriv('aes-256-gcm', key, iv);
      const ct = Buffer.concat([c.update(str, 'utf8'), c.final()]);
      return Buffer.concat([iv, c.getAuthTag(), ct]).toString('base64'); },
    decrypt(b64) { const buf = Buffer.from(b64, 'base64');
      const d = crypto.createDecipheriv('aes-256-gcm', key, buf.subarray(0, 12));
      d.setAuthTag(buf.subarray(12, 28));
      return Buffer.concat([d.update(buf.subarray(28)), d.final()]).toString('utf8'); },
  };
}

class EnvStore {
  constructor(dataDir, { hostId, hostName, cipher = null, allowPlaintextSecrets = false } = {}) {
    this.allowPlaintextSecrets = allowPlaintextSecrets;
    this.cipher = cipher || (allowPlaintextSecrets ? null : makeFileKeyCipher(dataDir || defaultDataDir()));
    // 主宿主机锚定：本机身份。hostId 默认取机器名，数据目录搬到别的机器时
    // 环境的 homeHostId 与当前 hostId 不一致即判定为非主宿主机。
    this.hostId = hostId || process.env.BROWSER_MANAGER_HOST_ID || os.hostname();
    this.hostName = hostName || process.env.BROWSER_MANAGER_HOST_NAME || os.hostname();
    this.dataDir = dataDir || defaultDataDir();
    this.file = path.join(this.dataDir, 'store.json');
    this.profilesDir = path.join(this.dataDir, 'profiles');
    fs.mkdirSync(this.profilesDir, { recursive: true });
    this.data = this._load();
    if (this._migratePending) { this._migratePending = null; this.save(); }
  }
  _load() {
    try {
      const d = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      if (d && Array.isArray(d.envs)) {
        let plain;
        try {
          plain = decryptSecrets(d, this.cipher,
            { allowPlaintext: this.allowPlaintextSecrets });
        } catch (e) {
          // CLI 本机密钥加密的 store 被 Electron safeStorage 打开（或反之）：
          // 回退本机密钥解密并迁移重写为当前 cipher。
          if (!e.code || !String(e.code).startsWith('SECRET_')) throw e;
          plain = decryptSecrets(d, makeFileKeyCipher(this.dataDir),
            { allowPlaintext: this.allowPlaintextSecrets });
          this._migratePending = plain;
          return plain;
        }
        if (needsMigration(d) && this.cipher) this._migratePending = plain;
        return plain;
      }
    } catch (e) {
      if (e && e.code && String(e.code).startsWith('SECRET_')) throw e;
    }
    return { seq: 0, envs: [] };
  }
  save() {
    fs.mkdirSync(this.dataDir, { recursive: true });
    const tmp = this.file + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(encryptSecrets(this.data, this.cipher, { allowPlaintext: this.allowPlaintextSecrets }), null, 2));
    fs.renameSync(tmp, this.file);
  }
  list({ search = '', group = '', status = '', page = 1, pageSize = 50 } = {}) {
    let rows = this.data.envs.slice();
    if (search) {
      const q = search.toLowerCase();
      rows = rows.filter(e => [e.id, e.name, e.platform, e.group,
        e.proxy && e.proxy.host].join(' ').toLowerCase().includes(q));
    }
    if (group) rows = rows.filter(e => e.group === group);
    if (status) rows = rows.filter(e => e.status === status);
    const total = rows.length;
    const pages = Math.max(1, Math.ceil(total / pageSize));
    page = Math.min(Math.max(1, page), pages);
    return { total, page, pages, pageSize,
      rows: rows.slice((page - 1) * pageSize, page * pageSize) };
  }
  get(id) { return this.data.envs.find(e => e.id === Number(id)) || null; }
  create(input = {}) {
    const id = ++this.data.seq;
    const env = {
      id,
      name: input.name || `ENV-${String(id).padStart(2, '0')}`,
      platform: input.platform || '',
      group: input.group || '默认分组',
      proxy: this.resolveProxyInput(input),
      proxyId: input.proxyId ? +input.proxyId : null,
      fingerprint: normalizeFingerprint(input.fingerprint, this.resolveProxyInput(input)),
      homeHostId: input.homeHostId || this.hostId,
      homeHostName: input.homeHostName || this.hostName,
      startUrl: input.startUrl || 'about:blank',
      vaultEntryId: input.vaultEntryId ? String(input.vaultEntryId) : '',
      syncOrigins: normalizeOrigins(input.syncOrigins),
      autoHeal: input.autoHeal !== false,
      anchorExitIp: input.anchorExitIp || '',
      status: 'stopped',
      lastOpened: null,
      profileDir: path.join(this.profilesDir, `env-${id}`),
      createdAt: new Date().toISOString(),
    };
    fs.mkdirSync(env.profileDir, { recursive: true });
    // WebRTC 防泄漏双保险：启动参数 + Profile 偏好（仅参数时用户实测仍泄漏真实 IP）
    try {
      const prefDir = path.join(env.profileDir, 'Default');
      fs.mkdirSync(prefDir, { recursive: true });
      const prefFile = path.join(prefDir, 'Preferences');
      let prefs = {};
      try { prefs = JSON.parse(fs.readFileSync(prefFile, 'utf8')); } catch {}
      prefs.webrtc = { ...(prefs.webrtc || {}), ip_handling_policy: 'disable_non_proxied_udp' };
      fs.writeFileSync(prefFile, JSON.stringify(prefs));
    } catch { /* 偏好写失败不挡启动，启动参数仍在 */ }
    this.data.envs.push(env);
    this.save();
    return env;
  }
  update(id, patch = {}) {
    const env = this.get(id);
    if (!env) throw new Error(`环境不存在: ${id}`);
    for (const k of ['name', 'platform', 'group', 'startUrl']) {
      if (patch[k] !== undefined) env[k] = patch[k];
    }
    if (patch.proxy !== undefined || patch.proxyId !== undefined) {
      env.proxy = this.resolveProxyInput(patch);
      env.proxyId = patch.proxyId ? +patch.proxyId : null;
      // 代理地区变了且未手动指定指纹时，自动重新对齐
      if (patch.fingerprint === undefined) env.fingerprint = normalizeFingerprint(null, env.proxy);
    }
    if (patch.fingerprint !== undefined) env.fingerprint = normalizeFingerprint(patch.fingerprint, env.proxy);
    if (patch.vaultEntryId !== undefined) env.vaultEntryId = patch.vaultEntryId ? String(patch.vaultEntryId) : '';
    if (patch.syncOrigins !== undefined) env.syncOrigins = normalizeOrigins(patch.syncOrigins);
    if (patch.autoHeal !== undefined) env.autoHeal = !!patch.autoHeal;
    if (patch.anchorExitIp !== undefined) env.anchorExitIp = patch.anchorExitIp || '';
    if (patch.homeHostId !== undefined) env.homeHostId = patch.homeHostId;
    if (patch.homeHostName !== undefined) env.homeHostName = patch.homeHostName;
    this.save();
    return env;
  }
  copy(id) {
    const src = this.get(id);
    if (!src) throw new Error(`环境不存在: ${id}`);
    return this.create({ name: src.name + ' 副本', platform: src.platform,
      group: src.group, proxy: src.proxy, fingerprint: src.fingerprint,
      homeHostId: src.homeHostId, homeHostName: src.homeHostName,
      startUrl: src.startUrl, vaultEntryId: src.vaultEntryId,
      syncOrigins: src.syncOrigins, autoHeal: src.autoHeal,
      anchorExitIp: src.anchorExitIp });
  }
  remove(id, { deleteProfile = false } = {}) {
    const env = this.get(id);
    if (!env) return false;
    this.data.envs = this.data.envs.filter(e => e.id !== env.id);
    this.save();
    if (deleteProfile) fs.rmSync(env.profileDir, { recursive: true, force: true });
    return true;
  }
  setStatus(id, status) {
    if (!STATUSES.includes(status)) throw new Error(`未知状态: ${status}`);
    const env = this.get(id);
    if (!env) throw new Error(`环境不存在: ${id}`);
    env.status = status;
    this.save();
    return env;
  }
  stats() {
    const s = { total: this.data.envs.length, running: 0, logged_in: 0,
      healing: 0, needs_verify: 0, stopped: 0 };
    for (const e of this.data.envs) if (s[e.status] !== undefined) s[e.status]++;
    return s;
  }
  isHome(env) { return !env.homeHostId || env.homeHostId === this.hostId; }
  groups() { return [...new Set(this.data.envs.map(e => e.group))]; }
  // ---- 应用设置（同步目录/runner/语言；同步口令不进 store，由主进程 safeStorage 存）----
  getSettings() {
    return { syncDir: '', runnerCommand: '', runnerArgs: [], language: 'zh', syncTargetType: 'local', updateRepo: 'yixiulab/YixiuBrowserManager',
      ...(this.data.settings || {}) };
  }
  setSettings(patch = {}) {
    const cur = this.getSettings();
    for (const k of ['syncDir', 'runnerCommand', 'language', 'syncTargetType', 'updateRepo']) {
      if (patch[k] !== undefined) cur[k] = String(patch[k] || '');
    }
    if (patch.runnerArgs !== undefined) {
      cur.runnerArgs = Array.isArray(patch.runnerArgs) ? patch.runnerArgs.map(String) : [];
    }
    this.data.settings = cur; this.save(); return cur;
  }
  // ---- 代理池 ----
  proxies() { return (this.data.proxies || []).slice(); }
  // 环境保存时可只传 proxyId 引用代理池（密码不经界面往返）；手动填则传 proxy 对象
  resolveProxyInput(input = {}) {
    if (input.proxyId) {
      const row = this.proxies().find(p => p.id === +input.proxyId);
      if (!row) throw new Error(`代理池里没有编号 ${input.proxyId} 的代理`);
      const { id, lastOk, lastMs, lastCheck, ...proxy } = row;
      return normalizeProxy(proxy);
    }
    return normalizeProxy(input.proxy);
  }
  addProxy(input = {}) {
    const proxy = normalizeProxy(input);
    if (!proxy) throw new Error('代理地址/端口必填');
    if (!this.data.proxies) this.data.proxies = [];
    if (!this.data.proxySeq) this.data.proxySeq = 0;
    const row = { id: ++this.data.proxySeq, ...proxy,
      lastCheck: null, lastOk: null, lastMs: null };
    this.data.proxies.push(row);
    this.save();
    return row;
  }
  importProxies(text) {
    const { rows, errors } = parseProxyLines(text);
    const seen = new Set(this.proxies().map(p =>
      [p.type, p.host, p.port, p.username].join('|')));
    let added = 0, skipped = 0;
    for (const r of rows) {
      const key = [r.type, r.host, r.port, r.username].join('|');
      if (seen.has(key)) { skipped++; continue; }
      seen.add(key); this.addProxy(r); added++;
    }
    return { added, skipped, errors };
  }
  removeProxy(id) {
    if (!this.data.proxies) return false;
    const before = this.data.proxies.length;
    this.data.proxies = this.data.proxies.filter(p => p.id !== Number(id));
    this.save();
    return this.data.proxies.length < before;
  }
  async checkProxy(id) {
    const row = (this.data.proxies || []).find(p => p.id === Number(id));
    if (!row) throw new Error(`代理不存在: ${id}`);
    const r = await probeProxy(row);
    row.lastCheck = new Date().toISOString();
    row.lastOk = r.ok; row.lastMs = r.ms;
    this.save();
    return { ...row, detail: r.detail };
  }
  bindProxy(envId, proxyId) {
    const row = (this.data.proxies || []).find(p => p.id === Number(proxyId));
    if (!row) throw new Error(`代理不存在: ${proxyId}`);
    const { id, lastCheck, lastOk, lastMs, ...proxy } = row;
    return this.update(envId, { proxy });
  }
}

function normalizeOrigins(v) {
  const arr = Array.isArray(v) ? v : String(v || '').split(/[\s,;]+/);
  return [...new Set(arr.map(x => String(x).trim().replace(/\/$/, ''))
    .filter(x => /^https?:\/\//.test(x)))];
}
function normalizeProxy(p) {
  if (!p || !p.host || !p.port) return null;
  const type = (p.type || 'http').toLowerCase();
  if (!['http', 'socks5'].includes(type)) throw new Error(`代理类型只支持 http/socks5: ${type}`);
  return { type, host: String(p.host), port: Number(p.port),
    username: p.username || '', password: p.password || '',
    region: p.region || '' };
}

function proxyServerArg(proxy) {
  if (!proxy) return null;
  return `${proxy.type}://${proxy.host}:${proxy.port}`;
}

// 启动前出口探测：http 代理发绝对 URI 请求，socks5 做握手+CONNECT。
// 只验证代理通道通不通，不发送任何账号数据。
function probeProxy(proxy, { timeoutMs = 8000, targetHost = 'example.com', targetPort = 80 } = {}) {
  return new Promise(resolve => {
    if (!proxy) return resolve({ ok: true, direct: true, ms: 0 });
    const t0 = Date.now();
    const sock = net.connect(proxy.port, proxy.host);
    let done = false;
    const finish = (ok, detail) => {
      if (done) return; done = true;
      sock.destroy();
      resolve({ ok, ms: Date.now() - t0, detail });
    };
    sock.setTimeout(timeoutMs, () => finish(false, 'timeout'));
    sock.on('error', e => finish(false, e.code || e.message));
    sock.on('connect', () => {
      if (proxy.type === 'http') {
        let req = `GET http://${targetHost}/ HTTP/1.1\r\nHost: ${targetHost}\r\nConnection: close\r\n`;
        if (proxy.username) {
          req += 'Proxy-Authorization: Basic ' +
            Buffer.from(`${proxy.username}:${proxy.password}`).toString('base64') + '\r\n';
        }
        sock.write(req + '\r\n');
        let buf = '';
        sock.on('data', d => {
          buf += d.toString('latin1');
          const m = buf.match(/^HTTP\/1\.[01] (\d{3})/);
          if (m) finish(m[1] === '200', `http ${m[1]}`);
        });
      } else { // socks5
        const methods = proxy.username ? [0x00, 0x02] : [0x00];
        sock.write(Buffer.from([0x05, methods.length, ...methods]));
        let stage = 'greeting';
        sock.on('data', d => {
          if (stage === 'greeting') {
            if (d[0] !== 0x05 || d[1] === 0xff) return finish(false, 'socks5 no method');
            if (d[1] === 0x02) {
              stage = 'auth';
              const u = Buffer.from(proxy.username), p = Buffer.from(proxy.password);
              sock.write(Buffer.concat([Buffer.from([0x01, u.length]), u,
                Buffer.from([p.length]), p]));
            } else { stage = 'connect'; sendConnect(); }
          } else if (stage === 'auth') {
            if (d[1] !== 0x00) return finish(false, 'socks5 auth failed');
            stage = 'connect'; sendConnect();
          } else if (stage === 'connect') {
            finish(d[0] === 0x05 && d[1] === 0x00, `socks5 rep=${d[1]}`);
          }
        });
        function sendConnect() {
          const h = Buffer.from(targetHost);
          const port = Buffer.alloc(2); port.writeUInt16BE(targetPort);
          sock.write(Buffer.concat([Buffer.from([0x05, 0x01, 0x00, 0x03, h.length]), h, port]));
        }
      }
    });
  });
}

function findChrome(explicit) {
  const candidates = [explicit, process.env.CHROME_PATH,
    'C:\\MuseTest\\phase0-b\\cft\\chrome-win64\\chrome.exe',
    'C:\\MuseTest\\phase0\\cft\\chrome-win64\\chrome.exe',
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    '/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser',
  ].filter(Boolean);
  for (const c of candidates) { try { if (fs.existsSync(c)) return c; } catch {} }
  return null;
}

// 多屏/缩放平铺（第六阶段）：
// - 入参兼容旧 {width,height}、单屏 {x,y,width,height,scaleFactor}、
//   Electron displays 数组 [{workArea:{x,y,width,height}, scaleFactor, primary}]
// - 坐标为 DIP（Electron workArea 口径，含负坐标副屏）；Win32 SetWindowPos
//   需物理像素，tileOpen 经 toPhysicalRect 按该屏 scaleFactor 换算。
// - 窗口按各屏工作区面积比例分配；屏内网格余数像素逐列/行摊开，
//   全覆盖、无重叠、无缝隙。
function normalizeDisplays(screen) {
  const list = Array.isArray(screen) ? screen : [screen || { width: 1920, height: 1040 }];
  const out = list.map((d, i) => {
    const wa = (d && (d.workArea || d.bounds)) || d || {};
    return {
      x: Math.round(Number(wa.x) || 0), y: Math.round(Number(wa.y) || 0),
      width: Math.max(1, Math.round(Number(wa.width) || 1920)),
      height: Math.max(1, Math.round(Number(wa.height) || 1040)),
      scaleFactor: Number(d && d.scaleFactor) > 0 ? Number(d.scaleFactor) : 1,
      primary: !!(d && d.primary), index: i,
    };
  }).filter(d => d.width > 0 && d.height > 0);
  return out.length ? out : [{ x: 0, y: 0, width: 1920, height: 1040, scaleFactor: 1, primary: true, index: 0 }];
}
function tileRectsOnDisplay(count, d) {
  if (count <= 0) return [];
  // 选列数：空格最少优先，其次格子比例贴近屏幕比例
  let cols = 1, best = Infinity;
  for (let c = 1; c <= count; c++) {
    const r = Math.ceil(count / c);
    const score = (c * r - count) * 10 +
      Math.abs(Math.log((d.width / c) / (d.height / r)));
    if (score < best) { best = score; cols = c; }
  }
  const rows = Math.ceil(count / cols);
  const widths = [], heights = [];
  for (let c = 0; c < cols; c++) widths.push(Math.floor(d.width / cols) + (c < d.width % cols ? 1 : 0));
  for (let r = 0; r < rows; r++) heights.push(Math.floor(d.height / rows) + (r < d.height % rows ? 1 : 0));
  const xs = [d.x]; for (let c = 0; c < cols - 1; c++) xs.push(xs[c] + widths[c]);
  const ys = [d.y]; for (let r = 0; r < rows - 1; r++) ys.push(ys[r] + heights[r]);
  const rects = [];
  for (let i = 0; i < count; i++) {
    const c = i % cols, r = Math.floor(i / cols);
    rects.push({ x: xs[c], y: ys[r], width: widths[c], height: heights[r],
      displayIndex: d.index, scaleFactor: d.scaleFactor });
  }
  return rects;
}
function tileRects(count, screen) {
  count = Math.floor(Number(count) || 0);
  if (count <= 0) return [];
  const displays = normalizeDisplays(screen);
  if (displays.length === 1) return tileRectsOnDisplay(count, displays[0]);
  // 按面积比例分配（最大余数法），每屏至少 0；窗口少于屏数时优先主屏+大屏
  const areas = displays.map(d => d.width * d.height);
  const total = areas.reduce((a, b) => a + b, 0);
  const raw = areas.map(a => count * a / total);
  const alloc = raw.map(Math.floor);
  let rest = count - alloc.reduce((a, b) => a + b, 0);
  const order = displays.map((d, i) => i).sort((a, b) =>
    (raw[b] - alloc[b]) - (raw[a] - alloc[a]) || areas[b] - areas[a]);
  for (const i of order) { if (rest <= 0) break; alloc[i]++; rest--; }
  const rects = [];
  displays.forEach((d, i) => rects.push(...tileRectsOnDisplay(alloc[i], d)));
  return rects;
}
// DIP -> 物理像素（Win32 SetWindowPos 口径）
function toPhysicalRect(rect) {
  const k = Number(rect && rect.scaleFactor) > 0 ? Number(rect.scaleFactor) : 1;
  return { x: Math.round(rect.x * k), y: Math.round(rect.y * k),
    width: Math.max(1, Math.round(rect.width * k)),
    height: Math.max(1, Math.round(rect.height * k)),
    displayIndex: rect.displayIndex, scaleFactor: k };
}

class BrowserManager {
  constructor(store, { chromePath } = {}) {
    this.store = store;
    this.chromePath = findChrome(chromePath);
    this.procs = new Map(); // envId -> child process
    this.bridges = new Map(); // envId -> 本地代理桥（带账密代理鉴权）
    this.cdpPorts = new Map(); // envId -> CDP 调试端口（同步/探针用）
  }
  cdpPortFor(id) { return this.cdpPorts.get(Number(id)) || null; }
  buildArgs(env, rect, opts = {}) {
    const fp = normalizeFingerprint(env.fingerprint, env.proxy);
    const args = [
      `--user-data-dir=${env.profileDir}`,
      '--no-first-run', '--no-default-browser-check',
      '--disable-features=Translate,MediaRouter',
      `--lang=${fp.language}`,
      // WebRTC 只走代理 UDP，防真实 IP 泄漏
      '--force-webrtc-ip-handling-policy=disable_non_proxied_udp',
    ];
    if (fp.userAgent) args.push(`--user-agent=${fp.userAgent}`);
    const ps = opts.proxyUrl || proxyServerArg(env.proxy);
    if (ps) args.push(`--proxy-server=${ps}`);
    if (opts.cdpPort) args.push(`--remote-debugging-port=${opts.cdpPort}`,
      '--remote-debugging-address=127.0.0.1');
    if (rect) args.push(`--window-position=${rect.x},${rect.y}`,
      `--window-size=${rect.width},${rect.height}`);
    else args.push(`--window-size=${fp.width},${fp.height}`);
    args.push(env.startUrl || 'about:blank');
    return args;
  }
  async launch(id, { rect, probe = true, force = false } = {}) {
    const env = this.store.get(id);
    if (!env) throw new Error(`环境不存在: ${id}`);
    if (this.procs.has(env.id)) return { env, already: true };
    // 主宿主机锚定：非主宿主机启动二次警告，force 确认后才启动（防双向吊销）
    if (!force && !this.store.isHome(env)) {
      const err = new Error(
        `环境「${env.name}」的主宿主机是 ${env.homeHostName || env.homeHostId}，` +
        `当前机器是 ${this.store.hostName}。在非主宿主机启动可能触发平台风控/会话吊销，确认继续？`);
      err.code = 'NON_HOME_HOST';
      err.homeHostName = env.homeHostName || env.homeHostId;
      throw err;
    }
    if (!this.chromePath) throw new Error('未找到 Chrome/Chromium，请设置 CHROME_PATH');
    if (probe && env.proxy) {
      const r = await probeProxy(env.proxy);
      if (!r.ok) {
        this.store.setStatus(env.id, 'needs_verify');
        throw new Error(`代理探测失败 (${r.detail})，未启动`);
      }
    }
    // 时区自动对齐：按代理出口 IP 实际地理位置定 时区/语言（手动模式跳过；检测失败不挡启动，用地区映射兜底）
    if (env.proxy && normalizeFingerprint(env.fingerprint, env.proxy).timezoneMode === 'auto') {
      try {
        const { detectExitGeo } = require('./proxy-bridge');
        const geo = await detectExitGeo(env.proxy);
        const langProfile = REGION_PROFILES[geo.countryCode] || {};
        env.fingerprint = { ...normalizeFingerprint(env.fingerprint, env.proxy),
          timezone: geo.timezone,
          language: (env.fingerprint && env.fingerprint.language) || langProfile.language || 'en-US' };
        env.detectedExit = { ...geo, at: new Date().toISOString() };
        this.store.save();
      } catch { /* 兜底用地区映射时区 */ }
    }
    // 双源出口检测 + 锚定 IP 漂移阻断（设了 anchorExitIp 才强制，Fail-Closed）
    if (env.proxy && env.anchorExitIp) {
      const { dualSourceExitCheck } = require('./proxy-bridge');
      const exit = await dualSourceExitCheck(env.proxy);
      if (!exit.ok || exit.ip !== env.anchorExitIp) {
        this.store.setStatus(env.id, 'needs_verify');
        throw new Error(`出口 IP 漂移阻断：锚定 ${env.anchorExitIp}，实测 ${exit.ip || '检测失败'}，未启动`);
      }
    }
    // 带账密代理走本地代理桥鉴权（Chrome 不支持账密代理）；桥失败绝不直连
    let proxyUrl = null;
    if (env.proxy && env.proxy.username) {
      const { createProxyBridge } = require('./proxy-bridge');
      const bridge = await createProxyBridge(env.proxy);
      this.bridges.set(env.id, bridge);
      proxyUrl = bridge.url;
    }
    const cdpPort = await freePort();
    this.cdpPorts.set(env.id, cdpPort);
    fs.mkdirSync(env.profileDir, { recursive: true });
    const fp = normalizeFingerprint(env.fingerprint, env.proxy);
    const child = spawn(this.chromePath, this.buildArgs(env, rect, { proxyUrl, cdpPort }),
      { detached: false, stdio: 'ignore',
        shell: process.platform === 'win32' && /\.(bat|cmd)$/i.test(this.chromePath),
        env: { ...process.env, TZ: fp.timezone } });
    this.procs.set(env.id, child);
    // CDP 强制时区/语言覆盖：每个页面 target 都要单独覆盖且连接不能断，
    // 只覆盖第一个页面时新标签页仍是系统时区（用户实测 Europe/Rome）。
    this.startTzKeeper(env.id, cdpPort, fp);
    env.lastOpened = new Date().toISOString();
    this.store.setStatus(env.id, 'running');
    child.on('exit', async () => {
      // Chrome 初始进程会交接给浏览器主进程后退出，不能据此判停止：
      // 按 Profile 目录扫描真实进程，还在就继续记 running。
      await new Promise(r => setTimeout(r, 800));
      const pids = await scanProfilePids(env.profileDir);
      if (pids.length) {
        this.procs.set(env.id, { pid: pids[0] });
      } else {
        this.procs.delete(env.id);
        this.cdpPorts.delete(env.id);
        const b = this.bridges.get(env.id);
        if (b) { this.bridges.delete(env.id); b.close().catch(() => {}); }
        const cur = this.store.get(env.id);
        if (cur && cur.status === 'running') this.store.setStatus(env.id, 'stopped');
      }
    });
    return { env, pid: child.pid };
  }
  startTzKeeper(envId, cdpPort, fp) {
    this.stopTzKeeper(envId);
    const applied = new Map();
    const tick = async () => {
      try {
        const res = await fetch(`http://127.0.0.1:${cdpPort}/json`);
        const targets = await res.json();
        const { connectWsUrl } = require('./group-control');
        for (const t of targets) {
          if (t.type !== 'page' || !t.webSocketDebuggerUrl || applied.has(t.id)) continue;
          applied.set(t.id, null);
          try {
            const conn = await connectWsUrl(t.webSocketDebuggerUrl, { timeoutMs: 5000 });
            await conn.send('Emulation.setTimezoneOverride', { timezoneId: fp.timezone });
            await conn.send('Emulation.setLocaleOverride', { locale: fp.language });
            applied.set(t.id, conn);
          } catch { applied.delete(t.id); }
        }
        for (const [tid, conn] of applied) {
          if (!targets.some(t => t.id === tid)) {
            if (conn && conn.close) conn.close();
            applied.delete(tid);
          }
        }
      } catch { /* Chrome 未就绪/已退出，下轮再试 */ }
    };
    const timer = setInterval(tick, 2000);
    if (timer.unref) timer.unref();
    this.tzKeepers = this.tzKeepers || new Map();
    this.tzKeepers.set(envId, { timer, applied });
    setTimeout(tick, 1200);
  }
  stopTzKeeper(envId) {
    if (!this.tzKeepers) return;
    const k = this.tzKeepers.get(envId);
    if (!k) return;
    clearInterval(k.timer);
    for (const conn of k.applied.values()) if (conn && conn.close) conn.close();
    this.tzKeepers.delete(envId);
  }
  async stop(id) {
    this.stopTzKeeper(id);
    const env = this.store.get(id);
    if (!env) return false;
    const child = this.procs.get(env.id);
    const pids = new Set();
    if (child && child.pid) pids.add(child.pid);
    for (const pid of await scanProfilePids(env.profileDir)) pids.add(pid);
    for (const pid of pids) await killTree(pid);
    this.procs.delete(env.id);
    this.cdpPorts.delete(env.id);
    const b = this.bridges.get(env.id);
    if (b) { this.bridges.delete(env.id); await b.close().catch(() => {}); }
    if (env.status === 'running') this.store.setStatus(env.id, 'stopped');
    return true;
  }
  async batchLaunch(ids, { tile = false, screen, force = false, staggerMs = 0 } = {}) {
    const rects = tile ? tileRects(ids.length, screen) : ids.map(() => null);
    const results = [];
    for (let i = 0; i < ids.length; i++) {
      if (i && staggerMs) await new Promise(r => setTimeout(r, staggerMs));
      try { results.push({ id: ids[i], ok: true, ...(await this.launch(ids[i], { rect: rects[i], force })) }); }
      catch (e) { results.push({ id: ids[i], ok: false, error: e.message, code: e.code || null }); }
    }
    return results;
  }
  // ---- 窗口模块：已开窗口列表 / 平铺已开窗口 / 聚焦 ----
  openWindows() {
    const out = [];
    for (const [id, child] of this.procs) {
      const env = this.store.get(id);
      if (env) out.push({ id, name: env.name, platform: env.platform,
        pid: child.pid || null, status: env.status, lastOpened: env.lastOpened });
    }
    return out.sort((a, b) => a.id - b.id);
  }
  async tileOpen(screen) {
    const wins = this.openWindows();
    const rects = tileRects(wins.length, screen);
    const results = [];
    for (let i = 0; i < wins.length; i++) {
      const env = this.store.get(wins[i].id);
      const pids = env ? await scanProfilePids(env.profileDir) : [wins[i].pid];
      let ok = false;
      for (const pid of [...new Set([wins[i].pid, ...pids])]) {
        if (await moveWindow(pid, toPhysicalRect(rects[i]))) { ok = true; break; }
      }
      results.push({ id: wins[i].id, rect: rects[i], ok });
    }
    return results;
  }
  async focusWindow(id) {
    const env = this.store.get(id);
    const child = this.procs.get(Number(id));
    if (!env || !child) return false;
    const pids = await scanProfilePids(env.profileDir);
    for (const pid of [...new Set([child.pid, ...pids])]) {
      if (pid && await focusWindowByPid(pid)) return true;
    }
    return false;
  }
  async batchStop(ids) {
    const results = [];
    for (const id of ids) results.push({ id, ok: await this.stop(id) });
    return results;
  }
  isRunning(id) { return this.procs.has(Number(id)); }
}

// Win32 SetWindowPos 移动已开窗口（不连 CDP，零检测风险，老师结论）；
// Linux 退化为 wmctrl（没有则返回 false，界面明示不支持）。
function moveWindow(pid, rect) {
  return new Promise(resolve => {
    if (!pid) return resolve(false);
    if (process.platform === 'win32') {
      const ps = `
Add-Type @"
using System; using System.Runtime.InteropServices;
public class BMWin {
  [DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr h, IntPtr a, int x, int y, int w, int hh, uint f);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h, int n);
}
"@
$p = Get-Process -Id ${pid} -ErrorAction SilentlyContinue
# 只动本环境 pid 的窗口，绝不退化去动别的 Chrome 窗口
if ($p) { [BMWin]::ShowWindow($p.MainWindowHandle, 9) | Out-Null
  [BMWin]::SetWindowPos($p.MainWindowHandle, [IntPtr]::Zero, ${rect.x}, ${rect.y}, ${rect.width}, ${rect.height}, 0x0040) | Out-Null
  Write-Output "OK" }`;
      execFile('powershell.exe', ['-NoProfile', '-Command', ps],
        { timeout: 20000 }, (err, stdout) => resolve(!err && /OK/.test(stdout)));
    } else {
      execFile('wmctrl', ['-l'], { timeout: 5000 }, err => resolve(false && !err));
    }
  });
}
function focusWindowByPid(pid) {
  return new Promise(resolve => {
    if (process.platform === 'win32') {
      const ps = `
Add-Type @"
using System; using System.Runtime.InteropServices;
public class BMFocus {
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h, int n);
}
"@
$p = Get-Process -Id ${pid} -ErrorAction SilentlyContinue
if ($p -and $p.MainWindowHandle -ne 0) {
  [BMFocus]::ShowWindow($p.MainWindowHandle, 9) | Out-Null
  [BMFocus]::SetForegroundWindow($p.MainWindowHandle) | Out-Null
  Write-Output "OK" }`;
      execFile('powershell.exe', ['-NoProfile', '-Command', ps],
        { timeout: 20000 }, (err, stdout) => resolve(!err && /OK/.test(stdout)));
    } else resolve(false);
  });
}

// 按 --user-data-dir=<profileDir> 扫描浏览器进程（Chrome 交接后初始 pid 已退出）
function scanProfilePids(profileDir) {
  return new Promise(resolve => {
    const needle = profileDir.replace(/\\/g, '\\\\');
    if (process.platform === 'win32') {
      const ps = `Get-CimInstance Win32_Process -Filter "Name='chrome.exe'" | ` +
        `Where-Object { $_.CommandLine -like '*${profileDir.replace(/'/g, "''")}*' } | ` +
        `Select-Object -ExpandProperty ProcessId`;
      execFile('powershell.exe', ['-NoProfile', '-Command', ps],
        { timeout: 15000 }, (err, stdout) => {
          if (err) return resolve([]);
          resolve(stdout.split(/\s+/).map(Number).filter(n => n > 0));
        });
    } else {
      execFile('ps', ['-eo', 'pid,args'], { timeout: 10000 }, (err, stdout) => {
        if (err) return resolve([]);
        const pids = [];
        for (const line of stdout.split('\n')) {
          if (line.includes(profileDir) && !line.includes('ps -eo')) {
            const pid = parseInt(line.trim(), 10);
            if (pid && pid !== process.pid) pids.push(pid);
          }
        }
        resolve(pids);
      });
    }
    void needle;
  });
}

function killTree(pid) {
  return new Promise(resolve => {
    if (process.platform === 'win32') {
      execFile('taskkill', ['/PID', String(pid), '/T', '/F'], () => resolve());
    } else {
      try { process.kill(pid, 'SIGTERM'); } catch {}
      setTimeout(() => { try { process.kill(pid, 'SIGKILL'); } catch {} resolve(); }, 1500);
    }
  });
}

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, '127.0.0.1', () => {
      const port = srv.address().port;
      srv.close(() => resolve(port));
    });
    srv.on('error', reject);
  });
}

module.exports = { EnvStore, BrowserManager, probeProxy, findChrome, scanProfilePids,
  normalizeOrigins, freePort,
  tileRects, normalizeDisplays, toPhysicalRect, normalizeProxy, proxyServerArg, STATUSES,
  REGION_PROFILES, fingerprintForRegion, normalizeFingerprint, parseProxyLines };
