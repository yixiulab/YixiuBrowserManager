// v0.3.0 界面截图：同步中心 + 设置页（英文三语验证）
const path = require('path'); const fs = require('fs');
process.env.BROWSER_MANAGER_DATA = process.env.BROWSER_MANAGER_DATA || '/tmp/bm-ui3-data';
process.env.BROWSER_MANAGER_HOST_ID = 'PC-2';
process.env.BROWSER_MANAGER_HOST_NAME = '二号机';
const { EnvStore } = require('../src/core');
const store = new EnvStore(process.env.BROWSER_MANAGER_DATA,
  { hostId: 'PC-2', hostName: '二号机' });
if (store.list({}).total === 0) {
  const seed = [
    ['TK-01', 'TikTok', 'TikTok 组', { type: 'socks5', host: '104.28.10.20', port: 1080, region: '美国', username: 'u', password: 'p' }, 'logged_in', { vaultEntryId: '8', syncOrigins: ['https://www.tiktok.com'] }],
    ['YT-01', 'YouTube', 'YouTube 组', null, 'healing', { vaultEntryId: '2', syncOrigins: ['https://www.youtube.com'] }],
    ['FB-01', 'Facebook', 'Facebook 组', { type: 'http', host: '98.116.50.60', port: 8080, region: '英国' }, 'needs_verify', {}],
  ];
  for (const [name, platform, group, proxy, status, extra] of seed) {
    const e = store.create({ name, platform, group, proxy, ...extra });
    store.setStatus(e.id, status);
  }
  store.setSettings({ language: 'zh' });
}
require('../src/main.js');
const { app, BrowserWindow } = require('electron');
app.whenReady().then(async () => {
  await new Promise(r => setTimeout(r, 3000));
  const win = BrowserWindow.getAllWindows()[0];
  const out1 = process.argv.find(a => a.endsWith('-sync.png')) ||
    path.join(__dirname, '..', 'ui-shot3-sync.png');
  await win.webContents.executeJavaScript(`document.querySelector('#navSync').click()`);
  await new Promise(r => setTimeout(r, 1500));
  fs.writeFileSync(out1, (await win.webContents.capturePage()).toPNG());
  console.log('UI_SHOT_SAVED', out1);
  await win.webContents.executeJavaScript(
    `document.querySelector('#navSettings').click(); applyLang('en')`);
  await new Promise(r => setTimeout(r, 1200));
  const out2 = out1.replace('-sync.png', '-settings-en.png');
  fs.writeFileSync(out2, (await win.webContents.capturePage()).toPNG());
  console.log('UI_SHOT_SAVED', out2);
  app.quit();
});
