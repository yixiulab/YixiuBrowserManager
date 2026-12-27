// 第二阶段界面截图：种子含非主宿主机环境，勾选显示底部批量条，打开右侧抽屉
const path = require('path'); const fs = require('fs');
process.env.BROWSER_MANAGER_DATA = process.env.BROWSER_MANAGER_DATA || '/tmp/bm-ui2-data';
process.env.BROWSER_MANAGER_HOST_ID = 'PC-2';
process.env.BROWSER_MANAGER_HOST_NAME = '二号机';
const { EnvStore } = require('../src/core');
const store = new EnvStore(process.env.BROWSER_MANAGER_DATA,
  { hostId: 'PC-2', hostName: '二号机' });
if (store.list({}).total === 0) {
  const seed = [
    ['TK-01', 'TikTok', 'TikTok 组', { type: 'socks5', host: '104.28.10.20', port: 1080, region: '美国' }, 'logged_in', {}],
    ['TK-02', 'TikTok', 'TikTok 组', { type: 'http', host: '172.59.30.40', port: 8080, region: '美国' }, 'running', {}],
    ['YT-01', 'YouTube', 'YouTube 组', null, 'logged_in',
      { homeHostId: 'PC-1', homeHostName: '一号机' }],
    ['FB-01', 'Facebook', 'Facebook 组', { type: 'socks5', host: '98.116.50.60', port: 1080, region: '英国' }, 'needs_verify', {}],
  ];
  for (const [name, platform, group, proxy, status, extra] of seed) {
    const e = store.create({ name, platform, group, proxy, ...extra });
    store.setStatus(e.id, status);
  }
  store.importProxies('socks5://u:p@1.2.3.4:1080\n5.6.7.8:8080|美国');
}
require('../src/main.js');
const { app, BrowserWindow } = require('electron');
app.whenReady().then(async () => {
  await new Promise(r => setTimeout(r, 3000));
  const win = BrowserWindow.getAllWindows()[0];
  await win.webContents.executeJavaScript(`
    document.querySelectorAll('.rowCheck')[0].click();
    document.querySelectorAll('.rowCheck')[1].click();
  `);
  await new Promise(r => setTimeout(r, 1200));
  const out1 = process.argv.find(a => a.endsWith('-batch.png')) ||
    path.join(__dirname, '..', 'ui-shot2-batch.png');
  fs.writeFileSync(out1, (await win.webContents.capturePage()).toPNG());
  console.log('UI_SHOT_SAVED', out1);
  await win.webContents.executeJavaScript(
    `document.querySelector('[data-act="edit"]').click()`);
  await new Promise(r => setTimeout(r, 1200));
  const out2 = out1.replace('-batch.png', '-drawer.png');
  fs.writeFileSync(out2, (await win.webContents.capturePage()).toPNG());
  console.log('UI_SHOT_SAVED', out2);
  app.quit();
});
