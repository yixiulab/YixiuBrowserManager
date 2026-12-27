'use strict';
// 第五阶段：内置 WS 客户端（Electron33/Node20 无全局 WebSocket）+ 缩略图墙。
// 用本机假 CDP 服务端（HTTP /json + WS upgrade）全程真帧收发，不 mock 帧层。
const test = require('node:test');
const assert = require('node:assert');
const http = require('http');
const crypto = require('crypto');
const { WsClient, connectWs, encodeFrame, FrameParser, acceptKey } =
  require('../src/ws-client');
const { captureThumbnail, captureThumbnails } = require('../src/thumbnail');
const { GroupController, defaultConnect } = require('../src/group-control');

// 服务端帧编码（不掩码）
function serverFrame(opcode, payload) {
  const data = Buffer.isBuffer(payload) ? payload : Buffer.from(String(payload));
  const len = data.length;
  let header;
  if (len < 126) { header = Buffer.alloc(2); header[1] = len; }
  else if (len <= 0xffff) {
    header = Buffer.alloc(4); header[1] = 126; header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10); header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  header[0] = 0x80 | opcode;
  return Buffer.concat([header, data]);
}

// 假 CDP 服务：/json 返回页面 target；WS 上按 method 回应 handler(method,params)
function fakeCdp(handler) {
  return new Promise(resolve => {
    const sockets = new Set();
    const server = http.createServer((req, res) => {
      const port = server.address().port;
      if (req.url === '/json') {
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify([{
          type: 'page', title: 'Example', url: 'https://example.com/',
          webSocketDebuggerUrl: `ws://127.0.0.1:${port}/devtools/page/1`,
        }]));
      } else { res.statusCode = 404; res.end(); }
    });
    server.on('upgrade', (req, socket) => {
      sockets.add(socket);
      socket.on('close', () => sockets.delete(socket));
      socket.on('error', () => {});
      const key = req.headers['sec-websocket-key'];
      socket.write([
        'HTTP/1.1 101 Switching Protocols', 'Upgrade: websocket',
        'Connection: Upgrade', `Sec-WebSocket-Accept: ${acceptKey(key)}`, '', '',
      ].join('\r\n'));
      const parser = new FrameParser();
      socket.on('data', chunk => {
        for (const f of parser.feed(chunk)) {
          if (f.opcode === 0x9) { socket.write(serverFrame(0xA, f.payload)); continue; }
          if (f.opcode === 0x8) { socket.write(serverFrame(0x8, Buffer.alloc(0))); socket.end(); continue; }
          if (f.opcode !== 0x1) continue;
          const msg = JSON.parse(f.payload.toString('utf8'));
          const out = handler(msg.method, msg.params || {}, socket, serverFrame);
          if (out !== undefined) {
            socket.write(serverFrame(0x1, JSON.stringify({ id: msg.id, result: out })));
          }
        }
      });
    });
    server.listen(0, '127.0.0.1', () => resolve({
      port: server.address().port,
      close: () => { for (const s of sockets) s.destroy(); server.close(); },
    }));
  });
}

test('帧编解码：小/中/大帧 + 掩码往返', () => {
  for (const size of [0, 5, 125, 126, 1000, 70000]) {
    const payload = crypto.randomBytes(size);
    const frames = new FrameParser().feed(encodeFrame(0x2, payload));
    assert.equal(frames.length, 1);
    assert.equal(frames[0].opcode, 0x2);
    assert.deepEqual(frames[0].payload, payload);
  }
});

test('帧解析器：半包喂入不丢帧', () => {
  const wire = Buffer.concat([
    encodeFrame(0x1, 'hello'), encodeFrame(0x1, 'x'.repeat(500))]);
  const parser = new FrameParser();
  const got = [];
  for (let i = 0; i < wire.length; i += 7) {
    got.push(...parser.feed(wire.subarray(i, i + 7)));
  }
  assert.equal(got.length, 2);
  assert.equal(got[0].payload.toString(), 'hello');
  assert.equal(got[1].payload.length, 500);
});

test('WsClient 真连接：握手/收发/大消息/ping-pong/分片重组', async () => {
  const cdp = await fakeCdp((method, params, socket, frame) => {
    if (method === 'Echo.big') return { text: 'y'.repeat(100000) };
    if (method === 'Echo.frag') {
      // 手工分两片发：第一片 FIN=0 text，第二片 FIN=1 continuation
      const body = JSON.stringify({ id: 999, method: 'Frag.event', params: { n: 1 } });
      const half = Math.floor(body.length / 2);
      const f1 = frame(0x1, body.slice(0, half)); f1[0] = 0x01;
      const f2 = frame(0x0, body.slice(half)); f2[0] = 0x80;
      socket.write(Buffer.concat([f1, f2]));
      socket.write(frame(0x9, 'pingdata')); // 服务端 ping，客户端应回 pong 不报错
      return { ok: true };
    }
    return { echo: params };
  });
  try {
    const ws = await connectWs(`ws://127.0.0.1:${cdp.port}/devtools/page/1`);
    const replies = [];
    const fragEvent = new Promise(res => {
      ws.onmessage = ev => {
        const m = JSON.parse(ev.data);
        if (m.method === 'Frag.event') res(m);
        else replies.push(m);
      };
    });
    ws.send(JSON.stringify({ id: 1, method: 'Echo', params: { a: 1 } }));
    ws.send(JSON.stringify({ id: 2, method: 'Echo.big', params: {} }));
    ws.send(JSON.stringify({ id: 3, method: 'Echo.frag', params: {} }));
    const frag = await fragEvent;
    assert.equal(frag.params.n, 1);
    // 等三条 reply 齐
    for (let i = 0; i < 100 && replies.length < 3; i++) {
      await new Promise(r => setTimeout(r, 20));
    }
    assert.equal(replies.length, 3);
    assert.deepEqual(replies.find(r => r.id === 1).result, { echo: { a: 1 } });
    assert.equal(replies.find(r => r.id === 2).result.text.length, 100000);
    ws.close();
  } finally { cdp.close(); }
});

test('WsClient 拒绝 wss 与坏握手', async () => {
  await assert.rejects(connectWs('wss://127.0.0.1:1/x'), /只支持 ws/);
  const bad = http.createServer((req, res) => { res.statusCode = 403; res.end(); });
  bad.on('upgrade', (req, socket) => {
    socket.write('HTTP/1.1 403 Forbidden\r\n\r\n'); socket.end();
  });
  await new Promise(r => bad.listen(0, '127.0.0.1', r));
  try {
    await assert.rejects(
      connectWs(`ws://127.0.0.1:${bad.address().port}/x`), /握手失败/);
  } finally { bad.close(); }
});

test('群控 defaultConnect 经内置 WS 连假 CDP（Node20 路径）', async () => {
  const seen = [];
  const mk = () => fakeCdp((method, params) => {
    seen.push(method);
    if (method === 'Page.getLayoutMetrics') {
      return { cssVisualViewport: { clientWidth: 1280, clientHeight: 800 } };
    }
    return {};
  });
  const master = await mk();
  const follower = await mk();
  try {
    const gc = new GroupController({ delayRange: [0, 0] });
    gc.setMaster(1, master.port);
    gc.addFollower(2, follower.port);
    const st = await gc.start();
    assert.equal(st.running, true);
    assert.equal(st.masterEventChannel, 'binding');
    const r = await gc.handleMasterEvent(
      { type: 'click', x: 100, y: 50, viewport: { width: 1280, height: 800 } });
    assert.deepEqual(r.forwarded, [2]);
    assert.ok(seen.includes('Input.dispatchMouseEvent'));
    await gc.stop();
  } finally { master.close(); follower.close(); }
});

test('缩略图：单窗抓图 + 批量失败隔离', async () => {
  const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]).toString('base64');
  const cdp = await fakeCdp(method => {
    if (method === 'Page.getLayoutMetrics') {
      return { cssVisualViewport: { clientWidth: 1920, clientHeight: 1080 } };
    }
    if (method === 'Page.captureScreenshot') return { data: jpeg };
    return {};
  });
  try {
    const one = await captureThumbnail(cdp.port);
    assert.ok(one.dataUrl.startsWith('data:image/jpeg;base64,'));
    assert.equal(one.title, 'Example');
    const batch = await captureThumbnails([
      { envId: 1, cdpPort: cdp.port },
      { envId: 2, cdpPort: null },
      { envId: 3, cdpPort: 1 },
    ], { timeoutMs: 1500 });
    assert.equal(batch[0].ok, true);
    assert.equal(batch[1].ok, false);
    assert.equal(batch[2].ok, false);
  } finally { cdp.close(); }
});
