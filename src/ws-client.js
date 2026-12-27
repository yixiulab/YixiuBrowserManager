'use strict';
// 内置 WebSocket 客户端（RFC 6455 子集），零依赖，兼容 Electron 33 内置 Node 20
// （Node 20 无全局 WebSocket，Node>=22 才有）。只实现 CDP 场景需要的部分：
// ws:// 明文连接、文本帧收发（含分片重组/大帧 16/64 位长度）、ping->pong、
// close 握手、客户端帧掩码。不支持 wss/扩展压缩（CDP 本机连接不需要）。
//
// 接口与全局 WebSocket 常用子集对齐，便于 drop-in：
//   const ws = new WsClient(url);
//   ws.onopen / ws.onmessage({data}) / ws.onerror(err) / ws.onclose()
//   ws.send(string); ws.close();
// 也可直接用 connectWs(url,{timeoutMs}) -> Promise<WsClient>（open 后 resolve）。

const net = require('net');
const crypto = require('crypto');

const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

function acceptKey(key) {
  return crypto.createHash('sha1').update(key + GUID).digest('base64');
}

// 编码一帧（客户端->服务端必须掩码）
function encodeFrame(opcode, payload) {
  const data = Buffer.isBuffer(payload) ? payload : Buffer.from(String(payload), 'utf8');
  const len = data.length;
  let header;
  if (len < 126) {
    header = Buffer.alloc(2);
    header[1] = 0x80 | len;
  } else if (len <= 0xffff) {
    header = Buffer.alloc(4);
    header[1] = 0x80 | 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[1] = 0x80 | 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  header[0] = 0x80 | opcode; // FIN + opcode
  const mask = crypto.randomBytes(4);
  const masked = Buffer.alloc(len);
  for (let i = 0; i < len; i++) masked[i] = data[i] ^ mask[i & 3];
  return Buffer.concat([header, mask, masked]);
}

// 增量帧解析器：feed(chunk) 返回完整帧数组 [{fin, opcode, payload(Buffer)}]
// 服务端帧不掩码，但解析器对掩码帧也兼容（测试用）。
class FrameParser {
  constructor() { this.buf = Buffer.alloc(0); }
  feed(chunk) {
    this.buf = this.buf.length ? Buffer.concat([this.buf, chunk]) : chunk;
    const frames = [];
    for (;;) {
      const f = this._tryParse();
      if (!f) break;
      frames.push(f);
    }
    return frames;
  }
  _tryParse() {
    const b = this.buf;
    if (b.length < 2) return null;
    const fin = !!(b[0] & 0x80);
    const opcode = b[0] & 0x0f;
    const masked = !!(b[1] & 0x80);
    let len = b[1] & 0x7f;
    let off = 2;
    if (len === 126) {
      if (b.length < off + 2) return null;
      len = b.readUInt16BE(off); off += 2;
    } else if (len === 127) {
      if (b.length < off + 8) return null;
      const big = b.readBigUInt64BE(off); off += 8;
      if (big > BigInt(512 * 1024 * 1024)) throw new Error('WebSocket 帧过大');
      len = Number(big);
    }
    let mask = null;
    if (masked) {
      if (b.length < off + 4) return null;
      mask = b.subarray(off, off + 4); off += 4;
    }
    if (b.length < off + len) return null;
    let payload = b.subarray(off, off + len);
    if (mask) {
      const out = Buffer.alloc(len);
      for (let i = 0; i < len; i++) out[i] = payload[i] ^ mask[i & 3];
      payload = out;
    } else {
      payload = Buffer.from(payload);
    }
    this.buf = b.subarray(off + len);
    return { fin, opcode, payload };
  }
}

class WsClient {
  constructor(url, { timeoutMs = 10000 } = {}) {
    this.url = url;
    this.readyState = 0; // 0 connecting 1 open 2 closing 3 closed
    this.onopen = null; this.onmessage = null;
    this.onerror = null; this.onclose = null;
    this._parser = new FrameParser();
    this._fragOpcode = null;
    this._fragParts = [];
    this._handshaken = false;
    this._hsBuf = Buffer.alloc(0);
    this._key = crypto.randomBytes(16).toString('base64');
    this._timeoutMs = timeoutMs;

    let u;
    try { u = new URL(url); } catch (e) {
      process.nextTick(() => this._fail(new Error(`WebSocket URL 不合法：${url}`)));
      return;
    }
    if (u.protocol !== 'ws:') {
      process.nextTick(() => this._fail(
        new Error(`内置 WsClient 只支持 ws://（CDP 本机连接），收到 ${u.protocol}`)));
      return;
    }
    const host = u.hostname || '127.0.0.1';
    const port = Number(u.port) || 80;
    const pathName = (u.pathname || '/') + (u.search || '');
    this._socket = net.connect(port, host);
    this._timer = setTimeout(() => {
      this._fail(new Error(`WebSocket 连接超时：${url}`));
      this._socket.destroy();
    }, timeoutMs);
    this._socket.on('connect', () => {
      const lines = [
        `GET ${pathName} HTTP/1.1`,
        `Host: ${u.host}`,
        'Upgrade: websocket',
        'Connection: Upgrade',
        `Sec-WebSocket-Key: ${this._key}`,
        'Sec-WebSocket-Version: 13',
        '', '',
      ];
      this._socket.write(lines.join('\r\n'));
    });
    this._socket.on('data', chunk => this._onData(chunk));
    this._socket.on('error', err => this._fail(err));
    this._socket.on('close', () => {
      clearTimeout(this._timer);
      const wasOpen = this.readyState === 1;
      this.readyState = 3;
      if (!this._handshaken && !this._failed) {
        this._failed = true;
        if (this.onerror) this.onerror(new Error(`WebSocket 连接被关闭：${url}`));
      }
      if (this.onclose) this.onclose({ wasClean: wasOpen });
    });
  }
  _fail(err) {
    clearTimeout(this._timer);
    if (this._failed) return;
    this._failed = true;
    if (this.onerror) this.onerror(err);
  }
  _onData(chunk) {
    if (!this._handshaken) {
      this._hsBuf = Buffer.concat([this._hsBuf, chunk]);
      const idx = this._hsBuf.indexOf('\r\n\r\n');
      if (idx < 0) {
        if (this._hsBuf.length > 65536) this._fail(new Error('WebSocket 握手响应过大'));
        return;
      }
      const head = this._hsBuf.subarray(0, idx).toString('latin1');
      const rest = this._hsBuf.subarray(idx + 4);
      this._hsBuf = Buffer.alloc(0);
      if (!/^HTTP\/1\.1 101/.test(head)) {
        this._fail(new Error(`WebSocket 握手失败：${head.split('\r\n')[0]}`));
        this._socket.destroy();
        return;
      }
      const m = head.match(/sec-websocket-accept:\s*(\S+)/i);
      if (!m || m[1] !== acceptKey(this._key)) {
        this._fail(new Error('WebSocket 握手校验失败（Sec-WebSocket-Accept 不符）'));
        this._socket.destroy();
        return;
      }
      this._handshaken = true;
      this.readyState = 1;
      clearTimeout(this._timer);
      if (this.onopen) this.onopen();
      if (rest.length) this._onData(rest);
      return;
    }
    let frames;
    try { frames = this._parser.feed(chunk); }
    catch (e) { this._fail(e); this._socket.destroy(); return; }
    for (const f of frames) this._onFrame(f);
  }
  _onFrame({ fin, opcode, payload }) {
    if (opcode === 0x9) { // ping -> pong
      this._writeRaw(encodeFrame(0xA, payload));
      return;
    }
    if (opcode === 0xA) return; // pong
    if (opcode === 0x8) { // close
      if (this.readyState === 1) {
        this.readyState = 2;
        this._writeRaw(encodeFrame(0x8, payload.subarray(0, 2)));
      }
      this._socket.end();
      return;
    }
    if (opcode === 0x0) { // continuation
      if (this._fragOpcode === null) return;
      this._fragParts.push(payload);
      if (fin) {
        const full = Buffer.concat(this._fragParts);
        const op = this._fragOpcode;
        this._fragOpcode = null; this._fragParts = [];
        this._deliver(op, full);
      }
      return;
    }
    // text(0x1) / binary(0x2)
    if (!fin) {
      this._fragOpcode = opcode;
      this._fragParts = [payload];
      return;
    }
    this._deliver(opcode, payload);
  }
  _deliver(opcode, payload) {
    if (!this.onmessage) return;
    const data = opcode === 0x1 ? payload.toString('utf8') : payload;
    this.onmessage({ data });
  }
  _writeRaw(buf) {
    if (this._socket && !this._socket.destroyed) this._socket.write(buf);
  }
  send(data) {
    if (this.readyState !== 1) throw new Error('WebSocket 未连接，无法发送');
    this._writeRaw(encodeFrame(typeof data === 'string' ? 0x1 : 0x2, data));
  }
  close() {
    if (this.readyState === 3) return;
    if (this.readyState === 1) {
      this.readyState = 2;
      this._writeRaw(encodeFrame(0x8, Buffer.alloc(0)));
      // 给对方一点时间回 close，随后强制断开
      setTimeout(() => { if (this._socket) this._socket.destroy(); }, 250).unref?.();
    } else if (this._socket) {
      this._socket.destroy();
    }
  }
}

function connectWs(url, opts) {
  return new Promise((resolve, reject) => {
    const ws = new WsClient(url, opts);
    ws.onopen = () => resolve(ws);
    ws.onerror = err => reject(err);
  });
}

// 统一入口：ws:// 一律走内置实现，保证 Electron33/Node20 与 Node>=22 行为一致
// （也让测试真正覆盖生产路径）；wss:// 才用全局 WebSocket。
function createWebSocket(url, opts) {
  if (String(url).startsWith('wss:') && typeof WebSocket !== 'undefined') {
    return new WebSocket(url);
  }
  return new WsClient(url, opts);
}

module.exports = { WsClient, connectWs, createWebSocket, encodeFrame, FrameParser, acceptKey };
