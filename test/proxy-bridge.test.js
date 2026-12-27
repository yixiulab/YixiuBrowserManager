'use strict';
const test = require('node:test');
const assert = require('node:assert');
const net = require('net');
const http = require('http');
const { createProxyBridge, dualSourceExitCheck } = require('../src/proxy-bridge');

// ---------- 测试基础设施：本地假目标 / 假上游 ----------
function listen(server) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve(server.address().port));
  });
}

function trackSockets(server) {
  const sockets = new Set();
  server.on('connection', s => { sockets.add(s); s.on('close', () => sockets.delete(s)); s.on('error', () => {}); });
  return sockets;
}

async function closeServer(server, sockets) {
  for (const s of [...sockets]) s.destroy();
  await new Promise(r => server.close(() => r()));
}

// 假目标 HTTP 服务器：计数 + 回显路径
function fakeTarget(body = 'TARGET-OK') {
  const state = { hits: 0, urls: [] };
  const server = http.createServer((req, res) => {
    state.hits++;
    state.urls.push(req.url);
    const text = typeof body === 'function' ? body(req) : body;
    res.writeHead(200, { 'Content-Type': 'text/plain', 'Content-Length': Buffer.byteLength(text), Connection: 'close' });
    res.end(text);
  });
  const sockets = trackSockets(server);
  return { server, sockets, state, listen: () => listen(server), close: () => closeServer(server, sockets) };
}

// 简易 buffered reader，给假上游解析协议用
function makeReader(sock) {
  let buf = Buffer.alloc(0);
  const waiters = [];
  sock.on('data', d => {
    buf = buf.length ? Buffer.concat([buf, d]) : d;
    for (let i = waiters.length - 1; i >= 0; i--) {
      const w = waiters[i];
      const got = w.tryTake();
      if (got) { waiters.splice(i, 1); w.resolve(got); }
    }
  });
  return {
    readExact(n) {
      return new Promise(resolve => {
        const w = {
          resolve,
          tryTake: () => {
            if (buf.length < n) return null;
            const out = buf.subarray(0, n);
            buf = buf.subarray(n);
            return out;
          },
        };
        const got = w.tryTake();
        if (got) resolve(got); else waiters.push(w);
      });
    },
    rest: () => buf,
    detach() { sock.removeAllListeners('data'); },
  };
}

// 假 SOCKS5 上游（带账密）。mapHost(host,port)->{host,port} 模拟远端解析。
function fakeSocks5({ username = 'user1', password = 'pass1', mapHost = null, banner = null } = {}) {
  const state = { authUsers: [], connectRequests: [] };
  const server = net.createServer(sock => {
    (async () => {
      const reader = makeReader(sock);
      const greetHead = await reader.readExact(2);
      const methods = await reader.readExact(greetHead[1]);
      if (methods.includes(0x02)) {
        sock.write(Buffer.from([0x05, 0x02]));
        const authHead = await reader.readExact(2);
        const user = (await reader.readExact(authHead[1])).toString();
        const plen = (await reader.readExact(1))[0];
        const pass = (await reader.readExact(plen)).toString();
        state.authUsers.push(user);
        if (user !== username || pass !== password) {
          sock.end(Buffer.from([0x01, 0x01]));
          return;
        }
        sock.write(Buffer.from([0x01, 0x00]));
      } else {
        sock.write(Buffer.from([0x05, 0x00]));
      }
      const head = await reader.readExact(4);
      let host;
      if (head[3] === 0x01) host = [...(await reader.readExact(4))].join('.');
      else if (head[3] === 0x03) {
        const len = (await reader.readExact(1))[0];
        host = (await reader.readExact(len)).toString();
      } else if (head[3] === 0x04) host = '::1';
      const port = (await reader.readExact(2)).readUInt16BE(0);
      state.connectRequests.push({ host, port });
      const dest = mapHost ? mapHost(host, port) : { host, port };
      const leftover = reader.rest();
      reader.detach();
      const up = net.connect(dest.port, dest.host, () => {
        const reply = Buffer.from([0x05, 0x00, 0x00, 0x01, 127, 0, 0, 1, 0, 0]);
        // banner 与握手回复同包发出，验证桥不丢多读字节
        sock.write(banner ? Buffer.concat([reply, Buffer.from(banner)]) : reply);
        if (leftover.length) up.write(leftover);
        sock.pipe(up);
        up.pipe(sock);
      });
      up.on('error', () => sock.destroy());
      sock.on('error', () => up.destroy());
    })().catch(() => sock.destroy());
  });
  const sockets = trackSockets(server);
  return { server, sockets, state, listen: () => listen(server), close: () => closeServer(server, sockets) };
}

// 假 HTTP 上游代理（带账密）：支持 CONNECT 与绝对 URI
function fakeHttpProxy({ username = 'user1', password = 'pass1', mapHost = null } = {}) {
  const state = { authHeaders: [], connectAuthorities: [], absoluteUrls: [] };
  const expected = 'Basic ' + Buffer.from(`${username}:${password}`).toString('base64');
  const server = net.createServer(sock => {
    let buf = Buffer.alloc(0);
    const onData = d => {
      buf = buf.length ? Buffer.concat([buf, d]) : d;
      const idx = buf.indexOf('\r\n\r\n');
      if (idx < 0) return;
      sock.removeListener('data', onData);
      const head = buf.toString('latin1', 0, idx);
      const leftover = buf.subarray(idx + 4);
      const lines = head.split('\r\n');
      const [method, target] = lines[0].split(' ');
      const authLine = lines.find(l => /^proxy-authorization:/i.test(l));
      state.authHeaders.push(authLine ? authLine.split(':').slice(1).join(':').trim() : null);
      if (!authLine || authLine.split(':').slice(1).join(':').trim() !== expected) {
        sock.end('HTTP/1.1 407 Proxy Authentication Required\r\nContent-Length: 0\r\nConnection: close\r\n\r\n');
        return;
      }
      let host, port;
      if (method === 'CONNECT') {
        state.connectAuthorities.push(target);
        const i = target.lastIndexOf(':');
        host = target.slice(0, i); port = Number(target.slice(i + 1));
      } else {
        state.absoluteUrls.push(target);
        const u = new URL(target);
        host = u.hostname; port = u.port ? Number(u.port) : 80;
      }
      const dest = mapHost ? mapHost(host, port) : { host, port };
      const up = net.connect(dest.port, dest.host, () => {
        if (method === 'CONNECT') {
          sock.write('HTTP/1.1 200 Connection Established\r\n\r\n');
          if (leftover.length) up.write(leftover);
        } else {
          const kept = lines.filter(l => !/^proxy-/i.test(l));
          up.write(kept.join('\r\n') + '\r\n\r\n');
          if (leftover.length) up.write(leftover);
        }
        sock.pipe(up);
        up.pipe(sock);
      });
      up.on('error', () => sock.destroy());
      sock.on('error', () => up.destroy());
    };
    sock.on('data', onData);
  });
  const sockets = trackSockets(server);
  return { server, sockets, state, listen: () => listen(server), close: () => closeServer(server, sockets) };
}

// 原始 TCP 客户端：发一段、收直到关闭或出现 marker
function rawExchange(port, payload, { marker = null, timeoutMs = 4000 } = {}) {
  return new Promise((resolve, reject) => {
    const sock = net.connect(port, '127.0.0.1');
    let buf = '';
    const timer = setTimeout(() => { sock.destroy(); reject(new Error(`rawExchange 超时，已收到: ${buf}`)); }, timeoutMs);
    sock.on('connect', () => sock.write(payload));
    sock.on('data', d => {
      buf += d.toString('latin1');
      if (marker && buf.includes(marker)) { clearTimeout(timer); sock.destroy(); resolve(buf); }
    });
    sock.on('error', e => { clearTimeout(timer); reject(e); });
    sock.on('close', () => { clearTimeout(timer); resolve(buf); });
  });
}

// 经桥 CONNECT 后在隧道内发 GET
function connectAndGet(bridgePort, authority, path = '/') {
  return new Promise((resolve, reject) => {
    const sock = net.connect(bridgePort, '127.0.0.1');
    let buf = '';
    let sentGet = false;
    const timer = setTimeout(() => { sock.destroy(); reject(new Error(`connectAndGet 超时，已收到: ${buf}`)); }, 4000);
    sock.on('connect', () => sock.write(`CONNECT ${authority} HTTP/1.1\r\nHost: ${authority}\r\n\r\n`));
    sock.on('data', d => {
      buf += d.toString('latin1');
      if (!sentGet && buf.includes('\r\n\r\n')) {
        if (!buf.startsWith('HTTP/1.1 200')) { clearTimeout(timer); sock.destroy(); resolve(buf); return; }
        sentGet = true;
        sock.write(`GET ${path} HTTP/1.1\r\nHost: ${authority}\r\nConnection: close\r\n\r\n`);
      }
    });
    sock.on('error', e => { clearTimeout(timer); reject(e); });
    sock.on('close', () => { clearTimeout(timer); resolve(buf); });
  });
}

async function freeClosedPort() {
  const srv = net.createServer();
  const port = await listen(srv);
  await new Promise(r => srv.close(r));
  return port;
}

// ---------- 桥：SOCKS5 上游 ----------
test('SOCKS5 带账密：CONNECT 经桥通（远端解析域名）', async () => {
  const target = fakeTarget('HELLO-TARGET');
  const targetPort = await target.listen();
  const socks = fakeSocks5({ mapHost: (host, port) => ({ host: '127.0.0.1', port }) });
  const socksPort = await socks.listen();
  const bridge = await createProxyBridge(
    { type: 'socks5', host: '127.0.0.1', port: socksPort, username: 'user1', password: 'pass1' });
  try {
    // target.test 本地无法解析，只有经上游远端解析才通
    const resp = await connectAndGet(bridge.port, `target.test:${targetPort}`, '/abc');
    assert.match(resp, /^HTTP\/1\.1 200 Connection Established/);
    assert.ok(resp.includes('HELLO-TARGET'), resp);
    assert.equal(target.state.hits, 1);
    assert.deepEqual(socks.state.authUsers, ['user1']);
    assert.deepEqual(socks.state.connectRequests, [{ host: 'target.test', port: targetPort }]);
  } finally {
    await bridge.close(); await socks.close(); await target.close();
  }
});

test('SOCKS5 账密错误：502 且绝不直连目标', async () => {
  const target = fakeTarget();
  const targetPort = await target.listen();
  const socks = fakeSocks5({});
  const socksPort = await socks.listen();
  const bridge = await createProxyBridge(
    { type: 'socks5', host: '127.0.0.1', port: socksPort, username: 'user1', password: 'WRONG' });
  try {
    // 目标就是本机可直连地址：若桥偷偷直连，hits 会 >0
    const resp = await rawExchange(bridge.port,
      `CONNECT 127.0.0.1:${targetPort} HTTP/1.1\r\nHost: 127.0.0.1:${targetPort}\r\n\r\n`);
    assert.match(resp, /^HTTP\/1\.1 502/);
    assert.equal(target.state.hits, 0);
  } finally {
    await bridge.close(); await socks.close(); await target.close();
  }
});

test('SOCKS5 上游不可达：502 且目标零命中', async () => {
  const target = fakeTarget();
  const targetPort = await target.listen();
  const deadPort = await freeClosedPort();
  const bridge = await createProxyBridge(
    { type: 'socks5', host: '127.0.0.1', port: deadPort, username: 'u', password: 'p' },
    { timeoutMs: 2000 });
  try {
    const resp = await rawExchange(bridge.port,
      `CONNECT 127.0.0.1:${targetPort} HTTP/1.1\r\nHost: 127.0.0.1:${targetPort}\r\n\r\n`);
    assert.match(resp, /^HTTP\/1\.1 502/);
    assert.equal(target.state.hits, 0);
  } finally {
    await bridge.close(); await target.close();
  }
});

test('SOCKS5 握手回复与目标数据同包：多读字节不丢失', async () => {
  const target = fakeTarget();
  const targetPort = await target.listen();
  const socks = fakeSocks5({ banner: 'BANNER-FROM-TARGET\r\n' });
  const socksPort = await socks.listen();
  const bridge = await createProxyBridge(
    { type: 'socks5', host: '127.0.0.1', port: socksPort, username: 'user1', password: 'pass1' });
  try {
    const resp = await rawExchange(bridge.port,
      `CONNECT 127.0.0.1:${targetPort} HTTP/1.1\r\nHost: 127.0.0.1:${targetPort}\r\n\r\n`,
      { marker: 'BANNER-FROM-TARGET' });
    assert.match(resp, /^HTTP\/1\.1 200/);
    assert.ok(resp.includes('BANNER-FROM-TARGET'));
  } finally {
    await bridge.close(); await socks.close(); await target.close();
  }
});

test('普通 HTTP 绝对 URI 经 SOCKS5 桥：目标收到 origin-form', async () => {
  const target = fakeTarget('PLAIN-OK');
  const targetPort = await target.listen();
  const socks = fakeSocks5({});
  const socksPort = await socks.listen();
  const bridge = await createProxyBridge(
    { type: 'socks5', host: '127.0.0.1', port: socksPort, username: 'user1', password: 'pass1' });
  try {
    const resp = await rawExchange(bridge.port,
      `GET http://127.0.0.1:${targetPort}/hello?x=1 HTTP/1.1\r\nHost: 127.0.0.1:${targetPort}\r\n\r\n`);
    assert.match(resp, /^HTTP\/1\.1 200/);
    assert.ok(resp.includes('PLAIN-OK'));
    assert.deepEqual(target.state.urls, ['/hello?x=1']);
  } finally {
    await bridge.close(); await socks.close(); await target.close();
  }
});

// ---------- 桥：HTTP 上游 ----------
test('HTTP 上游带账密：CONNECT 经桥通且账密正确注入', async () => {
  const target = fakeTarget('VIA-HTTP-PROXY');
  const targetPort = await target.listen();
  const up = fakeHttpProxy({ mapHost: (host, port) => ({ host: '127.0.0.1', port }) });
  const upPort = await up.listen();
  const bridge = await createProxyBridge(
    { type: 'http', host: '127.0.0.1', port: upPort, username: 'user1', password: 'pass1' });
  try {
    const resp = await connectAndGet(bridge.port, `target.test:${targetPort}`);
    assert.match(resp, /^HTTP\/1\.1 200 Connection Established/);
    assert.ok(resp.includes('VIA-HTTP-PROXY'), resp);
    assert.deepEqual(up.state.connectAuthorities, [`target.test:${targetPort}`]);
    assert.deepEqual(up.state.authHeaders,
      ['Basic ' + Buffer.from('user1:pass1').toString('base64')]);
  } finally {
    await bridge.close(); await up.close(); await target.close();
  }
});

test('HTTP 上游账密错误（407）：502 且绝不直连目标', async () => {
  const target = fakeTarget();
  const targetPort = await target.listen();
  const up = fakeHttpProxy({});
  const upPort = await up.listen();
  const bridge = await createProxyBridge(
    { type: 'http', host: '127.0.0.1', port: upPort, username: 'user1', password: 'WRONG' });
  try {
    const resp = await rawExchange(bridge.port,
      `CONNECT 127.0.0.1:${targetPort} HTTP/1.1\r\nHost: 127.0.0.1:${targetPort}\r\n\r\n`);
    assert.match(resp, /^HTTP\/1\.1 502/);
    assert.equal(target.state.hits, 0);
  } finally {
    await bridge.close(); await up.close(); await target.close();
  }
});

test('普通 HTTP 绝对 URI 经 HTTP 上游：上游看到绝对 URI + 账密', async () => {
  const target = fakeTarget('ABS-OK');
  const targetPort = await target.listen();
  const up = fakeHttpProxy({});
  const upPort = await up.listen();
  const bridge = await createProxyBridge(
    { type: 'http', host: '127.0.0.1', port: upPort, username: 'user1', password: 'pass1' });
  try {
    const resp = await rawExchange(bridge.port,
      `GET http://127.0.0.1:${targetPort}/page HTTP/1.1\r\nHost: 127.0.0.1:${targetPort}\r\n` +
      'Proxy-Authorization: Basic Y2xpZW50LWZha2U=\r\n\r\n');
    assert.match(resp, /^HTTP\/1\.1 200/);
    assert.ok(resp.includes('ABS-OK'));
    assert.deepEqual(up.state.absoluteUrls, [`http://127.0.0.1:${targetPort}/page`]);
    // 客户端自带的假账密被剥掉，注入的是上游真账密
    assert.deepEqual(up.state.authHeaders,
      ['Basic ' + Buffer.from('user1:pass1').toString('base64')]);
    assert.equal(target.state.hits, 1);
  } finally {
    await bridge.close(); await up.close(); await target.close();
  }
});

test('桥 API：url 格式、close 后拒连、非法代理抛错', async () => {
  await assert.rejects(() => createProxyBridge(null), /代理配置缺失/);
  await assert.rejects(() => createProxyBridge({ type: 'ftp', host: 'h', port: 21 }), /只支持/);
  const bridge = await createProxyBridge({ type: 'socks5', host: '127.0.0.1', port: 1080 });
  assert.equal(bridge.url, `http://127.0.0.1:${bridge.port}`);
  assert.ok(bridge.port > 0);
  await bridge.close();
  await bridge.close(); // 幂等
  await assert.rejects(rawExchange(bridge.port, 'GET http://127.0.0.1/ HTTP/1.1\r\nHost: x\r\n\r\n'),
    /ECONNREFUSED/);
});

// ---------- 双源出口检测 ----------
test('dualSource：经 SOCKS5 代理双源一致 ok', async () => {
  const echoA = fakeTarget('203.0.113.7\n');
  const echoB = fakeTarget('203.0.113.7\n');
  const portA = await echoA.listen();
  const portB = await echoB.listen();
  const socks = fakeSocks5({});
  const socksPort = await socks.listen();
  try {
    const r = await dualSourceExitCheck(
      { type: 'socks5', host: '127.0.0.1', port: socksPort, username: 'user1', password: 'pass1' },
      { endpoints: [`http://127.0.0.1:${portA}/`, `http://127.0.0.1:${portB}/`], timeoutMs: 3000 });
    assert.equal(r.ok, true);
    assert.equal(r.consensus, true);
    assert.equal(r.ip, '203.0.113.7');
    assert.equal(r.sources.length, 2);
    assert.ok(r.sources.every(s => s.ok && s.ip === '203.0.113.7'));
    assert.equal(echoA.state.hits, 1);
    assert.equal(echoB.state.hits, 1);
  } finally {
    await socks.close(); await echoA.close(); await echoB.close();
  }
});

test('dualSource：双源不一致 ok=false、ip=null', async () => {
  const echoA = fakeTarget('203.0.113.7\n');
  const echoB = fakeTarget('198.51.100.9\n');
  const portA = await echoA.listen();
  const portB = await echoB.listen();
  try {
    const r = await dualSourceExitCheck(null,
      { endpoints: [`http://127.0.0.1:${portA}/`, `http://127.0.0.1:${portB}/`], timeoutMs: 3000 });
    assert.equal(r.ok, false);
    assert.equal(r.consensus, false);
    assert.equal(r.ip, null);
    assert.deepEqual(r.sources.map(s => s.ip), ['203.0.113.7', '198.51.100.9']);
    assert.ok(r.sources.every(s => s.ok));
  } finally {
    await echoA.close(); await echoB.close();
  }
});

test('dualSource：无代理直连可用', async () => {
  const echoA = fakeTarget('192.0.2.55\n');
  const echoB = fakeTarget('192.0.2.55\n');
  const portA = await echoA.listen();
  const portB = await echoB.listen();
  try {
    const r = await dualSourceExitCheck(null,
      { endpoints: [`http://127.0.0.1:${portA}/ip`, `http://127.0.0.1:${portB}/ip`], timeoutMs: 3000 });
    assert.equal(r.ok, true);
    assert.equal(r.ip, '192.0.2.55');
  } finally {
    await echoA.close(); await echoB.close();
  }
});

test('dualSource：上游账密错误 ok=false 且回显源零命中（不直连兜底）', async () => {
  const echoA = fakeTarget('203.0.113.7\n');
  const echoB = fakeTarget('203.0.113.7\n');
  const portA = await echoA.listen();
  const portB = await echoB.listen();
  const socks = fakeSocks5({});
  const socksPort = await socks.listen();
  try {
    const r = await dualSourceExitCheck(
      { type: 'socks5', host: '127.0.0.1', port: socksPort, username: 'user1', password: 'WRONG' },
      { endpoints: [`http://127.0.0.1:${portA}/`, `http://127.0.0.1:${portB}/`], timeoutMs: 3000 });
    assert.equal(r.ok, false);
    assert.equal(r.ip, null);
    assert.ok(r.sources.every(s => !s.ok && s.ip === null && s.error));
    assert.equal(echoA.state.hits, 0);
    assert.equal(echoB.state.hits, 0);
  } finally {
    await socks.close(); await echoA.close(); await echoB.close();
  }
});

test('dualSource：一源失败（端点不可达）ok=false', async () => {
  const echoA = fakeTarget('203.0.113.7\n');
  const portA = await echoA.listen();
  const deadPort = await freeClosedPort();
  try {
    const r = await dualSourceExitCheck(null,
      { endpoints: [`http://127.0.0.1:${portA}/`, `http://127.0.0.1:${deadPort}/`], timeoutMs: 2000 });
    assert.equal(r.ok, false);
    assert.equal(r.consensus, false);
    assert.equal(r.sources[0].ok, true);
    assert.equal(r.sources[1].ok, false);
  } finally {
    await echoA.close();
  }
});

test('dualSource：经 HTTP 上游代理 + chunked 响应解析', async () => {
  // 一源 chunked、一源 content-length，IP 一致
  const chunked = net.createServer(sock => {
    sock.on('data', () => {
      const body = '203.0.113.99\n';
      sock.end('HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n' +
        `${body.length.toString(16)}\r\n${body}\r\n0\r\n\r\n`);
    });
  });
  const chunkedSockets = trackSockets(chunked);
  const chunkedPort = await listen(chunked);
  const echoB = fakeTarget('203.0.113.99\n');
  const portB = await echoB.listen();
  const up = fakeHttpProxy({});
  const upPort = await up.listen();
  try {
    const r = await dualSourceExitCheck(
      { type: 'http', host: '127.0.0.1', port: upPort, username: 'user1', password: 'pass1' },
      { endpoints: [`http://127.0.0.1:${chunkedPort}/`, `http://127.0.0.1:${portB}/`], timeoutMs: 3000 });
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.equal(r.ip, '203.0.113.99');
    assert.equal(up.state.connectAuthorities.length, 2);
  } finally {
    await up.close(); await echoB.close(); await closeServer(chunked, chunkedSockets);
  }
});
