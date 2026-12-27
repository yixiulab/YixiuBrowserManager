'use strict';
// 群控同步操作 v1.1 原型测试：假 CDP 连接注入，覆盖坐标缩放/键盘/滚动/
// 延迟/子窗失败隔离/启停状态/主窗捕获脚本与 binding 回传。
const test = require('node:test');
const assert = require('node:assert');
const {
  GroupController, defaultConnect, injectCaptureScript,
  BINDING_NAME, CONSOLE_PREFIX, scalePoint, normalizeModifiers,
} = require('../src/group-control');

// 假 CDP 中枢：按端口记连接与发送记录；可指定 viewport 与失败方式
function fakeHub({ viewports = {}, failConnectPorts = new Set(),
  failSendPorts = new Set() } = {}) {
  const conns = new Map(); // port -> conn（最近一次连接）
  const connectCalls = [];
  const connectFn = async (port, { envId, role }) => {
    connectCalls.push({ port, envId, role });
    if (failConnectPorts.has(port)) throw new Error(`connect refused ${port}`);
    const conn = {
      port, envId, role, sent: [], handlers: new Map(), closed: false,
      async send(method, params) {
        conn.sent.push({ method, params });
        if (failSendPorts.has(port) && method.startsWith('Input.')) {
          throw new Error(`input failed ${port}`);
        }
        if (method === 'Page.getLayoutMetrics') {
          const vp = viewports[port] || { width: 1000, height: 500 };
          return { cssVisualViewport: { clientWidth: vp.width, clientHeight: vp.height } };
        }
        return {};
      },
      on(method, fn) {
        if (!conn.handlers.has(method)) conn.handlers.set(method, []);
        conn.handlers.get(method).push(fn);
      },
      emit(method, params) {
        for (const fn of conn.handlers.get(method) || []) fn(params);
      },
      close() { conn.closed = true; },
    };
    conns.set(port, conn);
    return conn;
  };
  const inputs = port => (conns.get(port)?.sent || [])
    .filter(s => s.method.startsWith('Input.'));
  return { connectFn, conns, connectCalls, inputs };
}
const tick = () => new Promise(r => setTimeout(r, 10));

test('镜像点击：坐标按各子窗 viewport 比例缩放，pressed+released 成对', async () => {
  const hub = fakeHub();
  const gc = new GroupController({ connectFn: hub.connectFn, delayRange: [0, 0] });
  gc.setMaster(1, 9001, { viewport: { width: 1000, height: 500 } });
  gc.addFollower(2, 9002, { viewport: { width: 500, height: 250 } });
  gc.addFollower(3, 9003, { viewport: { width: 2000, height: 500 } });
  await gc.start();

  const r = await gc.handleMasterEvent({ type: 'click', x: 200, y: 100, button: 'left' });
  assert.deepStrictEqual(r.forwarded.sort(), [2, 3]);
  assert.deepStrictEqual(r.failed, []);

  const f2 = hub.inputs(9002);
  assert.strictEqual(f2.length, 2);
  assert.strictEqual(f2[0].method, 'Input.dispatchMouseEvent');
  assert.deepStrictEqual(
    [f2[0].params.type, f2[0].params.x, f2[0].params.y, f2[0].params.button],
    ['mousePressed', 100, 50, 'left']);
  assert.strictEqual(f2[1].params.type, 'mouseReleased');
  assert.deepStrictEqual([f2[1].params.x, f2[1].params.y], [100, 50]);

  const f3 = hub.inputs(9003); // 宽放大 2 倍、高不变
  assert.deepStrictEqual([f3[0].params.x, f3[0].params.y], [400, 100]);
  await gc.stop();
});

test('viewport 未注入时 start 经 Page.getLayoutMetrics 读取；事件自带 viewport 优先', async () => {
  const hub = fakeHub({ viewports: {
    9001: { width: 800, height: 400 }, 9002: { width: 400, height: 400 } } });
  const gc = new GroupController({ connectFn: hub.connectFn, delayRange: [0, 0] });
  gc.setMaster(1, 9001);
  gc.addFollower(2, 9002);
  const st = await gc.start();
  assert.deepStrictEqual(st.master.viewport, { width: 800, height: 400 });
  assert.deepStrictEqual(st.followers[0].viewport, { width: 400, height: 400 });
  assert.ok(hub.conns.get(9002).sent.some(s => s.method === 'Page.getLayoutMetrics'));

  await gc.handleMasterEvent({ type: 'click', x: 400, y: 200 });
  assert.deepStrictEqual(
    [hub.inputs(9002)[0].params.x, hub.inputs(9002)[0].params.y], [200, 200]);

  // 主窗 resize 后事件带新 viewport，作缩放基准
  await gc.handleMasterEvent({ type: 'click', x: 400, y: 200,
    viewport: { width: 400, height: 200 } });
  const second = hub.inputs(9002)[2];
  assert.deepStrictEqual([second.params.x, second.params.y], [400, 400]);
  await gc.stop();
});

test('键盘转发：keydown/keyup 走 dispatchKeyEvent，文本走 insertText，修饰键位掩码', async () => {
  const hub = fakeHub();
  const gc = new GroupController({ connectFn: hub.connectFn, delayRange: [0, 0] });
  gc.setMaster(1, 9001, { viewport: { width: 1000, height: 500 } });
  gc.addFollower(2, 9002, { viewport: { width: 1000, height: 500 } });
  await gc.start();

  await gc.handleMasterEvent({ type: 'keydown', key: 'Enter', code: 'Enter' });
  await gc.handleMasterEvent({ type: 'keyup', key: 'Enter', code: 'Enter' });
  await gc.handleMasterEvent({ type: 'keydown', key: 'a', code: 'KeyA', text: 'a' });
  await gc.handleMasterEvent({ type: 'keydown', key: 'A', code: 'KeyA',
    text: 'A', shiftKey: true });
  await gc.handleMasterEvent({ type: 'keydown', key: 'c', code: 'KeyC',
    text: 'c', ctrlKey: true }); // 组合键不带 text
  await gc.handleMasterEvent({ type: 'text', text: '中文输入' });

  const sent = hub.inputs(9002);
  assert.deepStrictEqual(sent.map(s => s.method), [
    'Input.dispatchKeyEvent', 'Input.dispatchKeyEvent', 'Input.dispatchKeyEvent',
    'Input.dispatchKeyEvent', 'Input.dispatchKeyEvent', 'Input.insertText']);
  assert.strictEqual(sent[0].params.type, 'keyDown');
  assert.strictEqual(sent[0].params.key, 'Enter');
  assert.strictEqual(sent[1].params.type, 'keyUp');
  assert.strictEqual(sent[2].params.text, 'a');
  assert.strictEqual(sent[3].params.modifiers, 8); // Shift
  assert.strictEqual(sent[4].params.modifiers, 2); // Ctrl
  assert.strictEqual(sent[4].params.text, undefined);
  assert.strictEqual(sent[5].params.text, '中文输入');
  await gc.stop();
});

test('滚动转发：mouseWheel 坐标与 delta 同比例缩放', async () => {
  const hub = fakeHub();
  const gc = new GroupController({ connectFn: hub.connectFn, delayRange: [0, 0] });
  gc.setMaster(1, 9001, { viewport: { width: 1000, height: 1000 } });
  gc.addFollower(2, 9002, { viewport: { width: 500, height: 250 } });
  await gc.start();
  await gc.handleMasterEvent({ type: 'wheel', x: 500, y: 500, deltaX: 40, deltaY: 120 });
  const [wheel] = hub.inputs(9002);
  assert.strictEqual(wheel.method, 'Input.dispatchMouseEvent');
  assert.deepStrictEqual(
    [wheel.params.type, wheel.params.x, wheel.params.y,
      wheel.params.deltaX, wheel.params.deltaY],
    ['mouseWheel', 250, 125, 20, 30]);
  await gc.stop();
});

test('mousedown/mouseup/mousemove 分别转发', async () => {
  const hub = fakeHub();
  const gc = new GroupController({ connectFn: hub.connectFn, delayRange: [0, 0] });
  gc.setMaster(1, 9001, { viewport: { width: 100, height: 100 } });
  gc.addFollower(2, 9002, { viewport: { width: 100, height: 100 } });
  await gc.start();
  await gc.handleMasterEvent({ type: 'mousedown', x: 10, y: 10, button: 2 });
  await gc.handleMasterEvent({ type: 'mousemove', x: 20, y: 20 });
  await gc.handleMasterEvent({ type: 'mouseup', x: 20, y: 20, button: 'right' });
  assert.deepStrictEqual(hub.inputs(9002).map(s => s.params.type),
    ['mousePressed', 'mouseMoved', 'mouseReleased']);
  assert.strictEqual(hub.inputs(9002)[0].params.button, 'right');
  await gc.stop();
});

test('随机小延迟：每子窗独立取值错开，0 延迟不 sleep', async () => {
  const hub = fakeHub();
  const sleeps = [];
  const randoms = [0, 1, 0.5];
  const gc = new GroupController({
    connectFn: hub.connectFn, delayRange: [10, 110],
    randomFn: () => randoms.shift() ?? 0,
    sleepFn: async ms => { sleeps.push(ms); },
  });
  gc.setMaster(1, 9001, { viewport: { width: 100, height: 100 } });
  gc.addFollower(2, 9002, { viewport: { width: 100, height: 100 } });
  gc.addFollower(3, 9003, { viewport: { width: 100, height: 100 } });
  gc.addFollower(4, 9004, { viewport: { width: 100, height: 100 } });
  await gc.start();
  await gc.handleMasterEvent({ type: 'click', x: 1, y: 1 });
  assert.deepStrictEqual([...sleeps].sort((a, b) => a - b), [10, 60, 110]);
  await gc.stop();

  const hub2 = fakeHub();
  let slept = 0;
  const gc2 = new GroupController({ connectFn: hub2.connectFn, delayRange: [0, 0],
    sleepFn: async () => { slept++; } });
  gc2.setMaster(1, 9001);
  gc2.addFollower(2, 9002);
  await gc2.start();
  await gc2.handleMasterEvent({ type: 'click', x: 1, y: 1 });
  assert.strictEqual(slept, 0);
  await gc2.stop();
});

test('单窗内保序：前一事件延迟大也不会被后一事件超车', async () => {
  const hub = fakeHub();
  let releaseFirst;
  let sleepCalls = 0;
  const gc = new GroupController({
    connectFn: hub.connectFn, delayRange: [50, 50],
    sleepFn: () => (++sleepCalls === 1
      ? new Promise(r => { releaseFirst = r; }) : Promise.resolve()),
  });
  gc.setMaster(1, 9001, { viewport: { width: 100, height: 100 } });
  gc.addFollower(2, 9002, { viewport: { width: 100, height: 100 } });
  await gc.start();
  const p1 = gc.handleMasterEvent({ type: 'keydown', key: 'a', code: 'KeyA', text: 'a' });
  const p2 = gc.handleMasterEvent({ type: 'keyup', key: 'a', code: 'KeyA' });
  await tick();
  assert.strictEqual(hub.inputs(9002).length, 0); // 还在等第一事件延迟
  releaseFirst();
  await Promise.all([p1, p2]);
  assert.deepStrictEqual(hub.inputs(9002).map(s => s.params.type), ['keyDown', 'keyUp']);
  await gc.stop();
});

test('子窗失败隔离：一个子窗发送失败不拖垮其他，错误被记录', async () => {
  const hub = fakeHub({ failSendPorts: new Set([9002]) });
  const errors = [];
  const gc = new GroupController({ connectFn: hub.connectFn, delayRange: [0, 0],
    onError: e => errors.push(e) });
  gc.setMaster(1, 9001, { viewport: { width: 100, height: 100 } });
  gc.addFollower(2, 9002, { viewport: { width: 100, height: 100 } });
  gc.addFollower(3, 9003, { viewport: { width: 100, height: 100 } });
  await gc.start();

  const r = await gc.handleMasterEvent({ type: 'click', x: 5, y: 5 });
  assert.deepStrictEqual(r.forwarded, [3]);
  assert.strictEqual(r.failed.length, 1);
  assert.strictEqual(r.failed[0].envId, 2);
  assert.match(r.failed[0].error, /input failed 9002/);

  const st = gc.getStatus();
  const bad = st.followers.find(f => f.envId === 2);
  const good = st.followers.find(f => f.envId === 3);
  assert.strictEqual(bad.errorCount, 1);
  assert.match(bad.lastError.message, /input failed/);
  assert.strictEqual(bad.connected, false); // 断开待下个事件重连
  assert.strictEqual(good.sentCount, 1);
  assert.strictEqual(good.errorCount, 0);
  assert.strictEqual(errors.length, 1);
  assert.strictEqual(st.stats.failures, 1);

  // 下个事件好窗照常，坏窗重连后仍失败但不影响好窗
  const r2 = await gc.handleMasterEvent({ type: 'click', x: 6, y: 6 });
  assert.deepStrictEqual(r2.forwarded, [3]);
  assert.strictEqual(hub.inputs(9003).length, 4);
  await gc.stop();
});

test('子窗连接失败隔离：start 时一个连不上其余照常，全连不上启动失败', async () => {
  const hub = fakeHub({ failConnectPorts: new Set([9002]) });
  const gc = new GroupController({ connectFn: hub.connectFn, delayRange: [0, 0] });
  gc.setMaster(1, 9001);
  gc.addFollower(2, 9002);
  gc.addFollower(3, 9003);
  const st = await gc.start();
  assert.strictEqual(st.running, true);
  assert.strictEqual(st.followers.find(f => f.envId === 2).connected, false);
  assert.strictEqual(st.followers.find(f => f.envId === 3).connected, true);
  const r = await gc.handleMasterEvent({ type: 'click', x: 1, y: 1 });
  assert.deepStrictEqual(r.forwarded, [3]);
  await gc.stop();

  const hub2 = fakeHub({ failConnectPorts: new Set([9002, 9003]) });
  const gc2 = new GroupController({ connectFn: hub2.connectFn, delayRange: [0, 0] });
  gc2.setMaster(1, 9001);
  gc2.addFollower(2, 9002);
  gc2.addFollower(3, 9003);
  await assert.rejects(gc2.start(), e => e.code === 'ALL_FOLLOWERS_FAILED');
  assert.strictEqual(gc2.getStatus().running, false);
});

test('启停状态：未启动丢弃事件、start 注入捕获、binding 回传转发、stop 断开可重启', async () => {
  const hub = fakeHub();
  const gc = new GroupController({ connectFn: hub.connectFn, delayRange: [0, 0] });
  gc.setMaster(1, 9001, { viewport: { width: 1000, height: 500 } });
  gc.addFollower(2, 9002, { viewport: { width: 500, height: 250 } });

  let r = await gc.handleMasterEvent({ type: 'click', x: 1, y: 1 });
  assert.strictEqual(r.skipped, 'not_running');
  assert.strictEqual(gc.getStatus().running, false);

  const st = await gc.start();
  assert.strictEqual(st.running, true);
  assert.ok(st.startedAt);
  assert.strictEqual(st.masterEventChannel, 'binding');
  assert.deepStrictEqual([st.master.envId, st.master.connected], [1, true]);
  // 主窗注入：Runtime.enable + addBinding + 导航重注入 + evaluate 捕获脚本
  const masterSent = hub.conns.get(9001).sent;
  assert.ok(masterSent.some(s => s.method === 'Runtime.enable'));
  assert.ok(masterSent.some(s => s.method === 'Runtime.addBinding' &&
    s.params.name === BINDING_NAME));
  assert.ok(masterSent.some(s =>
    s.method === 'Page.addScriptToEvaluateOnNewDocument' &&
    s.params.source.includes('addEventListener')));
  assert.ok(masterSent.some(s => s.method === 'Runtime.evaluate'));

  // 幂等 start：不重复连接
  const callsBefore = hub.connectCalls.length;
  await gc.start();
  assert.strictEqual(hub.connectCalls.length, callsBefore);

  // 模拟主窗 binding 回传（JSON 字符串）自动镜像
  hub.conns.get(9001).emit('Runtime.bindingCalled', {
    name: BINDING_NAME,
    payload: JSON.stringify({ type: 'click', x: 200, y: 100,
      viewport: { width: 1000, height: 500 } }),
  });
  await tick();
  assert.deepStrictEqual(
    [hub.inputs(9002)[0].params.x, hub.inputs(9002)[0].params.y], [100, 50]);

  // console 兜底通道
  hub.conns.get(9001).emit('Runtime.consoleAPICalled', {
    args: [{ value: CONSOLE_PREFIX + JSON.stringify({ type: 'wheel', x: 0, y: 0, deltaY: 100 }) }],
  });
  await tick();
  assert.ok(hub.inputs(9002).some(s => s.params.type === 'mouseWheel'));

  const stopped = await gc.stop();
  assert.strictEqual(stopped.running, false);
  assert.strictEqual(stopped.master.connected, false);
  assert.strictEqual(stopped.followers[0].connected, false);
  assert.ok(hub.conns.get(9001).closed && hub.conns.get(9002).closed);
  r = await gc.handleMasterEvent({ type: 'click', x: 1, y: 1 });
  assert.strictEqual(r.skipped, 'not_running');

  // 配置保留，可重启
  await gc.start();
  r = await gc.handleMasterEvent({ type: 'click', x: 10, y: 10 });
  assert.deepStrictEqual(r.forwarded, [2]);
  await gc.stop();
  await gc.stop(); // 幂等
});

test('配置校验与增删子窗', async () => {
  const hub = fakeHub();
  const gc = new GroupController({ connectFn: hub.connectFn, delayRange: [0, 0] });
  await assert.rejects(gc.start(), e => e.code === 'NO_MASTER');
  gc.setMaster(1, 9001);
  await assert.rejects(gc.start(), e => e.code === 'NO_FOLLOWERS');
  assert.throws(() => gc.addFollower(1, 9001), e => e.code === 'FOLLOWER_IS_MASTER');
  assert.throws(() => gc.addFollower(2, 0), e => e.code === 'NO_CDP_PORT');
  gc.addFollower(2, 9002);
  assert.throws(() => gc.setMaster(2, 9002), e => e.code === 'MASTER_IS_FOLLOWER');
  gc.addFollower(3, 9003);
  assert.strictEqual(gc.removeFollower(3), true);
  assert.strictEqual(gc.removeFollower(3), false);
  assert.deepStrictEqual(gc.getStatus().followers.map(f => f.envId), [2]);
  gc.updateViewport(2, { width: 640, height: 480 });
  assert.deepStrictEqual(gc.getStatus().followers[0].viewport,
    { width: 640, height: 480 });
  assert.throws(() => gc.updateViewport(99, { width: 1, height: 1 }),
    e => e.code === 'ENV_NOT_IN_GROUP');
});

test('捕获脚本：监听 click/keydown/wheel、只转发真实操作、binding+console 双通道', () => {
  const script = injectCaptureScript();
  for (const name of ["'click'", "'keydown'", "'keyup'", "'wheel'",
    "'compositionend'", 'isTrusted', BINDING_NAME, CONSOLE_PREFIX,
    'innerWidth', 'deltaY']) {
    assert.ok(script.includes(name), `脚本应包含 ${name}`);
  }
  const gc = new GroupController({ delayRange: [0, 0] });
  assert.strictEqual(gc.injectCaptureScript(), script);
  assert.strictEqual(GroupController.captureScript(), script);
});

test('handleMasterEvent 接受 JSON 字符串，坏输入不抛错', async () => {
  const hub = fakeHub();
  const gc = new GroupController({ connectFn: hub.connectFn, delayRange: [0, 0] });
  gc.setMaster(1, 9001, { viewport: { width: 100, height: 100 } });
  gc.addFollower(2, 9002, { viewport: { width: 100, height: 100 } });
  await gc.start();
  const r = await gc.handleMasterEvent(JSON.stringify({ type: 'click', x: 3, y: 4 }));
  assert.deepStrictEqual(r.forwarded, [2]);
  assert.strictEqual((await gc.handleMasterEvent('not json')).skipped, 'bad_json');
  assert.strictEqual((await gc.handleMasterEvent(null)).skipped, 'bad_event');
  assert.strictEqual(gc.getStatus().stats.eventsDropped, 2);
  await gc.stop();
});

test('connectFn 可直接返回 send 函数（无 on 时靠外部喂事件）', async () => {
  const sent = [];
  const gc = new GroupController({
    delayRange: [0, 0],
    connectFn: async () => async (method, params) => {
      sent.push({ method, params });
      if (method === 'Page.getLayoutMetrics') {
        return { cssVisualViewport: { clientWidth: 100, clientHeight: 100 } };
      }
      return {};
    },
  });
  gc.setMaster(1, 9001);
  gc.addFollower(2, 9002);
  const st = await gc.start();
  assert.strictEqual(st.masterEventChannel, 'none');
  const r = await gc.handleMasterEvent({ type: 'click', x: 1, y: 2 });
  assert.deepStrictEqual(r.forwarded, [2]);
  assert.ok(sent.some(s => s.method === 'Input.dispatchMouseEvent'));
  await gc.stop();
});

test('工具函数：scalePoint 未知 viewport 时 1:1，normalizeModifiers 各格式', () => {
  assert.deepStrictEqual(scalePoint(10, 20, null, { width: 50, height: 50 }),
    { x: 10, y: 20, scaleX: 1, scaleY: 1 });
  assert.deepStrictEqual(
    scalePoint(10, 20, { width: 100, height: 100 }, { width: 50, height: 200 }),
    { x: 5, y: 40, scaleX: 0.5, scaleY: 2 });
  assert.strictEqual(normalizeModifiers({ modifiers: 10 }), 10);
  assert.strictEqual(normalizeModifiers({ altKey: true, shift: true }), 9);
  assert.strictEqual(normalizeModifiers({}), 0);
});

test('defaultConnect：端口无服务时抛 CDP_CONNECT_FAILED', async () => {
  await assert.rejects(defaultConnect(1, { timeoutMs: 2000 }),
    e => e.code === 'CDP_CONNECT_FAILED' || e.code === 'NO_WEBSOCKET');
});
