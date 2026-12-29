'use strict';
const path = require('path');
const fs = require('fs');
const { app, BrowserWindow, ipcMain, screen, safeStorage, Notification } = require('electron');
const { EnvStore, BrowserManager, probeProxy } = require('./core');
const { SyncHealService } = require('./sync-heal-service');
const { makeSafeStorageCipher } = require('./secret-store');
const cft = require('./cft-manager');
const syncTarget = require('./sync-target');
const updater = require('./updater');
const { GroupController } = require('./group-control');
const { spawn, execFile } = require('child_process');
const { captureThumbnails } = require('./thumbnail');

let store, manager, win, syncHeal, dataDir, groupCtl = null;
let syncPassphrase = '';

function passphraseFile() { return path.join(dataDir, 'sync-passphrase.bin'); }
function loadPassphrase() {
  try {
    const buf = fs.readFileSync(passphraseFile());
    syncPassphrase = safeStorage.isEncryptionAvailable()
      ? safeStorage.decryptString(buf) : '';
  } catch { syncPassphrase = ''; }
}
function savePassphrase(pw) {
  syncPassphrase = pw || '';
  if (!syncPassphrase) { fs.rmSync(passphraseFile(), { force: true }); return; }
  if (!safeStorage.isEncryptionAvailable()) {
    throw new Error('系统加密存储不可用，口令仅本次运行有效，未落盘');
  }
  fs.writeFileSync(passphraseFile(), safeStorage.encryptString(syncPassphrase),
    { mode: 0o600 });
}
function publicEnv(e) {
  const { proxy, ...rest } = e;
  return { ...rest, isHome: store.isHome(e),
    proxy: proxy ? { ...proxy, password: proxy.password ? '***' : '' } : null,
    running: manager ? manager.isRunning(e.id) : false,
    healState: syncHeal ? syncHeal.healState(e.id).state : 'IDLE' };
}
const pubProxy = p => ({ ...p, password: p.password ? '***' : '' });
const wrap = fn => async (_e, ...args) => {
  try { return { ok: true, data: await fn(...args) }; }
  catch (err) { return { ok: false, code: err.code || null, error: err.message }; }
};
function makeSyncHeal() {
  const settings = store.getSettings();
  return new SyncHealService({
    store,
    syncDir: settings.syncDir || path.join(dataDir, 'sync'),
    hostId: store.hostId,
    passphraseProvider: () => syncPassphrase,
    runner: settings.runnerCommand
      ? { command: settings.runnerCommand, args: settings.runnerArgs } : null,
    cdpPortFor: env => manager.cdpPortFor(env.id),
    notify: (env, state, detail) => {
      if (Notification.isSupported()) {
        new Notification({ title: `指纹浏览器管家：${env.name} 需真人处理`,
          body: detail || state }).show();
      }
      if (win && !win.isDestroyed()) {
        win.webContents.send('heal:alert',
          { envId: env.id, name: env.name, state, detail });
      }
    },
  });
}

// Windows 桌面快捷方式自愈：指向当前 exe + 包内彩色 icon.ico，清旧名快捷方式。失败不挡启动。
function ensureDesktopShortcut() {
  if (process.platform !== 'win32' || !app.isPackaged) return;
  const exe = app.getPath('exe');
  const dir = path.dirname(exe);
  const ico = path.join(dir, 'icon.ico');
  const ps = [
    "$desktop=[Environment]::GetFolderPath('Desktop')",
    "$ws=New-Object -ComObject WScript.Shell",
    `$lnk=$ws.CreateShortcut((Join-Path $desktop '指纹浏览器管家.lnk'))`,
    `$lnk.TargetPath='${exe.replace(/'/g, "''")}'`,
    `$lnk.WorkingDirectory='${dir.replace(/'/g, "''")}'`,
    fs.existsSync(ico) ? `$lnk.IconLocation='${ico.replace(/'/g, "''")},0'` : '',
    "$lnk.Description='指纹浏览器管家'",
    '$lnk.Save()',
    "Remove-Item -LiteralPath (Join-Path $desktop '浏览器管家.lnk') -Force -ErrorAction SilentlyContinue",
  ].filter(Boolean).join('; ');
  const encoded = Buffer.from(ps, 'utf16le').toString('base64');
  execFile('powershell.exe', ['-NoProfile', '-EncodedCommand', encoded],
    { windowsHide: true, timeout: 20000 }, () => {});
}

function createWindow() {
  win = new BrowserWindow({
    width: 1400, height: 880, minWidth: 1000, minHeight: 640,
    backgroundColor: '#0f1420', title: '指纹浏览器管家',
    icon: path.join(__dirname, '..', 'build', 'icon.png'),
    webPreferences: { preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true, nodeIntegration: false },
  });
  win.setMenuBarVisibility(false);
  win.loadFile(path.join(__dirname, '..', 'renderer', 'index.html'));
}
app.whenReady().then(() => {
  // 便携模式：exe 旁有 data 目录则数据自包含（固定目录试用/搬家方便）
  const portableData = path.join(path.dirname(app.getPath('exe')), 'data');
  dataDir = process.env.BROWSER_MANAGER_DATA ||
    (fs.existsSync(portableData) ? portableData
      : path.join(app.getPath('userData'), 'data'));
  store = new EnvStore(dataDir, { cipher: makeSafeStorageCipher(safeStorage) });
  const cftInstalled = cft.checkInstalled({ dataDir });
  manager = new BrowserManager(store, { chromePath: process.env.CHROME_PATH ||
    (cftInstalled.installed ? cftInstalled.executablePath : undefined) });
  loadPassphrase();
  syncHeal = makeSyncHeal();
  ensureDesktopShortcut();
  ipcMain.handle('env:list', (_e, opts) => {
    const r = store.list(opts || {});
    return { ...r, rows: r.rows.map(publicEnv), stats: store.stats(), groups: store.groups() };
  });
  ipcMain.handle('env:create', (_e, input) => publicEnv(store.create(input)));
  ipcMain.handle('env:update', (_e, id, patch) => publicEnv(store.update(id, patch)));
  ipcMain.handle('env:copy', (_e, id) => publicEnv(store.copy(id)));
  ipcMain.handle('env:remove', async (_e, id) => { await manager.stop(id); return store.remove(id); });
  ipcMain.handle('env:launch', async (_e, id, force) => {
    try {
      const r = await manager.launch(id, { force: !!force });
      return { ok: true, pid: r.pid, env: publicEnv(r.env) };
    } catch (err) {
      if (err.code === 'NON_HOME_HOST') return { ok: false, code: err.code, error: err.message };
      throw err;
    }
  });
  ipcMain.handle('env:stop', async (_e, id) => ({ ok: await manager.stop(id) }));
  const displaysPayload = () => {
    const primary = screen.getPrimaryDisplay();
    return screen.getAllDisplays()
      .sort((a, b) => (b.id === primary.id) - (a.id === primary.id))
      .map(d => ({ workArea: d.workArea, scaleFactor: d.scaleFactor,
        primary: d.id === primary.id }));
  };
  ipcMain.handle('env:batchLaunch', async (_e, ids, tile, force) => {
    const rs = await manager.batchLaunch(ids,
      { tile: !!tile, screen: displaysPayload(), force: !!force, staggerMs: 800 });
    return rs.map(r => ({ id: r.id, ok: r.ok, error: r.error || null,
      code: r.code || null, pid: r.pid || null }));
  });
  ipcMain.handle('env:batchStop', (_e, ids) => manager.batchStop(ids));
  ipcMain.handle('proxy:probe', (_e, proxy) => probeProxy(proxy && proxy.proxyId ? store.resolveProxyInput(proxy) : proxy));
  ipcMain.handle('proxy:exitCheck', wrap(async proxy => {
    const { dualSourceExitCheck } = require('./proxy-bridge');
    return dualSourceExitCheck(proxy);
  }));
  ipcMain.handle('proxy:list', () => store.proxies().map(pubProxy));
  ipcMain.handle('proxy:add', (_e, input) => pubProxy(store.addProxy(input)));
  ipcMain.handle('proxy:remove', (_e, id) => store.removeProxy(id));
  ipcMain.handle('proxy:import', (_e, text) => store.importProxies(text));
  ipcMain.handle('win:list', () => manager.openWindows());
  ipcMain.handle('win:tile', () => manager.tileOpen(displaysPayload()));
  ipcMain.handle('win:focus', (_e, id) => manager.focusWindow(id));
  ipcMain.handle('host:info', () => ({ hostId: store.hostId, hostName: store.hostName }));
  ipcMain.handle('proxy:check', async (_e, id) => pubProxy(await store.checkProxy(id)));
  ipcMain.handle('settings:get', () => ({
    ...store.getSettings(), hasPassphrase: !!syncPassphrase,
    syncDirEffective: syncHeal.getSettings().syncDir,
  }));
  ipcMain.handle('settings:set', wrap(async patch => {
    const { syncPassphrase: pw, ...rest } = patch || {};
    const s = store.setSettings(rest);
    syncHeal = makeSyncHeal(); // 同步目录/runner 变更即时生效
    if (pw !== undefined) savePassphrase(pw);
    return { ...s, hasPassphrase: !!syncPassphrase };
  }));
  ipcMain.handle('sync:status', wrap(id => syncHeal.syncStatus(id)));
  ipcMain.handle('sync:push', wrap(id => syncHeal.push(id)));
  ipcMain.handle('sync:pull', wrap((id, opts) => syncHeal.pull(id, opts || {})));
  ipcMain.handle('sync:rollback', wrap((id, version) => syncHeal.rollback(id, version)));
  ipcMain.handle('sync:lease', wrap(id => syncHeal.leaseStatus(id)));
  ipcMain.handle('sync:forceTakeover', wrap(id => syncHeal.forceTakeover(id)));
  ipcMain.handle('heal:patrol', wrap(id => {
    const env = store.get(id);
    if (env && env.autoHeal === false) {
      const err = new Error('该环境已关闭自动自愈'); err.code = 'AUTO_HEAL_OFF';
      throw err;
    }
    return syncHeal.patrol(id);
  }));
  ipcMain.handle('heal:state', (_e, id) => syncHeal.healState(id));

  // ---- 第四阶段：CfT托管 / 同步目标 / 更新 / 群控 ----
  ipcMain.handle('cft:status', () => ({ version: cft.CFT_VERSION,
    ...cft.checkInstalled({ dataDir }) }));
  ipcMain.handle('cft:ensure', wrap(async () => {
    const r = await cft.ensureChromeForTesting({ dataDir });
    if (r.installed) manager.chromePath = r.executablePath;
    return r;
  }));
  ipcMain.handle('syncTarget:presets', () => syncTarget.getPresets());
  ipcMain.handle('syncTarget:test', wrap(cfg =>
    syncTarget.testConnectivity(cfg, { dataDir })));
  ipcMain.handle('syncTarget:apply', wrap(async cfg => {
    const v = syncTarget.validateTarget(cfg);
    if (!v.ok) throw new Error(v.errors.map(e => e.message).join('；'));
    const dir = cfg.type === 'vps-sftp' ? '' :
      syncTarget.resolveSyncDir(v.normalized, dataDir).dir;
    const st = store.setSettings({ syncDir: dir, syncTargetType: cfg.type });
    syncHeal = makeSyncHeal();
    return { ...st, syncDirEffective: syncHeal.getSettings().syncDir,
      note: cfg.type === 'vps-sftp'
        ? 'SFTP 目标已记录；同步目录需先把 VPS 目录挂载/同步到本机路径再填入' : '' };
  }));
  ipcMain.handle('app:version', wrap(() => app.getVersion()));
  ipcMain.handle('app:dataDir', wrap(() => dataDir));
  ipcMain.handle('app:openDataDir', wrap(async () => {
    const { shell } = require('electron');
    const err = await shell.openPath(dataDir);
    if (err) throw new Error(err);
    return dataDir;
  }));
  ipcMain.handle('update:check', wrap(() =>
    updater.checkGithubRelease(store.getSettings().updateRepo || 'yixiulab/YixiuBrowserManager', app.getVersion())));
  // 一键自动更新：查新版 -> 下载 Release 包 -> SHA256 校验 -> staging -> 替换脚本自动跑 -> 退出重启
  let updateApplying = false;
  ipcMain.handle('update:applyOnline', wrap(async () => {
    if (updateApplying) throw new Error('更新正在进行，请等它自动重启，不要重复点');
    updateApplying = true;
    try { return await applyOnlineUpdate(); }
    finally { updateApplying = false; }
  }));
  async function applyOnlineUpdate() {
    const progress = (stage, percent) => {
      if (win && !win.isDestroyed()) win.webContents.send('update:progress', { stage, percent });
    };
    progress('checking');
    const check = await updater.checkGithubRelease(
      store.getSettings().updateRepo || 'yixiulab/YixiuBrowserManager', app.getVersion());
    if (!check.ok) throw new Error(check.error || '检查更新失败');
    if (!check.updateAvailable) return { upToDate: true, version: app.getVersion() };
    progress('downloading', 0);
    const dl = await updater.downloadReleaseUpdate(check, path.join(dataDir, 'update-download'), {
      onProgress: p => progress('downloading', p.percent),
    });
    progress('staging');
    const applied = await updater.applyLocalUpdate(dl.zipPath, {
      currentVersion: app.getVersion(),
      expectedVersion: dl.version,
      installDir: path.dirname(app.getPath('exe')),
    });
    if (!applied.ok) throw new Error(applied.error || '更新包准备失败');
    progress('restarting');
    if (process.platform === 'win32') {
      spawn('powershell.exe',
        ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-WindowStyle', 'Hidden', '-File', applied.scriptPath],
        { detached: true, stdio: 'ignore', windowsHide: true }).unref();
    } else {
      spawn('sh', [applied.scriptPath], { detached: true, stdio: 'ignore' }).unref();
    }
    setTimeout(() => app.exit(0), 800); // exit 强制退出，quit 可能被子进程挂住导致替换脚本等不到
    return { applying: true, version: dl.version };
  }
  ipcMain.handle('update:importLocal', wrap(async pkgPath => {
    const { dialog } = require('electron');
    let target = pkgPath;
    if (!target) {
      const r = await dialog.showOpenDialog(win, { title: '选择更新包 zip',
        filters: [{ name: 'zip', extensions: ['zip'] }], properties: ['openFile'] });
      if (r.canceled || !r.filePaths.length) return { canceled: true };
      target = r.filePaths[0];
    }
    return updater.applyLocalUpdate(target, {
      currentVersion: app.getVersion(),
      installDir: path.dirname(app.getPath('exe')) });
  }));
  ipcMain.handle('group:start', wrap(async (masterId, followerIds, rhythm) => {
    const mp = manager.cdpPortFor(masterId);
    if (!mp) throw new Error('主窗未运行或无 CDP 端口，先启动主窗环境');
    groupCtl = new GroupController({ humanRhythm: rhythm || {} }); // 真人节奏默认关，界面开关传入
    groupCtl.setMaster(masterId, mp);
    for (const id of followerIds || []) {
      const port = manager.cdpPortFor(id);
      if (!port) throw new Error(`子窗环境 ${id} 未运行或无 CDP 端口`);
      groupCtl.addFollower(id, port);
    }
    return groupCtl.start();
  }));
  ipcMain.handle('group:stop', wrap(async () =>
    groupCtl ? groupCtl.stop() : { running: false }));
  ipcMain.handle('group:status', () =>
    groupCtl ? groupCtl.getStatus() : { running: false });
  // ---- 第五阶段：窗口缩略图墙 ----
  ipcMain.handle('win:thumbnails', wrap(async () => {
    const wins = manager.openWindows();
    const shots = await captureThumbnails(
      wins.map(w => ({ envId: w.id, cdpPort: manager.cdpPortFor(w.id) })));
    const byId = new Map(shots.map(s => [s.envId, s]));
    return wins.map(w => ({ ...w, shot: byId.get(w.id) || { ok: false, error: '无截图' } }));
  }));
  createWindow();
  app.on('activate', () => { if (BrowserWindow.getAllWindows().length === 0) createWindow(); });
});
app.on('window-all-closed', () => { if (process.platform !== 'darwin') app.quit(); });
