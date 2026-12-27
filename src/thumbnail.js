'use strict';
// 窗口缩略图墙：经 CDP Page.captureScreenshot 抓各已开环境页面缩略图。
// 纯 Node，连接走 ws-client（Electron33/Node20 可用）。单窗失败隔离，
// 返回 {envId, ok, dataUrl?, title?, url?, error?}，界面直接 <img src=dataUrl>。

const { createWebSocket } = require('./ws-client');

async function fetchJson(url, timeoutMs) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), timeoutMs);
  try {
    const res = await fetch(url, { signal: ctl.signal });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return await res.json();
  } finally { clearTimeout(timer); }
}

// 抓单个 CDP 端口的页面缩略图（jpeg，默认宽 480 按比例缩放由 CDP clip 处理）
async function captureThumbnail(port, { timeoutMs = 8000, quality = 55, maxWidth = 480 } = {}) {
  const targets = await fetchJson(`http://127.0.0.1:${port}/json`, timeoutMs);
  const pages = (Array.isArray(targets) ? targets : []).filter(t => t && t.webSocketDebuggerUrl);
  const page = pages.find(t => t.type === 'page' && /^https?:/.test(t.url || '')) ||
    pages.find(t => t.type === 'page') || pages[0];
  if (!page) throw new Error(`CDP 端口 ${port} 没有页面 target`);
  const ws = createWebSocket(page.webSocketDebuggerUrl, { timeoutMs });
  try {
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('缩略图 CDP 连接超时')), timeoutMs);
      ws.onopen = () => { clearTimeout(timer); resolve(); };
      ws.onerror = err => { clearTimeout(timer); reject(err instanceof Error ? err : new Error('缩略图 CDP 连接失败')); };
    });
    let id = 0;
    const pending = new Map();
    ws.onmessage = ev => {
      let m;
      try { m = JSON.parse(ev.data); } catch { return; }
      if (m.id && pending.has(m.id)) {
        const p = pending.get(m.id); pending.delete(m.id);
        m.error ? p.reject(new Error(JSON.stringify(m.error))) : p.resolve(m.result);
      }
    };
    const send = (method, params = {}) => new Promise((resolve, reject) => {
      const mid = ++id;
      const timer = setTimeout(() => {
        if (pending.delete(mid)) reject(new Error('CDP timeout: ' + method));
      }, timeoutMs);
      pending.set(mid, {
        resolve: v => { clearTimeout(timer); resolve(v); },
        reject: e => { clearTimeout(timer); reject(e); },
      });
      ws.send(JSON.stringify({ id: mid, method, params }));
    });
    // 先读布局拿到 viewport，按 maxWidth 比例出图，避免大图传输
    let clip;
    try {
      const r = await send('Page.getLayoutMetrics', {});
      const vp = r.cssVisualViewport || r.visualViewport || r.layoutViewport || {};
      const w = vp.clientWidth || 1280;
      const h = vp.clientHeight || 800;
      const scale = Math.min(1, maxWidth / w);
      clip = { x: 0, y: 0, width: w, height: h, scale };
    } catch { clip = undefined; }
    const shot = await send('Page.captureScreenshot', {
      format: 'jpeg', quality, ...(clip ? { clip } : {}), captureBeyondViewport: false,
    });
    if (!shot || !shot.data) throw new Error('captureScreenshot 无数据');
    return {
      title: page.title || '', url: page.url || '',
      dataUrl: `data:image/jpeg;base64,${shot.data}`,
      bytes: Math.floor(shot.data.length * 3 / 4),
    };
  } finally {
    try { ws.close(); } catch { /* 已关 */ }
  }
}

// 批量抓：items=[{envId, cdpPort}]，并发上限 concurrency，失败隔离不拖垮整墙
async function captureThumbnails(items, { concurrency = 4, ...opts } = {}) {
  const results = new Array(items.length);
  let next = 0;
  async function worker() {
    while (next < items.length) {
      const i = next++;
      const it = items[i];
      if (!it.cdpPort) {
        results[i] = { envId: it.envId, ok: false, error: '无 CDP 端口（环境未运行）' };
        continue;
      }
      try {
        const r = await captureThumbnail(it.cdpPort, opts);
        results[i] = { envId: it.envId, ok: true, ...r };
      } catch (e) {
        results[i] = { envId: it.envId, ok: false, error: e.message };
      }
    }
  }
  await Promise.all(Array.from(
    { length: Math.max(1, Math.min(concurrency, items.length || 1)) }, worker));
  return results;
}

module.exports = { captureThumbnail, captureThumbnails };
