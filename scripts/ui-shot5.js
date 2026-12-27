// v0.5.0 界面实机截图：启动 2 环境 -> 窗口页点群控 -> 缩略图墙 -> 截图
// 用法（Electron）: electron scripts/ui-shot5.js <out.png>，只开 data: 页
const path = require('path'); const fs = require('fs');
process.env.BROWSER_MANAGER_DATA = process.env.BROWSER_MANAGER_DATA || '/tmp/bm050-ui-data';
const { EnvStore } = require('../src/core');
const store = new EnvStore(process.env.BROWSER_MANAGER_DATA,
  { hostId: 'PC-2', hostName: '二号机' });
const logFile = path.join(__dirname, '..', 'shot5-progress.log');
const log = m => { console.log(m); try { fs.appendFileSync(logFile, m + '\n'); } catch {} };
log('START ids-prep');
const page = 'data:text/html,' + encodeURIComponent(
  '<title>BM v0.5.0</title><body style="background:#123a6d;color:#fff;font-family:sans-serif">' +
  '<h1>BrowserManager v0.5.0</h1><button style="width:220px;height:80px">0</button></body>');
let ids = store.list({ pageSize: 500 }).rows.map(r => r.id);
if (ids.length < 2) {
  ids = [
    store.create({ name: 'TK-01', platform: 'TikTok', startUrl: page }).id,
    store.create({ name: 'YT-01', platform: 'YouTube', startUrl: page }).id,
  ];
} else {
  for (const id of ids.slice(0, 2)) store.update(id, { startUrl: page });
  ids = ids.slice(0, 2);
}
require('../src/main.js');
const { app, BrowserWindow } = require('electron');
app.whenReady().then(async () => {
  await new Promise(r => setTimeout(r, 2500));
  log('READY windows=' + BrowserWindow.getAllWindows().length);
  const win = BrowserWindow.getAllWindows()[0];
  const js = s => win.webContents.executeJavaScript(s);
  // 经界面 API 启动两环境（与点按钮同 IPC 路径）
  const launched = await js(`(async () => {
    const a = await window.api.launch(${ids[0]}, true);
    const b = await window.api.launch(${ids[1]}, true);
    return [a.ok, b.ok];
  })()`);
  log('LAUNCHED ' + JSON.stringify(launched));
  await new Promise(r => setTimeout(r, 4000));
  await js(`document.querySelector('#navWin').click()`);
  await new Promise(r => setTimeout(r, 1200));
  await js(`document.querySelector('#btnGroupStart').click()`);
  await new Promise(r => setTimeout(r, 2500));
  const groupState = await js(`document.querySelector('#groupState').textContent`);
  log('GROUP_STATE ' + groupState);
  await js(`document.querySelector('#btnThumbWall').click()`);
  for (let i=0;i<24;i++){ await new Promise(r=>setTimeout(r,1000)); const n=await js(`document.querySelectorAll('#thumbWall .thumb-card').length`); if(n>0) break; }
  const thumbs = await js(`document.querySelectorAll('#thumbWall .thumb-card img').length`);
  log('THUMB_IMGS ' + thumbs + ' wall=' + (await js(`document.querySelector('#thumbWall').innerHTML.slice(0,300)`)));
  const out = process.argv.find(a => a.endsWith('.png')) ||
    path.join(__dirname, '..', 'ui-shot5-thumbwall.png');
  fs.writeFileSync(out, (await win.webContents.capturePage()).toPNG());
  log('UI_SHOT_SAVED ' + out);
  await js(`(async () => {
    await window.api.groupStop();
    await window.api.batchStop([${ids[0]}, ${ids[1]}]);
  })()`);
  await new Promise(r => setTimeout(r, 1500));
  app.quit();
});
