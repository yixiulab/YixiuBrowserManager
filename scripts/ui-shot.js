// 界面截图验证：种子数据 + 启动 Electron + 截主窗口 + 退出
// 用法: BROWSER_MANAGER_DATA=/tmp/bm-ui xvfb-run -a npx electron --no-sandbox scripts/ui-shot.js out.png
const path = require('path');
const fs = require('fs');
process.env.BROWSER_MANAGER_DATA = process.env.BROWSER_MANAGER_DATA || '/tmp/bm-ui-data';
const { EnvStore } = require('../src/core');
const store = new EnvStore(process.env.BROWSER_MANAGER_DATA);
if (store.list({}).total === 0) {
  const seed = [
    ['TK-01', 'TikTok', 'TikTok 组', { type: 'socks5', host: '104.28.10.20', port: 1080, region: '美国' }, 'logged_in'],
    ['TK-02', 'TikTok', 'TikTok 组', { type: 'http', host: '172.59.30.40', port: 8080, region: '美国' }, 'stopped'],
    ['YT-01', 'YouTube', 'YouTube 组', null, 'logged_in'],
    ['FB-01', 'Facebook', 'Facebook 组', { type: 'socks5', host: '98.116.50.60', port: 1080, region: '美国' }, 'needs_verify'],
    ['IG-01', 'Instagram', 'Facebook 组', null, 'healing'],
  ];
  for (const [name, platform, group, proxy, status] of seed) {
    const e = store.create({ name, platform, group, proxy });
    store.setStatus(e.id, status);
  }
}
require('../src/main.js');
const { app, BrowserWindow } = require('electron');
app.whenReady().then(async () => {
  await new Promise(r => setTimeout(r, 3500));
  const win = BrowserWindow.getAllWindows()[0];
  const img = await win.webContents.capturePage();
  const outArg = process.argv.find(a => a.endsWith('.png'));
  const out = outArg || path.join(__dirname, '..', 'ui-shot.png');
  fs.writeFileSync(out, img.toPNG());
  console.log('UI_SHOT_SAVED', out);
  app.quit();
});
