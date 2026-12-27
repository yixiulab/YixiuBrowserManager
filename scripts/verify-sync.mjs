#!/usr/bin/env node
// 跨机同步+自愈实机验证（合成数据，不登录任何账号）：
// 起两个 CfT Profile（模拟一号/二号机环境）→ A 种合成 cookie+localStorage(example.com)
// → 导出加密包入 SyncStore → 租约锁冲突验证 → 注入 B → 验 cookie 名与 LS 值
// → 回滚旧版 → 自愈状态机合成巡检。用法：
//   CHROME_PATH=<chrome.exe> node scripts/verify-sync.mjs [workDir]
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { SyncStore, exportSession, importSession, CDP } = require('../src/sync-core.js');
const { HealController } = require('../src/heal.js');
const { findChrome } = require('../src/core.js');

const work = process.argv[2] || fs.mkdtempSync(path.join(process.env.TEMP || '/tmp', 'bm-verify-sync-'));
const chrome = findChrome();
if (!chrome) { console.error('FAIL no chrome'); process.exit(1); }
const sleep = ms => new Promise(r => setTimeout(r, ms));
const procs = [];
async function launch(profile, port) {
  fs.mkdirSync(profile, { recursive: true });
  const p = spawn(chrome, [`--user-data-dir=${profile}`, `--remote-debugging-port=${port}`,
    '--no-first-run', '--no-default-browser-check', '--headless=new', 'about:blank'],
    { stdio: 'ignore' });
  procs.push(p);
  for (let i = 0; i < 40; i++) {
    try { const r = await fetch(`http://127.0.0.1:${port}/json/version`); if (r.ok) return; } catch {}
    await sleep(500);
  }
  throw new Error('chrome CDP not up on ' + port);
}
const results = {};
try {
  await launch(path.join(work, 'profile-a'), 9341);
  await launch(path.join(work, 'profile-b'), 9342);
  // A 种合成数据
  const cdp = await CDP.connect(9341);
  await cdp.send('Storage.setCookies', { cookies: [
    { name: 'bm_probe', value: 'synthetic-ok', domain: '.example.com', path: '/', secure: true }] });
  const { targetId } = await cdp.send('Target.createTarget', { url: 'https://example.com/' });
  const { sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: true });
  await sleep(3000);
  await cdp.send('Runtime.evaluate', { expression:
    "localStorage.setItem('bm_probe','synthetic-ls'); 'seeded'", returnByValue: true }, sessionId);
  cdp.close();

  const payload = await exportSession(9341, ['https://example.com']);
  results.exportedCookies = payload.cookies.map(c => c.name);
  results.exportedLs = payload.localStorage['https://example.com'];

  const storeA = new SyncStore(path.join(work, 'sync'), { hostId: 'host-a' });
  const storeB = new SyncStore(path.join(work, 'sync'), { hostId: 'host-b' });
  const lease = storeA.acquireLease(1);
  try { storeB.acquireLease(1); results.leaseConflict = false; }
  catch (e) { results.leaseConflict = e.code === 'LEASE_HELD'; }
  storeA.push(1, payload, 'verify-passphrase');
  storeA.push(1, { ...payload, cookies: [] }, 'verify-passphrase'); // v2 空包
  storeA.rollback(1, 1);
  const pulled = storeB.pull(1, 'verify-passphrase');
  results.pulledVersion = pulled.version;
  const imp = await importSession(9342, pulled.payload);
  results.import = imp;

  const check = await exportSession(9342, ['https://example.com']);
  results.bCookies = check.cookies.map(c => c.name);
  results.bLs = check.localStorage['https://example.com'];
  storeA.releaseLease(1, lease.fencingToken);

  // 自愈合成巡检：掉线→重登→健康
  let loggedIn = false;
  const heal = new HealController({
    check: async () => loggedIn ? 'healthy' : 'logged_out',
    relogin: async () => { loggedIn = true; return { ok: true }; },
  });
  results.heal = await heal.patrol({ id: 1 });

  const pass = results.exportedCookies.includes('bm_probe') &&
    results.leaseConflict && results.pulledVersion === 1 &&
    imp.imported >= 1 && results.bCookies.includes('bm_probe') &&
    results.bLs && results.bLs.bm_probe === 'synthetic-ls' &&
    results.heal.state === 'ONLINE_HEALTHY';
  console.log(JSON.stringify(results, null, 1));
  console.log(pass ? 'VERIFY-SYNC PASS' : 'VERIFY-SYNC FAIL');
  process.exitCode = pass ? 0 : 1;
} finally {
  for (const p of procs) { try { p.kill(); } catch {} }
}
