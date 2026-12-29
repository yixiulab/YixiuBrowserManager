'use strict';
// 本地代理桥：Chrome --proxy-server 不支持带账密的 SOCKS5/HTTP 上游代理，
// 因此在 127.0.0.1 随机端口起一个无鉴权 HTTP 代理，转发到上游并带账密。
// Fail-Closed：上游连接/握手/鉴权任何一步失败都回 502，绝不直连目标。
const net = require('net');
const tls = require('tls');

const DEFAULT_EXIT_ENDPOINTS = ['https://api.ipify.org', 'https://icanhazip.com'];
const MAX_HEAD_BYTES = 64 * 1024;
const MAX_BODY_BYTES = 64 * 1024;

// ---------- 代理配置规范化 ----------
// 接受 core.js 的 {type,host,port,username,password}，也接受
// 'socks5://user:pass@host:port' / 'http://...' 字符串，方便主线整合。
function normalizeProxy(proxy) {
  if (!proxy) throw new Error('代理配置缺失');
  let p = proxy;
  if (typeof proxy === 'string') {
    let u;
    try { u = new URL(proxy); } catch { throw new Error('代理地址格式无效'); }
    p = {
      type: u.protocol.replace(/:$/, ''),
      host: u.hostname,
      port: u.port ? Number(u.port) : null,
      username: u.username ? decodeURIComponent(u.username) : '',
      password: u.password ? decodeURIComponent(u.password) : '',
    };
  }
  let type = String(p.type || 'http').toLowerCase();
  if (type === 'socks') type = 'socks5';
  if (!['http', 'https', 'socks5'].includes(type)) {
    throw new Error(`代理类型只支持 http/https/socks5: ${type}`);
  }
  const host = String(p.host || '').replace(/^\[(.*)\]$/, '$1').trim();
  const port = Number(p.port);
  if (!host) throw new Error('代理主机缺失');
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error('代理端口无效');
  }
  return {
    type, host, port,
    username: p.username == null ? '' : String(p.username),
    password: p.password == null ? '' : String(p.password),
  };
}

function hasAuth(proxy) { return Boolean(proxy.username || proxy.password); }

function basicAuth(proxy) {
  return 'Basic ' + Buffer.from(`${proxy.username}:${proxy.password}`, 'utf8').toString('base64');
}

function validTimeout(v, fallback) {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

// ---------- 地址工具 ----------
function parseAuthority(authority, defaultPort) {
  const s = String(authority || '').trim();
  let host, portStr = null;
  if (s.startsWith('[')) {
    const end = s.indexOf(']');
    if (end < 0) throw new Error('目标地址格式无效');
    host = s.slice(1, end);
    const rest = s.slice(end + 1);
    if (rest.startsWith(':')) portStr = rest.slice(1);
    else if (rest) throw new Error('目标地址格式无效');
  } else {
    const i = s.lastIndexOf(':');
    // 单个冒号才拆端口；裸 IPv6 无端口时不拆
    if (i > 0 && s.indexOf(':') === i) { host = s.slice(0, i); portStr = s.slice(i + 1); }
    else host = s;
  }
  const port = portStr == null || portStr === '' ? defaultPort : Number(portStr);
  if (!host) throw new Error('目标主机缺失');
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('目标端口无效');
  return { host, port };
}

function formatAuthority(host, port) {
  return net.isIPv6(host) ? `[${host}]:${port}` : `${host}:${port}`;
}

// IPv6 文本形式不一（压缩/展开）会让双源误判不一致，统一规范化再比较。
function canonicalIp(ip) {
  const s = String(ip || '').trim();
  if (net.isIPv4(s)) return s.split('.').map(x => String(Number(x))).join('.');
  if (!net.isIPv6(s)) return null;
  let addr = s.toLowerCase();
  // 内嵌 IPv4 尾巴转成两组十六进制
  const v4 = addr.match(/(\d+\.\d+\.\d+\.\d+)$/);
  if (v4) {
    const o = v4[1].split('.').map(Number);
    const hi = ((o[0] << 8) | o[1]).toString(16);
    const lo = ((o[2] << 8) | o[3]).toString(16);
    addr = addr.slice(0, v4.index) + hi + ':' + lo;
  }
  const [left, right] = addr.split('::');
  const l = left ? left.split(':').filter(Boolean) : [];
  const r = right ? right.split(':').filter(Boolean) : [];
  const groups = addr.includes('::')
    ? [...l, ...Array(Math.max(0, 8 - l.length - r.length)).fill('0'), ...r]
    : l;
  if (groups.length !== 8) return s;
  const nums = groups.map(g => parseInt(g, 16));
  // 找最长连续零段（>=2）压缩
  let bestStart = -1, bestLen = 0, curStart = -1, curLen = 0;
  nums.forEach((n, i) => {
    if (n === 0) { if (curStart < 0) curStart = i; curLen++; }
    else { curStart = -1; curLen = 0; }
    if (curLen > bestLen) { bestLen = curLen; bestStart = curStart; }
  });
  const hex = nums.map(n => n.toString(16));
  if (bestLen < 2) return hex.join(':');
  return hex.slice(0, bestStart).join(':') + '::' + hex.slice(bestStart + bestLen).join(':');
}

// ---------- 带缓冲的 socket 读取（握手用，剩余字节不丢失） ----------
function createReader(sock) {
  let buf = Buffer.alloc(0);
  let failure = null;
  const waiters = new Set();

  function pump() {
    for (const w of [...waiters]) {
      if (failure) { waiters.delete(w); clearTimeout(w.timer); w.reject(failure); continue; }
      const got = w.tryTake();
      if (got) { waiters.delete(w); clearTimeout(w.timer); w.resolve(got); }
    }
  }
  function onData(d) { buf = buf.length ? Buffer.concat([buf, d]) : d; pump(); }
  function onError(e) { if (!failure) failure = e; pump(); }
  function onClose() { if (!failure) failure = new Error('连接已关闭'); pump(); }
  sock.on('data', onData);
  sock.on('error', onError);
  sock.on('close', onClose);

  function wait(tryTake, deadline, what) {
    return new Promise((resolve, reject) => {
      const remain = deadline - Date.now();
      if (remain <= 0) return reject(new Error(`${what}超时`));
      const w = { tryTake, resolve, reject, timer: null };
      w.timer = setTimeout(() => {
        waiters.delete(w);
        sock.destroy();
        reject(new Error(`${what}超时`));
      }, remain);
      waiters.add(w);
      pump();
    });
  }

  return {
    readExact(n, deadline, what = '读取') {
      return wait(() => {
        if (buf.length < n) return null;
        const out = buf.subarray(0, n);
        buf = buf.subarray(n);
        return out;
      }, deadline, what);
    },
    // 读到任一分隔符为止，返回含分隔符的头部；超限抛错
    readUntil(delims, maxBytes, deadline, what = '读取') {
      return wait(() => {
        let bestIdx = -1, bestDelim = null;
        for (const d of delims) {
          const i = buf.indexOf(d);
          if (i >= 0 && (bestIdx < 0 || i < bestIdx)) { bestIdx = i; bestDelim = d; }
        }
        if (bestIdx >= 0) {
          const end = bestIdx + bestDelim.length;
          const out = buf.subarray(0, end);
          buf = buf.subarray(end);
          return out;
        }
        if (buf.length > maxBytes) throw new Error(`${what}头部过大`);
        return null;
      }, deadline, what).catch(e => { sock.destroy(); throw e; });
    },
    // 摘掉监听并把多读的字节塞回流，后续 pipe 不丢数据
    detach() {
      sock.removeListener('data', onData);
      sock.removeListener('error', onError);
      sock.removeListener('close', onClose);
      sock.pause();
      if (buf.length) sock.unshift(buf);
      buf = Buffer.alloc(0);
    },
  };
}

// ---------- 连接上游 ----------
function connectTcp(host, port, deadline, what) {
  return new Promise((resolve, reject) => {
    const remain = deadline - Date.now();
    if (remain <= 0) return reject(new Error(`${what}超时`));
    const sock = net.connect(port, host);
    sock.setNoDelay(true);
    const timer = setTimeout(() => {
      sock.destroy();
      reject(new Error(`${what}超时`));
    }, remain);
    sock.once('connect', () => { clearTimeout(timer); resolve(sock); });
    sock.once('error', e => { clearTimeout(timer); reject(e); });
  });
}

// 只连到上游代理本身（http/https 上游转发普通 HTTP 时用）
async function connectToProxy(proxy, deadline) {
  if (proxy.type === 'https') {
    const remain = deadline - Date.now();
    if (remain <= 0) throw new Error('连接上游代理超时');
    return new Promise((resolve, reject) => {
      const sock = tls.connect({
        host: proxy.host, port: proxy.port,
        servername: net.isIP(proxy.host) ? undefined : proxy.host,
      });
      sock.setNoDelay(true);
      const timer = setTimeout(() => { sock.destroy(); reject(new Error('连接上游代理超时')); }, remain);
      sock.once('secureConnect', () => { clearTimeout(timer); resolve(sock); });
      sock.once('error', e => { clearTimeout(timer); reject(e); });
    });
  }
  return connectTcp(proxy.host, proxy.port, deadline, '连接上游代理');
}

async function socks5Tunnel(sock, proxy, host, port, deadline) {
  const reader = createReader(sock);
  const auth = hasAuth(proxy);
  // 有账密时只提供账密方式，绝不接受上游降级为无鉴权
  sock.write(Buffer.from([0x05, 0x01, auth ? 0x02 : 0x00]));
  const greet = await reader.readExact(2, deadline, 'SOCKS5 握手');
  if (greet[0] !== 0x05 || greet[1] === 0xff) throw new Error('SOCKS5 无可用鉴权方式');
  if (auth) {
    if (greet[1] !== 0x02) throw new Error('SOCKS5 上游拒绝账密鉴权');
    const u = Buffer.from(proxy.username, 'utf8');
    const p = Buffer.from(proxy.password, 'utf8');
    if (u.length < 1 || u.length > 255 || p.length > 255) throw new Error('SOCKS5 账密长度无效');
    sock.write(Buffer.concat([Buffer.from([0x01, u.length]), u, Buffer.from([p.length]), p]));
    const res = await reader.readExact(2, deadline, 'SOCKS5 鉴权');
    if (res[1] !== 0x00) throw new Error('SOCKS5 鉴权失败');
  } else if (greet[1] !== 0x00) {
    throw new Error('SOCKS5 上游要求鉴权但未提供账密');
  }
  // CONNECT：域名原样交给上游解析（远端 DNS，不在本地泄漏）
  const portBuf = Buffer.alloc(2);
  portBuf.writeUInt16BE(port);
  let addrPart;
  if (net.isIPv4(host)) {
    addrPart = Buffer.from([0x01, ...host.split('.').map(Number)]);
  } else if (net.isIPv6(host)) {
    const canon = canonicalIp(host);
    const [left, right] = canon.split('::');
    const l = left ? left.split(':').filter(Boolean) : [];
    const r = right ? right.split(':').filter(Boolean) : [];
    const groups = canon.includes('::')
      ? [...l, ...Array(8 - l.length - r.length).fill('0'), ...r] : l;
    const bytes = [];
    for (const g of groups) { const n = parseInt(g, 16); bytes.push(n >> 8, n & 0xff); }
    addrPart = Buffer.from([0x04, ...bytes]);
  } else {
    const h = Buffer.from(host, 'utf8');
    if (h.length < 1 || h.length > 255) throw new Error('目标主机名无效');
    addrPart = Buffer.concat([Buffer.from([0x03, h.length]), h]);
  }
  sock.write(Buffer.concat([Buffer.from([0x05, 0x01, 0x00]), addrPart, portBuf]));
  const head = await reader.readExact(4, deadline, 'SOCKS5 CONNECT');
  if (head[0] !== 0x05) throw new Error('SOCKS5 响应无效');
  if (head[1] !== 0x00) throw new Error(`SOCKS5 CONNECT 失败 rep=${head[1]}`);
  const atyp = head[3];
  if (atyp === 0x01) await reader.readExact(4 + 2, deadline, 'SOCKS5 CONNECT');
  else if (atyp === 0x04) await reader.readExact(16 + 2, deadline, 'SOCKS5 CONNECT');
  else if (atyp === 0x03) {
    const len = await reader.readExact(1, deadline, 'SOCKS5 CONNECT');
    await reader.readExact(len[0] + 2, deadline, 'SOCKS5 CONNECT');
  } else throw new Error('SOCKS5 响应地址类型无效');
  reader.detach();
  return sock;
}

async function httpConnectTunnel(sock, proxy, host, port, deadline) {
  const reader = createReader(sock);
  const authority = formatAuthority(host, port);
  let req = `CONNECT ${authority} HTTP/1.1\r\nHost: ${authority}\r\nProxy-Connection: keep-alive\r\n`;
  if (hasAuth(proxy)) req += `Proxy-Authorization: ${basicAuth(proxy)}\r\n`;
  sock.write(req + '\r\n');
  const headBuf = await reader.readUntil(['\r\n\r\n', '\n\n'], MAX_HEAD_BYTES, deadline, '上游 HTTP 代理 CONNECT');
  const statusLine = headBuf.toString('latin1').split(/\r?\n/, 1)[0];
  const m = statusLine.match(/^HTTP\/1\.[01] (\d{3})/);
  if (!m) throw new Error('上游 HTTP 代理响应无效');
  const status = Number(m[1]);
  if (status < 200 || status >= 300) {
    throw new Error(status === 407 ? '上游 HTTP 代理鉴权失败' : `上游 HTTP 代理 CONNECT 返回 ${status}`);
  }
  reader.detach();
  return sock;
}

// 经上游代理建到目标的隧道 socket。失败抛错，调用方回 502；永不直连目标。
async function connectViaProxy(proxy, host, port, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  const sock = await connectToProxy(proxy, deadline);
  try {
    if (proxy.type === 'socks5') return await socks5Tunnel(sock, proxy, host, port, deadline);
    return await httpConnectTunnel(sock, proxy, host, port, deadline);
  } catch (e) {
    sock.destroy();
    throw e;
  }
}

// ---------- 本地桥 ----------
function parseRequestHead(headBuf) {
  const text = headBuf.toString('latin1');
  const lines = text.split(/\r?\n/).filter((l, i) => i === 0 || l.length > 0);
  const m = (lines[0] || '').match(/^([A-Za-z][A-Za-z0-9_-]*) ([^ ]+) HTTP\/(1\.[01])$/);
  if (!m) throw new Error('请求行无效');
  const headers = [];
  for (const line of lines.slice(1)) {
    const i = line.indexOf(':');
    if (i <= 0) continue;
    headers.push({ name: line.slice(0, i).trim(), value: line.slice(i + 1).trim(), raw: line });
  }
  return { method: m[1].toUpperCase(), target: m[2], version: m[3], headers };
}

function buildHead(requestLine, headers, extra) {
  const kept = headers.filter(h => !/^(proxy-authorization|proxy-connection|connection)$/i.test(h.name));
  const lines = [requestLine, ...kept.map(h => h.raw), ...extra];
  return lines.join('\r\n') + '\r\n\r\n';
}

function sendError(client, status, text) {
  if (client.destroyed || !client.writable) { client.destroy(); return; }
  const body = Buffer.from(text, 'utf8');
  client.end(
    `HTTP/1.1 ${status} ${status === 502 ? 'Bad Gateway' : 'Bad Request'}\r\n` +
    'Content-Type: text/plain; charset=utf-8\r\n' +
    `Content-Length: ${body.length}\r\nConnection: close\r\n\r\n` + text);
}

function pipeBoth(a, b) {
  a.pipe(b);
  b.pipe(a);
  const kill = () => { a.destroy(); b.destroy(); };
  a.on('error', kill);
  b.on('error', kill);
  a.on('close', () => b.destroy());
  b.on('close', () => a.destroy());
}

/**
 * 起本地代理桥。
 * @param {object|string} proxy 上游 {type:'http'|'https'|'socks5',host,port,username,password}
 * @param {{timeoutMs?:number}} [opts] 上游连接/握手超时，默认 10000
 * @returns {Promise<{host:string,port:number,url:string,close:()=>Promise<void>}>}
 *   url 形如 http://127.0.0.1:port，可直接给 Chrome --proxy-server。
 *   proxy 为空/无效直接抛错（Fail-Closed，不起一个会直连的桥）。
 */
async function createProxyBridge(proxy, opts = {}) {
  const upstream = normalizeProxy(proxy);
  const timeoutMs = validTimeout(opts.timeoutMs, 10000);
  const sockets = new Set();
  const track = s => { sockets.add(s); s.on('close', () => sockets.delete(s)); return s; };

  async function handleClient(client) {
    track(client);
    client.setNoDelay(true);
    client.on('error', () => client.destroy());
    let head;
    const reader = createReader(client);
    try {
      const headBuf = await reader.readUntil(
        ['\r\n\r\n', '\n\n'], MAX_HEAD_BYTES, Date.now() + timeoutMs, '读取请求');
      head = parseRequestHead(headBuf);
    } catch {
      reader.detach();
      sendError(client, 400, '请求无效');
      return;
    }
    // 多读的字节（请求体/隧道内首包）塞回流，pipe 时原样转发
    reader.detach();

    try {
      if (head.method === 'CONNECT') {
        const { host, port } = parseAuthority(head.target, 443);
        const tunnel = track(await connectViaProxy(upstream, host, port, timeoutMs));
        client.write('HTTP/1.1 200 Connection Established\r\nProxy-Agent: BrowserManager\r\n\r\n');
        pipeBoth(client, tunnel);
        return;
      }

      // 普通 HTTP：绝对 URI（Chrome 给代理的形态），也容忍 origin-form + Host
      let host, port, path, absoluteUri;
      if (/^https:\/\//i.test(head.target)) {
        sendError(client, 400, 'HTTPS 请使用 CONNECT');
        return;
      } else if (/^http:\/\//i.test(head.target)) {
        const u = new URL(head.target);
        host = u.hostname;
        port = u.port ? Number(u.port) : 80;
        path = (u.pathname || '/') + u.search;
        absoluteUri = head.target;
      } else if (head.target.startsWith('/')) {
        const hostHeader = head.headers.find(h => /^host$/i.test(h.name));
        if (!hostHeader) { sendError(client, 400, '缺少 Host'); return; }
        ({ host, port } = parseAuthority(hostHeader.value, 80));
        path = head.target;
        absoluteUri = `http://${formatAuthority(host, port)}${path}`;
      } else {
        sendError(client, 400, '请求目标无效');
        return;
      }
      if (!host) { sendError(client, 400, '目标主机缺失'); return; }

      const hasHost = head.headers.some(h => /^host$/i.test(h.name));
      const hostLine = hasHost ? [] : [`Host: ${formatAuthority(host, port)}`];

      if (upstream.type === 'socks5') {
        const tunnel = track(await connectViaProxy(upstream, host, port, timeoutMs));
        tunnel.write(buildHead(`${head.method} ${path} HTTP/1.1`, head.headers,
          [...hostLine, 'Connection: close']));
        pipeBoth(client, tunnel);
      } else {
        // HTTP 上游：把绝对 URI 请求转发给上游并注入账密（剥掉客户端自带的代理头）
        const deadline = Date.now() + timeoutMs;
        const up = track(await connectToProxy(upstream, deadline));
        const extra = [...hostLine, 'Connection: close', 'Proxy-Connection: close'];
        if (hasAuth(upstream)) extra.push(`Proxy-Authorization: ${basicAuth(upstream)}`);
        up.write(buildHead(`${head.method} ${absoluteUri} HTTP/1.1`, head.headers, extra));
        pipeBoth(client, up);
      }
    } catch {
      // Fail-Closed：上游任何失败只回 502，绝不改走直连
      sendError(client, 502, '上游代理连接失败');
    }
  }

  const server = net.createServer(client => { handleClient(client).catch(() => client.destroy()); });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const port = server.address().port;
  let closed = false;
  return {
    host: '127.0.0.1',
    port,
    url: `http://127.0.0.1:${port}`,
    close() {
      if (closed) return Promise.resolve();
      closed = true;
      for (const s of [...sockets]) s.destroy();
      return new Promise(resolve => server.close(() => resolve()));
    },
  };
}

// ---------- 双源出口 IP 检测 ----------
function decodeChunked(buf) {
  const parts = [];
  let off = 0;
  while (off < buf.length) {
    const lineEnd = buf.indexOf('\r\n', off);
    if (lineEnd < 0) break;
    const size = parseInt(buf.toString('latin1', off, lineEnd).split(';')[0].trim(), 16);
    if (!Number.isFinite(size) || size === 0) break;
    const start = lineEnd + 2;
    parts.push(buf.subarray(start, Math.min(start + size, buf.length)));
    off = start + size + 2;
  }
  return Buffer.concat(parts);
}

// 判断响应是否已收完整（content-length / chunked 终止块），避免等连接关闭
function responseComplete(buf) {
  const headEnd = buf.indexOf('\r\n\r\n');
  if (headEnd < 0) return false;
  const head = buf.toString('latin1', 0, headEnd);
  const bodyLen = buf.length - (headEnd + 4);
  if (/transfer-encoding:[^\r\n]*chunked/i.test(head)) {
    return /(^|\r\n)0\r\n(\r\n|[^\r\n]+:)/.test(buf.toString('latin1', headEnd + 4)) ||
      buf.toString('latin1', headEnd + 4).startsWith('0\r\n\r\n');
  }
  const m = head.match(/content-length:\s*(\d+)/i);
  if (m) return bodyLen >= Number(m[1]);
  return false; // 无长度信息只能等关闭
}

function readResponse(sock, deadline) {
  return new Promise((resolve, reject) => {
    let buf = Buffer.alloc(0);
    let done = false;
    const finish = (err, val) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (err) reject(err); else resolve(val);
    };
    const timer = setTimeout(() => { sock.destroy(); finish(new Error('读取响应超时')); },
      Math.max(1, deadline - Date.now()));
    sock.on('data', d => {
      buf = buf.length ? Buffer.concat([buf, d]) : d;
      if (buf.length > MAX_BODY_BYTES + MAX_HEAD_BYTES) {
        sock.destroy();
        finish(new Error('响应过大'));
      } else if (responseComplete(buf)) {
        finish(null, buf);
      }
    });
    sock.on('error', e => finish(e));
    sock.on('close', () => finish(null, buf));
    // 隧道 socket 在握手 detach 时被 pause 过，必须显式 resume 才会流动
    sock.resume();
  });
}

async function fetchViaProxyText(upstream, endpointUrl, timeoutMs, opts = {}) {
  const u = new URL(endpointUrl);
  if (!['http:', 'https:'].includes(u.protocol)) throw new Error('出口检测端点只支持 http/https');
  const isHttps = u.protocol === 'https:';
  const host = u.hostname;
  const port = u.port ? Number(u.port) : (isHttps ? 443 : 80);
  const deadline = Date.now() + timeoutMs;

  let sock;
  if (upstream) {
    // 经上游 CONNECT 隧道（socks5/http 统一），https 再在隧道内套 TLS
    sock = await connectViaProxy(upstream, host, port, timeoutMs);
  } else if (!isHttps) {
    sock = await connectTcp(host, port, deadline, '连接出口检测端点');
  }
  try {
    if (isHttps) {
      const tlsOpts = {
        servername: net.isIP(host) ? undefined : host,
        ...(opts.tlsOptions || {}),
      };
      if (sock) tlsOpts.socket = sock;
      else { tlsOpts.host = host; tlsOpts.port = port; }
      sock = await new Promise((resolve, reject) => {
        const s = tls.connect(tlsOpts);
        const timer = setTimeout(() => { s.destroy(); reject(new Error('TLS 握手超时')); },
          Math.max(1, deadline - Date.now()));
        s.once('secureConnect', () => { clearTimeout(timer); resolve(s); });
        s.once('error', e => { clearTimeout(timer); reject(e); });
      });
    }
    const path = (u.pathname || '/') + u.search;
    sock.write(
      `GET ${path} HTTP/1.1\r\nHost: ${formatAuthority(host, port)}\r\n` +
      'User-Agent: BrowserManager/0.3\r\nAccept: text/plain\r\nConnection: close\r\n\r\n');
    const raw = await readResponse(sock, deadline);
    const headEnd = raw.indexOf('\r\n\r\n');
    if (headEnd < 0) throw new Error('响应无效');
    const head = raw.toString('latin1', 0, headEnd);
    const m = head.match(/^HTTP\/1\.[01] (\d{3})/);
    if (!m || m[1] !== '200') throw new Error(`出口检测端点返回 ${m ? m[1] : '?'}`);
    let body = raw.subarray(headEnd + 4);
    if (/transfer-encoding:[^\r\n]*chunked/i.test(head)) body = decodeChunked(body);
    else {
      const cl = head.match(/content-length:\s*(\d+)/i);
      if (cl) body = body.subarray(0, Number(cl[1]));
    }
    return body.toString('utf8');
  } finally {
    if (sock) sock.destroy();
  }
}
async function fetchExitIp(upstream, endpointUrl, timeoutMs, opts) {
  const text = await fetchViaProxyText(upstream, endpointUrl, timeoutMs, opts);
  const token = text.trim().split(/\s+/)[0] || '';
  const ip = canonicalIp(token);
  if (!ip) throw new Error('出口检测响应不是 IP');
  return ip;
}

/**
 * 双源出口 IP 检测：经上游代理（proxy=null 时直连）访问两个独立 IP 回显源，
 * 两源都成功且 IP 一致才 ok。网络/鉴权失败不抛错，结构化返回。
 * @param {object|string|null} proxy 上游代理，null 表示直连检测
 * @param {{endpoints?:Array<string|{url:string,source?:string}>,timeoutMs?:number,tlsOptions?:object}} [opts]
 *   endpoints 默认 [https://api.ipify.org, https://icanhazip.com]，可注入本地端点（http 明文亦可）
 * @returns {Promise<{ok:boolean,ip:string|null,consensus:boolean,
 *   sources:Array<{source:string,ip:string|null,ok:boolean,error?:string}>}>}
 */
async function dualSourceExitCheck(proxy, opts = {}) {
  const timeoutMs = validTimeout(opts.timeoutMs, 10000);
  const rawEndpoints = (opts.endpoints && opts.endpoints.length)
    ? opts.endpoints : DEFAULT_EXIT_ENDPOINTS;
  const endpoints = rawEndpoints.map(e =>
    typeof e === 'string' ? { source: e, url: e } : { source: e.source || e.url, url: e.url });

  let upstream = null;
  let configError = null;
  if (proxy) {
    try { upstream = normalizeProxy(proxy); } catch (e) { configError = e; }
  }

  const sources = await Promise.all(endpoints.map(async ep => {
    if (configError) return { source: ep.source, ip: null, ok: false, error: configError.message };
    try {
      const ip = await fetchExitIp(upstream, ep.url, timeoutMs, opts);
      return { source: ep.source, ip, ok: true };
    } catch (e) {
      return { source: ep.source, ip: null, ok: false, error: e.message || String(e) };
    }
  }));

  const consensus = sources.length >= 2 && sources.every(s => s.ok) &&
    sources.every(s => s.ip === sources[0].ip);
  return { ok: consensus, ip: consensus ? sources[0].ip : null, sources, consensus };
}

// 经代理查出口 IP 地理信息（时区自动对齐用）：ip-api 返回 timezone/countryCode/query
async function detectExitGeo(proxy, opts = {}) {
  const timeoutMs = validTimeout(opts.timeoutMs, 8000);
  const endpoint = opts.endpoint ||
    'http://ip-api.com/json/?fields=status,query,country,countryCode,regionName,city,timezone';
  const upstream = proxy ? normalizeProxy(proxy) : null;
  const text = await fetchViaProxyText(upstream, endpoint, timeoutMs, opts);
  let data;
  try { data = JSON.parse(text); } catch { throw new Error('出口地理检测响应不是 JSON'); }
  if (!data || data.status !== 'success' || !data.timezone) {
    throw new Error(`出口地理检测失败：${(data && data.message) || '无时区'}`);
  }
  return { ip: data.query || null, country: data.country || '',
    countryCode: data.countryCode || '', regionName: data.regionName || '',
    city: data.city || '', timezone: data.timezone };
}
module.exports = { createProxyBridge, dualSourceExitCheck, detectExitGeo, DEFAULT_EXIT_ENDPOINTS };
