'use strict';
// 指纹浏览器管家 v1.1 原型 · 群控同步操作（主窗操作镜像到子窗）
// 独立新模块，不改现有文件；主线整合时：
//   const gc = new GroupController({ delayRange: [30, 180] });
//   gc.setMaster(masterEnvId, browserManager.cdpPortFor(masterEnvId));
//   gc.addFollower(envId, browserManager.cdpPortFor(envId));
//   await gc.start();  // 连子窗 + 主窗注入捕获脚本（Runtime.bindingCalled 回传）
//   ... await gc.stop();
//
// 设计要点：
// - CDP 连接层可注入：connectFn(port, {envId, role}) 返回 {send(method,params),
//   on?(method,fn), close?()}，或直接返回 send 函数。默认实现走页面级连接：
//   GET http://127.0.0.1:port/json 取页面 target 的 webSocketDebuggerUrl，
//   WebSocket 走 ws-client（全局 WS 优先，Electron33/Node20 用内置 RFC6455 实现）。
// - 坐标按各窗 viewport 比例缩放：viewport 可注入（setMaster/addFollower 的
//   opts.viewport），未注入时 start 时经 Page.getLayoutMetrics 读取；
//   事件自带 viewport（捕获脚本带 innerWidth/innerHeight）优先作主窗基准。
// - 每子窗一条串行队列：随机小延迟只影响子窗之间错开，不打乱单窗事件顺序
//   （keydown/keyup、mousedown/mouseup 不会因延迟乱序）。
// - 单个子窗失败隔离：记录 lastError/errorCount 与控制器 errors 列表，
//   断开该窗连接，下个事件自动重连尝试；其他子窗照常转发。
// - 主窗捕获：injectCaptureScript() 返回注入脚本（click/keydown/keyup/wheel/
//   compositionend，只转发 isTrusted 真实操作，防合成事件回环），经
//   Runtime.bindingCalled 回传，binding 不可用时 console 前缀兜底；
//   外部也可直接调 handleMasterEvent(evt) 喂事件（实机接线/测试入口）。

const { createWebSocket } = require('./ws-client');

const BINDING_NAME = '__groupControlEvent';
const CONSOLE_PREFIX = '__GROUP_CONTROL__:';

function fail(code, message, extra) {
  const err = new Error(message);
  err.code = code;
  if (extra) Object.assign(err, extra);
  return err;
}
const sleep = ms => new Promise(r => setTimeout(r, ms));
const round2 = n => Math.round(n * 100) / 100;

function validViewport(v) {
  return v && Number.isFinite(Number(v.width)) && Number.isFinite(Number(v.height)) &&
    Number(v.width) > 0 && Number(v.height) > 0
    ? { width: Number(v.width), height: Number(v.height) } : null;
}
// 主窗坐标 -> 子窗坐标（任一 viewport 未知时 1:1 原样转发）
function scalePoint(x, y, fromViewport, toViewport) {
  const from = validViewport(fromViewport);
  const to = validViewport(toViewport);
  if (!from || !to) return { x, y, scaleX: 1, scaleY: 1 };
  const scaleX = to.width / from.width;
  const scaleY = to.height / from.height;
  return { x: round2(x * scaleX), y: round2(y * scaleY), scaleX, scaleY };
}
// CDP modifiers 位掩码：Alt=1 Ctrl=2 Meta=4 Shift=8。
// 接受数字、{alt,ctrl,meta,shift} 或事件式 {altKey,ctrlKey,metaKey,shiftKey}。
function normalizeModifiers(evt) {
  if (Number.isFinite(evt.modifiers)) return evt.modifiers;
  let m = 0;
  if (evt.alt || evt.altKey) m |= 1;
  if (evt.ctrl || evt.control || evt.ctrlKey) m |= 2;
  if (evt.meta || evt.metaKey) m |= 4;
  if (evt.shift || evt.shiftKey) m |= 8;
  return m;
}
function buttonName(button) {
  if (typeof button === 'string' && button) return button;
  return ['left', 'middle', 'right'][button] || 'left';
}

// 主窗页面注入脚本：监听真实操作并回传 JSON 字符串。
// binding 名固定 BINDING_NAME；start() 会先 Runtime.addBinding 再 evaluate 本脚本，
// 并 Page.addScriptToEvaluateOnNewDocument 保导航后仍在。
function injectCaptureScript() {
  return `(() => {
  if (window.__groupControlCaptureInstalled) return 'already';
  window.__groupControlCaptureInstalled = true;
  const send = payload => {
    const s = JSON.stringify(payload);
    if (typeof window[${JSON.stringify(BINDING_NAME)}] === 'function') {
      window[${JSON.stringify(BINDING_NAME)}](s);
    } else {
      console.log(${JSON.stringify(CONSOLE_PREFIX)} + s);
    }
  };
  const base = e => ({
    viewport: { width: window.innerWidth, height: window.innerHeight },
    modifiers: (e.altKey ? 1 : 0) | (e.ctrlKey ? 2 : 0) |
      (e.metaKey ? 4 : 0) | (e.shiftKey ? 8 : 0),
    ts: Date.now(),
  });
  const mouse = type => e => {
    if (!e.isTrusted) return;
    send({ ...base(e), type, x: e.clientX, y: e.clientY,
      button: ['left', 'middle', 'right'][e.button] || 'left',
      clickCount: e.detail || 1 });
  };
  window.addEventListener('click', mouse('click'), true);
  window.addEventListener('wheel', e => {
    if (!e.isTrusted) return;
    send({ ...base(e), type: 'wheel', x: e.clientX, y: e.clientY,
      deltaX: e.deltaX, deltaY: e.deltaY });
  }, { capture: true, passive: true });
  const key = type => e => {
    if (!e.isTrusted || e.isComposing) return;
    send({ ...base(e), type, key: e.key, code: e.code,
      text: e.key && e.key.length === 1 ? e.key : undefined,
      repeat: !!e.repeat });
  };
  window.addEventListener('keydown', key('keydown'), true);
  window.addEventListener('keyup', key('keyup'), true);
  // IME 组字完成（如中文输入）走 insertText，不逐键转发
  window.addEventListener('compositionend', e => {
    if (!e.isTrusted || !e.data) return;
    send({ ...base(e), type: 'text', text: e.data });
  }, true);
  return 'installed';
})()`;
}

// 默认 CDP 连接（页面级）：/json 取页面 target -> WebSocket。
// 返回 {send(method,params), on(method,fn), close()}。
async function defaultConnect(port, { timeoutMs = 10000 } = {}) {
  if (typeof fetch === 'undefined') {
    throw fail('NO_FETCH', '当前 Node 无全局 fetch（需 Node>=18），请注入 connectFn');
  }
  let targets;
  try {
    const res = await fetch(`http://127.0.0.1:${port}/json`);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    targets = await res.json();
  } catch (e) {
    throw fail('CDP_CONNECT_FAILED',
      `连接 CDP 失败（127.0.0.1:${port}/json）：${e.message}`);
  }
  const pages = (Array.isArray(targets) ? targets : [])
    .filter(t => t && t.webSocketDebuggerUrl);
  const page = pages.find(t => t.type === 'page' && /^https?:/.test(t.url || '')) ||
    pages.find(t => t.type === 'page') || pages[0];
  if (!page) {
    throw fail('NO_PAGE_TARGET', `CDP 端口 ${port} 没有可连接的页面 target`);
  }
  return connectWsUrl(page.webSocketDebuggerUrl, { timeoutMs });
}
async function connectWsUrl(wsUrl, { timeoutMs = 10000 } = {}) {
  const ws = createWebSocket(wsUrl, { timeoutMs });
  await new Promise((resolve, reject) => {
    const timer = setTimeout(
      () => reject(fail('CDP_CONNECT_FAILED', `CDP WebSocket 连接超时：${wsUrl}`)),
      timeoutMs);
    ws.onopen = () => { clearTimeout(timer); resolve(); };
    ws.onerror = () => {
      clearTimeout(timer);
      reject(fail('CDP_CONNECT_FAILED', `CDP WebSocket 连接失败：${wsUrl}`));
    };
  });
  let id = 0;
  const pending = new Map();
  const handlers = new Map();
  ws.onmessage = ev => {
    let m;
    try { m = JSON.parse(ev.data); } catch { return; }
    if (m.id && pending.has(m.id)) {
      const p = pending.get(m.id);
      pending.delete(m.id);
      if (m.error) p.reject(new Error(JSON.stringify(m.error)));
      else p.resolve(m.result);
    } else if (m.method && handlers.has(m.method)) {
      for (const fn of handlers.get(m.method)) {
        try { fn(m.params || {}, m.sessionId); } catch { /* 订阅方异常不拖垮连接 */ }
      }
    }
  };
  ws.onclose = () => {
    for (const p of pending.values()) p.reject(new Error('CDP 连接已关闭'));
    pending.clear();
  };
  return {
    send(method, params = {}) {
      const mid = ++id;
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          if (pending.delete(mid)) reject(new Error('CDP timeout: ' + method));
        }, timeoutMs);
        pending.set(mid, {
          resolve: v => { clearTimeout(timer); resolve(v); },
          reject: e => { clearTimeout(timer); reject(e); },
        });
        try { ws.send(JSON.stringify({ id: mid, method, params })); }
        catch (e) { pending.delete(mid); clearTimeout(timer); reject(e); }
      });
    },
    on(method, fn) {
      if (!handlers.has(method)) handlers.set(method, []);
      handlers.get(method).push(fn);
    },
    close() { try { ws.close(); } catch { /* 已关 */ } },
  };
}

// connectFn 返回值归一：{send,...} 或 send 函数本身都接受。
function normalizeConn(raw) {
  if (typeof raw === 'function') return { send: raw, on: null, close: null };
  if (raw && typeof raw.send === 'function') {
    return {
      send: (m, p) => raw.send(m, p),
      on: typeof raw.on === 'function' ? (m, fn) => raw.on(m, fn) : null,
      close: typeof raw.close === 'function' ? () => raw.close() : null,
    };
  }
  throw fail('BAD_CONNECT_FN', 'connectFn 须返回 {send(method,params)} 或 send 函数');
}

class GroupController {
  // opts:
  //   connectFn   (port,{envId,role})->{send,on?,close?}，默认 defaultConnect
  //   delayRange  [minMs,maxMs] 每子窗每事件随机延迟，默认 [30,180]；
  //               也可 delayMs 固定值、minDelayMs/maxDelayMs 分开给；0=无延迟
  //   randomFn    ()->[0,1)，默认 Math.random（测试注入确定序列）
  //   sleepFn     ms->Promise，默认 setTimeout（测试记录延迟不真等）
  //   onError     ({envId,eventType,message,at}) 子窗失败通知（可选）
  constructor(opts = {}) {
    this.connectFn = opts.connectFn || defaultConnect;
    // 真人节奏（第六阶段）：随机延迟+鼠标轨迹，默认全关。
    // humanRhythm: {enabled, randomDelay, trajectory, delayRange, steps, jitterPx}
    // 显式传 delayRange/delayMs 视为调用方已决定延迟（向后兼容旧测试/接线）。
    const hr = opts.humanRhythm || {};
    const explicitDelay = Array.isArray(opts.delayRange) || Number.isFinite(opts.delayMs) ||
      opts.minDelayMs !== undefined || opts.maxDelayMs !== undefined;
    this.humanRhythm = {
      enabled: !!hr.enabled,
      randomDelay: hr.randomDelay !== undefined ? !!hr.randomDelay : !!hr.enabled,
      trajectory: hr.trajectory !== undefined ? !!hr.trajectory : !!hr.enabled,
      steps: Math.min(16, Math.max(2, Math.round(hr.steps || 6))),
      jitterPx: Math.min(30, Math.max(0, Number(hr.jitterPx ?? 6))),
    };
    if (Array.isArray(opts.delayRange)) {
      [this.minDelayMs, this.maxDelayMs] = opts.delayRange;
    } else if (Number.isFinite(opts.delayMs)) {
      this.minDelayMs = this.maxDelayMs = opts.delayMs;
    } else if (this.humanRhythm.randomDelay) {
      const r = Array.isArray(hr.delayRange) ? hr.delayRange : [80, 350];
      [this.minDelayMs, this.maxDelayMs] = r;
    } else if (explicitDelay) {
      this.minDelayMs = opts.minDelayMs ?? 0;
      this.maxDelayMs = opts.maxDelayMs ?? this.minDelayMs;
    } else {
      this.minDelayMs = 0; this.maxDelayMs = 0; // 默认关：零随机延迟
    }
    if (this.maxDelayMs < this.minDelayMs) {
      [this.minDelayMs, this.maxDelayMs] = [this.maxDelayMs, this.minDelayMs];
    }
    this.randomFn = opts.randomFn || Math.random;
    this.sleepFn = opts.sleepFn || sleep;
    this.onError = opts.onError || null;

    this.master = null;          // {envId, cdpPort, viewport, viewportInjected, conn, connected}
    this.followers = new Map();  // envId -> 同上 + {queue, sentCount, errorCount, lastError, lastSentAt}
    this.running = false;
    this.startedAt = null;
    this.masterEventChannel = null; // 'binding' | 'none'（注入连接无 on 时靠外部喂事件）
    this.generation = 0;         // start/stop 递增，作废在途队列任务
    this.stats = { eventsReceived: 0, eventsForwarded: 0, eventsDropped: 0, failures: 0 };
    this.errors = [];            // 最近失败记录（上限 100）
  }

  // ---------- 配置 ----------
  setMaster(envId, cdpPort, opts = {}) {
    if (envId === undefined || envId === null || envId === '') {
      throw fail('NO_MASTER', 'setMaster 需要 envId');
    }
    if (!Number.isFinite(Number(cdpPort)) || Number(cdpPort) <= 0) {
      throw fail('NO_CDP_PORT', `主窗 ${envId} 无有效 CDP 端口：${cdpPort}`);
    }
    if (this.followers.has(envId)) {
      throw fail('MASTER_IS_FOLLOWER', `环境 ${envId} 已是子窗，不能同时作主窗`);
    }
    if (this.master && this.master.envId !== envId) this._closeConn(this.master);
    const viewport = validViewport(opts.viewport);
    this.master = {
      envId, cdpPort: Number(cdpPort), viewport,
      viewportInjected: !!viewport,
      conn: (this.master && this.master.envId === envId) ? this.master.conn : null,
      connected: !!(this.master && this.master.envId === envId && this.master.connected),
    };
    return this.getStatus();
  }
  addFollower(envId, cdpPort, opts = {}) {
    if (envId === undefined || envId === null || envId === '') {
      throw fail('NO_FOLLOWER', 'addFollower 需要 envId');
    }
    if (!Number.isFinite(Number(cdpPort)) || Number(cdpPort) <= 0) {
      throw fail('NO_CDP_PORT', `子窗 ${envId} 无有效 CDP 端口：${cdpPort}`);
    }
    if (this.master && this.master.envId === envId) {
      throw fail('FOLLOWER_IS_MASTER', `环境 ${envId} 是主窗，不能同时作子窗`);
    }
    const viewport = validViewport(opts.viewport);
    const existing = this.followers.get(envId);
    if (existing) { // 重复添加 = 更新端口/viewport，保留队列与统计
      if (existing.cdpPort !== Number(cdpPort)) this._closeConn(existing);
      existing.cdpPort = Number(cdpPort);
      if (viewport) { existing.viewport = viewport; existing.viewportInjected = true; }
      return this.getStatus();
    }
    this.followers.set(envId, {
      envId, cdpPort: Number(cdpPort), viewport, viewportInjected: !!viewport,
      conn: null, connected: false, queue: Promise.resolve(),
      sentCount: 0, errorCount: 0, lastError: null, lastSentAt: null, lastPoint: null,
    });
    return this.getStatus();
  }
  removeFollower(envId) {
    const f = this.followers.get(envId);
    if (!f) return false;
    this._closeConn(f);
    this.followers.delete(envId);
    return true;
  }
  clearFollowers() {
    for (const f of this.followers.values()) this._closeConn(f);
    this.followers.clear();
  }
  // 窗口尺寸变化后手动刷新某窗 viewport（主窗或子窗）
  updateViewport(envId, viewport) {
    const v = validViewport(viewport);
    if (!v) throw fail('BAD_VIEWPORT', `viewport 不合法：${JSON.stringify(viewport)}`);
    const target = (this.master && this.master.envId === envId)
      ? this.master : this.followers.get(envId);
    if (!target) throw fail('ENV_NOT_IN_GROUP', `环境 ${envId} 不在群控组内`);
    target.viewport = v;
    target.viewportInjected = true;
    return this.getStatus();
  }

  // ---------- 启停 ----------
  async start() {
    if (this.running) return this.getStatus(); // 幂等，不重复连接/注入
    if (!this.master) throw fail('NO_MASTER', '未设置主窗（setMaster）');
    if (!this.followers.size) throw fail('NO_FOLLOWERS', '未添加子窗（addFollower）');
    this.generation++;

    // 子窗先连：单个失败只记录，其余照常；全军覆没才算启动失败
    let connectedCount = 0;
    for (const f of this.followers.values()) {
      try {
        await this._ensureConn(f, 'follower');
        await this._fetchViewport(f);
        connectedCount++;
      } catch (e) {
        this._recordError(f, 'connect', e);
      }
    }
    if (!connectedCount) {
      await this._disconnectAll();
      throw fail('ALL_FOLLOWERS_FAILED', '所有子窗 CDP 连接均失败，群控未启动');
    }
    // 主窗连不上 = 没有事件源，启动失败并清理子窗连接
    try {
      await this._ensureConn(this.master, 'master');
      await this._fetchViewport(this.master);
      await this._installCapture();
    } catch (e) {
      await this._disconnectAll();
      throw e.code ? e : fail('MASTER_CONNECT_FAILED', `主窗连接/注入失败：${e.message}`);
    }
    this.running = true;
    this.startedAt = new Date().toISOString();
    return this.getStatus();
  }
  async stop() {
    this.generation++; // 在途队列任务醒来后自查作废
    this.running = false;
    this.startedAt = null;
    this.masterEventChannel = null;
    await this._disconnectAll();
    return this.getStatus();
  }
  async _disconnectAll() {
    if (this.master) this._closeConn(this.master);
    for (const f of this.followers.values()) this._closeConn(f);
  }
  _closeConn(rec) {
    if (rec.conn && rec.conn.close) {
      try { rec.conn.close(); } catch { /* 已断 */ }
    }
    rec.conn = null;
    rec.connected = false;
  }
  async _ensureConn(rec, role) {
    if (rec.conn) return rec.conn;
    const raw = await this.connectFn(rec.cdpPort, { envId: rec.envId, role });
    rec.conn = normalizeConn(raw);
    rec.connected = true;
    return rec.conn;
  }
  // 未注入 viewport 时经 Page.getLayoutMetrics 读；读不到不致命（1:1 转发）
  async _fetchViewport(rec) {
    if (rec.viewportInjected && rec.viewport) return rec.viewport;
    try {
      const r = await rec.conn.send('Page.getLayoutMetrics', {});
      const vp = (r && (r.cssVisualViewport || r.visualViewport || r.layoutViewport)) || {};
      const v = validViewport({ width: vp.clientWidth, height: vp.clientHeight });
      if (v) rec.viewport = v;
    } catch { /* 保持旧 viewport/未知，坐标 1:1 */ }
    return rec.viewport;
  }
  // 窗口 resize 后主线可调：重读各窗 viewport（注入值不覆盖）
  async refreshViewports() {
    if (this.master && this.master.conn) await this._fetchViewport(this.master);
    for (const f of this.followers.values()) {
      if (f.conn) await this._fetchViewport(f);
    }
    return this.getStatus();
  }
  async _installCapture() {
    const conn = this.master.conn;
    this.masterEventChannel = conn.on ? 'binding' : 'none';
    if (conn.on) {
      conn.on('Runtime.bindingCalled', params => {
        if (params && params.name === BINDING_NAME) {
          this.handleMasterEvent(params.payload).catch(() => {});
        }
      });
      conn.on('Runtime.consoleAPICalled', params => {
        const arg = params && params.args && params.args[0];
        const value = arg && typeof arg.value === 'string' ? arg.value : '';
        if (value.startsWith(CONSOLE_PREFIX)) {
          this.handleMasterEvent(value.slice(CONSOLE_PREFIX.length)).catch(() => {});
        }
      });
    }
    await conn.send('Runtime.enable', {});
    await conn.send('Runtime.addBinding', { name: BINDING_NAME });
    // 导航后自动重注入（binding 由 Runtime.addBinding 跨导航保留）
    await conn.send('Page.addScriptToEvaluateOnNewDocument',
      { source: injectCaptureScript() }).catch(() => {});
    await conn.send('Runtime.evaluate',
      { expression: injectCaptureScript(), returnByValue: true });
  }
  injectCaptureScript() { return injectCaptureScript(); }
  static captureScript() { return injectCaptureScript(); }

  // ---------- 事件镜像 ----------
  // evt: 对象或 JSON 字符串（binding payload）。
  //   {type:'click'|'mousedown'|'mouseup'|'mousemove', x,y,button?,clickCount?,viewport?,modifiers?}
  //   {type:'wheel'|'scroll', x,y,deltaX,deltaY,viewport?}
  //   {type:'keydown'|'keyup', key,code?,text?,modifiers?|altKey/ctrlKey/metaKey/shiftKey}
  //   {type:'text'|'insertText'|'input', text}   // IME/粘贴文本
  // 返回 {forwarded:[envId], failed:[{envId,error}], skipped?}，不抛子窗错误。
  async handleMasterEvent(evt) {
    let event = evt;
    if (typeof evt === 'string') {
      try { event = JSON.parse(evt); } catch {
        this.stats.eventsDropped++;
        return { forwarded: [], failed: [], skipped: 'bad_json' };
      }
    }
    if (!event || typeof event.type !== 'string') {
      this.stats.eventsDropped++;
      return { forwarded: [], failed: [], skipped: 'bad_event' };
    }
    if (!this.running) {
      this.stats.eventsDropped++;
      return { forwarded: [], failed: [], skipped: 'not_running' };
    }
    this.stats.eventsReceived++;
    const generation = this.generation;
    const tasks = [...this.followers.values()].map(f =>
      this._enqueue(f, event, generation));
    const results = await Promise.all(tasks);
    const forwarded = [];
    const failed = [];
    for (const r of results) {
      if (r.ok) forwarded.push(r.envId);
      else if (!r.skipped) failed.push({ envId: r.envId, error: r.error });
    }
    if (forwarded.length) this.stats.eventsForwarded++;
    return { forwarded, failed };
  }
  // 每子窗串行队列：延迟错开子窗之间，单窗内保序
  _enqueue(follower, event, generation) {
    const task = follower.queue.then(async () => {
      if (generation !== this.generation || !this.running ||
          this.followers.get(follower.envId) !== follower) {
        return { envId: follower.envId, ok: false, skipped: true };
      }
      try {
        const delay = this._nextDelay();
        if (delay > 0) await this.sleepFn(delay);
        if (generation !== this.generation || !this.running) {
          return { envId: follower.envId, ok: false, skipped: true };
        }
        await this._ensureConn(follower, 'follower'); // 断过则重连尝试
        if (!follower.viewport) await this._fetchViewport(follower); // 中途加入的子窗
        await this._dispatch(follower, event);
        follower.sentCount++;
        follower.lastSentAt = new Date().toISOString();
        return { envId: follower.envId, ok: true };
      } catch (e) {
        this._closeConn(follower); // 下个事件重连，不拖垮其他子窗
        this._recordError(follower, event.type, e);
        return { envId: follower.envId, ok: false, error: e.message };
      }
    });
    // 队列尾不带拒绝，避免一个失败毒化后续事件
    follower.queue = task.catch(() => {});
    return task;
  }
  _nextDelay() {
    if (this.maxDelayMs <= 0) return 0;
    if (this.maxDelayMs === this.minDelayMs) return this.minDelayMs;
    return Math.round(
      this.minDelayMs + this.randomFn() * (this.maxDelayMs - this.minDelayMs));
  }
  async _dispatch(follower, event) {
    const send = (m, p) => follower.conn.send(m, p);
    const masterViewport = validViewport(event.viewport) ||
      (this.master && this.master.viewport);
    const point = scalePoint(
      Number(event.x) || 0, Number(event.y) || 0,
      masterViewport, follower.viewport);
    const modifiers = normalizeModifiers(event);
    // 真人轨迹（默认关）：点击前从上一点走带抖动的中间点，不改变落点
    if (this.humanRhythm.trajectory &&
        (event.type === 'click' || event.type === 'mousedown')) {
      const from = follower.lastPoint ||
        { x: Math.max(0, point.x - 120), y: Math.max(0, point.y - 80) };
      const steps = this.humanRhythm.steps;
      for (let i = 1; i < steps; i++) {
        const t = i / steps, ease = t * t * (3 - 2 * t);
        const j = () => (this.randomFn() * 2 - 1) * this.humanRhythm.jitterPx *
          Math.sin(Math.PI * t);
        await send('Input.dispatchMouseEvent', { type: 'mouseMoved',
          x: round2(from.x + (point.x - from.x) * ease + j()),
          y: round2(from.y + (point.y - from.y) * ease + j()),
          button: 'none', modifiers });
        if (this.humanRhythm.randomDelay) await this.sleepFn(12 + this.randomFn() * 30);
      }
    }
    if (['click','mousedown','mouseup','mousemove','wheel','scroll'].includes(event.type)) {
      follower.lastPoint = { x: point.x, y: point.y };
    }
    switch (event.type) {
      case 'click': {
        const base = { x: point.x, y: point.y, button: buttonName(event.button),
          clickCount: event.clickCount || 1, modifiers };
        await send('Input.dispatchMouseEvent', { type: 'mousePressed', ...base });
        await send('Input.dispatchMouseEvent', { type: 'mouseReleased', ...base });
        break;
      }
      case 'mousedown':
      case 'mouseup':
      case 'mousemove': {
        const type = { mousedown: 'mousePressed', mouseup: 'mouseReleased',
          mousemove: 'mouseMoved' }[event.type];
        await send('Input.dispatchMouseEvent', {
          type, x: point.x, y: point.y,
          button: event.type === 'mousemove' ? 'none' : buttonName(event.button),
          clickCount: event.clickCount || 1, modifiers });
        break;
      }
      case 'wheel':
      case 'scroll': {
        await send('Input.dispatchMouseEvent', {
          type: 'mouseWheel', x: point.x, y: point.y,
          // delta 同比例缩放：小窗少滚、大窗多滚，滚动幅度占比一致
          deltaX: round2((Number(event.deltaX) || 0) * point.scaleX),
          deltaY: round2((Number(event.deltaY) || 0) * point.scaleY),
          modifiers });
        break;
      }
      case 'keydown':
      case 'keyup': {
        const params = {
          type: event.type === 'keydown' ? 'keyDown' : 'keyUp',
          key: event.key, code: event.code, modifiers,
        };
        // 可打印字符带 text，CDP 据此生成 char 事件；组合键不带
        if (event.type === 'keydown' && event.text &&
            !(modifiers & 0b0110)) params.text = event.text;
        if (Number.isFinite(event.windowsVirtualKeyCode)) {
          params.windowsVirtualKeyCode = event.windowsVirtualKeyCode;
        }
        if (Number.isFinite(event.nativeVirtualKeyCode)) {
          params.nativeVirtualKeyCode = event.nativeVirtualKeyCode;
        }
        await send('Input.dispatchKeyEvent', params);
        break;
      }
      case 'text':
      case 'insertText':
      case 'input': {
        if (!event.text) throw fail('BAD_EVENT', 'text 事件缺少 text');
        await send('Input.insertText', { text: String(event.text) });
        break;
      }
      default:
        throw fail('UNSUPPORTED_EVENT', `不支持的群控事件类型：${event.type}`);
    }
  }
  _recordError(follower, eventType, err) {
    const rec = { envId: follower.envId, eventType,
      message: err.message || String(err), at: new Date().toISOString() };
    follower.errorCount++;
    follower.lastError = rec;
    this.stats.failures++;
    this.errors.push(rec);
    if (this.errors.length > 100) this.errors.splice(0, this.errors.length - 100);
    if (this.onError) {
      try { this.onError(rec); } catch { /* 通知方异常不影响转发 */ }
    }
    return rec;
  }

  // ---------- 状态 ----------
  getStatus() {
    const view = rec => rec && ({
      envId: rec.envId, cdpPort: rec.cdpPort,
      viewport: rec.viewport ? { ...rec.viewport } : null,
      connected: !!rec.connected,
    });
    return {
      running: this.running,
      startedAt: this.startedAt,
      masterEventChannel: this.masterEventChannel,
      delayRange: [this.minDelayMs, this.maxDelayMs], humanRhythm: { ...this.humanRhythm },
      master: view(this.master),
      followers: [...this.followers.values()].map(f => ({
        ...view(f),
        sentCount: f.sentCount, errorCount: f.errorCount,
        lastError: f.lastError ? { ...f.lastError } : null,
        lastSentAt: f.lastSentAt,
      })),
      stats: { ...this.stats },
      errors: this.errors.map(e => ({ ...e })),
    };
  }
  status() { return this.getStatus(); }
}

module.exports = {
  GroupController,
  defaultConnect,
  connectCDP: defaultConnect,
  connectWsUrl,
  injectCaptureScript,
  captureScript: injectCaptureScript,
  BINDING_NAME,
  CONSOLE_PREFIX,
  scalePoint,
  normalizeModifiers,
};
