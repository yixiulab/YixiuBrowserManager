'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { tileRects, normalizeDisplays, toPhysicalRect } = require('../src/core');
const { GroupController } = require('../src/group-control');

const overlap = (a, b) => a.x < b.x + b.width && b.x < a.x + a.width &&
  a.y < b.y + b.height && b.y < a.y + a.height;
function assertMatrix(count, displays) {
  const rects = tileRects(count, displays);
  assert.equal(rects.length, count);
  const ds = normalizeDisplays(displays);
  for (const r of rects) {
    const d = ds[r.displayIndex];
    assert.ok(r.x >= d.x && r.y >= d.y && r.x + r.width <= d.x + d.width &&
      r.y + r.height <= d.y + d.height, `rect in display ${JSON.stringify(r)}`);
    assert.ok(r.width > 0 && r.height > 0);
  }
  for (let i = 0; i < rects.length; i++)
    for (let j = i + 1; j < rects.length; j++)
      assert.ok(!overlap(rects[i], rects[j]), `no overlap ${i}/${j}`);
  return rects;
}

test('平铺矩阵：单屏 100%/125%/150% 缩放与余数全覆盖', () => {
  for (const scaleFactor of [1, 1.25, 1.5, 2]) {
    for (const count of [1, 2, 3, 4, 5, 6, 9, 12]) {
      const rects = assertMatrix(count,
        [{ workArea: { x: 0, y: 0, width: 1536, height: 816 }, scaleFactor, primary: true }]);
      for (const r of rects) {
        const p = toPhysicalRect(r);
        assert.equal(p.width, Math.round(r.width * scaleFactor));
        assert.equal(p.x, Math.round(r.x * scaleFactor));
      }
    }
  }
  // 余数摊开：1000 宽 3 列 = 334+333+333，无缝隙
  const r = tileRects(3, { width: 1000, height: 700 });
  assert.deepEqual(r.map(x => x.width).sort((a, b) => b - a), [334, 333, 333]);
  assert.equal(r.reduce((a, x) => Math.max(a, x.x + x.width), 0), 1000);
});

test('平铺矩阵：双屏左右（负坐标）/上下/异缩放分配', () => {
  const dual = [
    { workArea: { x: 0, y: 0, width: 1920, height: 1040 }, scaleFactor: 1, primary: true },
    { workArea: { x: -1536, y: 0, width: 1536, height: 816 }, scaleFactor: 1.25 },
  ];
  for (const count of [2, 4, 6, 8, 12]) {
    const rects = assertMatrix(count, dual);
    assert.ok(rects.some(r => r.displayIndex === 0));
    assert.ok(rects.some(r => r.displayIndex === 1), `count=${count} 用到副屏`);
    assert.ok(rects.filter(r => r.displayIndex === 1).every(r => r.x < 0));
  }
  const stacked = [
    { workArea: { x: 0, y: 0, width: 1920, height: 1040 }, scaleFactor: 1.5, primary: true },
    { workArea: { x: 0, y: -1080, width: 1920, height: 1040 }, scaleFactor: 1 },
  ];
  assertMatrix(6, stacked);
  // 旧入参兼容
  assert.equal(tileRects(4, { width: 1920, height: 1040 }).length, 4);
  assert.deepEqual(tileRects(0, dual), []);
});

function hub() {
  const sent = [];
  return { sent, connectFn: async (port, { role }) => ({
    send: async (method, params) => {
      sent.push({ role, method, params });
      if (method === 'Page.getLayoutMetrics') {
        return { cssVisualViewport: { clientWidth: 1000, clientHeight: 800 } };
      }
      return {};
    },
    on: () => {}, close: () => {},
  }) };
}

test('群控真人节奏默认关：零延迟、无轨迹中间点', async () => {
  const h = hub();
  const gc = new GroupController({ connectFn: h.connectFn });
  assert.deepEqual(gc.getStatus().delayRange, [0, 0]);
  assert.equal(gc.getStatus().humanRhythm.trajectory, false);
  gc.setMaster(1, 9001); gc.addFollower(2, 9002);
  await gc.start();
  h.sent.length = 0;
  await gc.handleMasterEvent({ type: 'click', x: 500, y: 400 });
  const moves = h.sent.filter(s => s.params && s.params.type === 'mouseMoved');
  assert.equal(moves.length, 0);
  await gc.stop();
});

test('群控真人节奏开：随机延迟生效+轨迹中间点落点不变', async () => {
  const h = hub();
  const sleeps = [];
  const gc = new GroupController({ connectFn: h.connectFn,
    humanRhythm: { enabled: true, randomDelay: true, trajectory: true, steps: 6 },
    randomFn: () => 0.5, sleepFn: async ms => { sleeps.push(ms); } });
  assert.deepEqual(gc.getStatus().delayRange, [80, 350]);
  gc.setMaster(1, 9001); gc.addFollower(2, 9002);
  await gc.start();
  h.sent.length = 0;
  await gc.handleMasterEvent({ type: 'click', x: 500, y: 400 });
  const moves = h.sent.filter(s => s.params && s.params.type === 'mouseMoved');
  assert.equal(moves.length, 5); // steps-1 个中间点
  const pressed = h.sent.find(s => s.params && s.params.type === 'mousePressed');
  assert.equal(pressed.params.x, 500); assert.equal(pressed.params.y, 400);
  assert.ok(sleeps.some(ms => ms >= 80 && ms <= 350), '事件随机延迟在区间内');
  await gc.stop();
});

test('群控真人节奏单开关：只开轨迹不延迟 / 只开延迟无轨迹', async () => {
  const h1 = hub();
  const gc1 = new GroupController({ connectFn: h1.connectFn,
    humanRhythm: { trajectory: true, randomDelay: false }, sleepFn: async () => {} });
  assert.deepEqual(gc1.getStatus().delayRange, [0, 0]);
  gc1.setMaster(1, 9001); gc1.addFollower(2, 9002); await gc1.start();
  h1.sent.length = 0;
  await gc1.handleMasterEvent({ type: 'click', x: 100, y: 100 });
  assert.ok(h1.sent.some(s => s.params && s.params.type === 'mouseMoved'));
  await gc1.stop();

  const h2 = hub();
  const gc2 = new GroupController({ connectFn: h2.connectFn,
    humanRhythm: { randomDelay: true, trajectory: false },
    randomFn: () => 0, sleepFn: async () => {} });
  gc2.setMaster(1, 9001); gc2.addFollower(2, 9002); await gc2.start();
  h2.sent.length = 0;
  await gc2.handleMasterEvent({ type: 'click', x: 100, y: 100 });
  assert.equal(h2.sent.filter(s => s.params && s.params.type === 'mouseMoved').length, 0);
  await gc2.stop();
});
