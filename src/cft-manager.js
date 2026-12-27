'use strict';
// Chrome for Testing（CfT）托管下载：锁定版本、校验、解压、已装检测。
// 纯 Node，无 Electron 依赖；网络与解压执行均可注入，便于单测（不真下大文件）。
//
// 锁定版本 CFT_VERSION 与双机现用一致（159.0.8154.112）。
// 下载 URL 用官方 chrome-for-testing-public GCS 模式：
//   https://storage.googleapis.com/chrome-for-testing-public/<ver>/<platform>/chrome-<platform>.zip
// 2026-12-28 真下载验证：linux64 全量下载+解压+`--version` 输出
// "Google Chrome for Testing 159.0.8154.112"，win64 zip 全量下载算 SHA。
// 两平台 SHA256 已固化在 CFT_SHA256，下载默认强制校验（防投毒/截断）。
//
// 落盘布局（dataDir 由调用方传入，如 EnvStore.dataDir）：
//   <dataDir>/cft/<ver>/chrome-<platform>/...        解压后的浏览器
//   <dataDir>/cft/<ver>/chrome-<platform>.zip.sha256 首次下载记录的 SHA256，
//                                                    后续下载与之比对
//   <dataDir>/cft/<ver>/install.json                 {version, platform, sha256,
//                                                    executable, installedAt}
// zip 本身解压后删除；下载/解压失败清理残件且不破坏已有可用安装
// （先解压到暂存目录、验证可执行文件存在，再换入正式位置）。
//
// SHA256 策略：expectedSha256 参数优先；未给则用同目录 .sha256 记录比对；
// 两者皆无（首次下载）则记录本次哈希。显式传入 expectedSha256 且校验通过时
// 更新记录。哈希不符抛 CFT_SHA256_MISMATCH 并清理下载残件。

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const https = require('https');
const http = require('http');
const { execFile } = require('child_process');

const CFT_VERSION = '159.0.8154.112';
const CFT_BASE_URL = 'https://storage.googleapis.com/chrome-for-testing-public';
// 2026-12-28 真下载实测固化（linux64 209,036,698B / win64 218,390,088B）
const CFT_SHA256 = {
  linux64: '6b10f4a9d82f26bff4c2ad4884f3ff955245de7cd8c9ec0745eee485fdd2f4eb',
  win64: '15213afbf51b58d415731ad42d53fac7e2151b534c4325c2b14c5899e9ca9f31',
};

// process.platform/arch -> CfT platform 名。CfT 无 linux-arm64 构建，直接报错。
function platformFor(platform = process.platform, arch = process.arch) {
  if (platform === 'win32') return 'win64';
  if (platform === 'linux' && arch === 'x64') return 'linux64';
  if (platform === 'darwin' && arch === 'arm64') return 'mac-arm64';
  if (platform === 'darwin' && arch === 'x64') return 'mac-x64';
  const e = new Error(`Chrome for Testing 不支持此平台: ${platform}/${arch}`);
  e.code = 'CFT_UNSUPPORTED_PLATFORM';
  throw e;
}

function downloadUrl(version = CFT_VERSION, platform = platformFor(), baseUrl = CFT_BASE_URL) {
  return `${String(baseUrl).replace(/\/$/, '')}/${version}/${platform}/chrome-${platform}.zip`;
}

function installDirFor(dataDir, version = CFT_VERSION) {
  return path.join(dataDir, 'cft', version);
}

// 解压后可执行文件相对 installDir 的路径（CfT zip 内顶层目录 chrome-<platform>/）。
function executableRelPath(platform) {
  switch (platform) {
    case 'win64': return path.join('chrome-win64', 'chrome.exe');
    case 'linux64': return path.join('chrome-linux64', 'chrome');
    case 'mac-arm64':
      return path.join('chrome-mac-arm64', 'Google Chrome for Testing.app',
        'Contents', 'MacOS', 'Google Chrome for Testing');
    case 'mac-x64':
      return path.join('chrome-mac-x64', 'Google Chrome for Testing.app',
        'Contents', 'MacOS', 'Google Chrome for Testing');
    default: {
      const e = new Error(`未知 CfT 平台: ${platform}`);
      e.code = 'CFT_UNSUPPORTED_PLATFORM';
      throw e;
    }
  }
}

function executablePathFor(dataDir, version = CFT_VERSION, platform = platformFor()) {
  return path.join(installDirFor(dataDir, version), executableRelPath(platform));
}

function sha256File(file) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const rs = fs.createReadStream(file);
    rs.on('data', chunk => hash.update(chunk));
    rs.on('error', reject);
    rs.on('end', () => resolve(hash.digest('hex')));
  });
}

// 默认下载器：http/https，跟随重定向（上限 5），流式写盘，回报进度。
// 注入形态 downloadImpl(url, destPath, { onProgress }) -> Promise<void>，
// 负责把完整文件写到 destPath；失败抛错（残件由调用方清理）。
function defaultDownload(url, destPath, { onProgress, timeoutMs = 10 * 60 * 1000 } = {}, redirects = 0) {
  return new Promise((resolve, reject) => {
    const lib = url.startsWith('http://') ? http : https;
    const req = lib.get(url, res => {
      if ([301, 302, 303, 307, 308].includes(res.statusCode) && res.headers.location) {
        res.resume();
        if (redirects >= 5) return reject(new Error(`下载重定向过多: ${url}`));
        const next = new URL(res.headers.location, url).toString();
        return resolve(defaultDownload(next, destPath, { onProgress, timeoutMs }, redirects + 1));
      }
      if (res.statusCode !== 200) {
        res.resume();
        const e = new Error(`下载失败 HTTP ${res.statusCode}: ${url}`);
        e.code = 'CFT_DOWNLOAD_FAILED';
        e.statusCode = res.statusCode;
        return reject(e);
      }
      const total = Number(res.headers['content-length']) || 0;
      let done = 0;
      const ws = fs.createWriteStream(destPath);
      res.on('data', chunk => {
        done += chunk.length;
        if (onProgress) { try { onProgress({ downloadedBytes: done, totalBytes: total }); } catch {} }
      });
      res.pipe(ws);
      ws.on('finish', () => ws.close(() => resolve()));
      ws.on('error', reject);
      res.on('error', reject);
    });
    req.setTimeout(timeoutMs, () => req.destroy(new Error(`下载超时: ${url}`)));
    req.on('error', reject);
  });
}

function defaultExec(cmd, args) {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { windowsHide: true, maxBuffer: 16 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) { err.stdout = stdout; err.stderr = stderr; reject(err); }
      else resolve({ stdout, stderr });
    });
  });
}

// 解压 zip 到 destDir。Windows 用 PowerShell Expand-Archive；
// 其余优先 unzip，unzip 不存在（ENOENT）时回退 tar（bsdtar 可解 zip）。
// execImpl(cmd, args) -> Promise<{stdout,stderr}> 可注入便于测试。
async function extractZip(zipPath, destDir, { platform = platformFor(), execImpl = defaultExec } = {}) {
  fs.mkdirSync(destDir, { recursive: true });
  if (platform === 'win64') {
    const q = s => `'${String(s).replace(/'/g, "''")}'`;
    const script = `Expand-Archive -LiteralPath ${q(zipPath)} -DestinationPath ${q(destDir)} -Force`;
    await execImpl('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script]);
    return;
  }
  try {
    await execImpl('unzip', ['-o', '-q', zipPath, '-d', destDir]);
  } catch (e) {
    if (e && e.code === 'ENOENT') {
      await execImpl('tar', ['-xf', zipPath, '-C', destDir]);
    } else {
      throw e;
    }
  }
}

function readJsonSafe(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
}

function readShaRecord(file) {
  try {
    const m = fs.readFileSync(file, 'utf8').trim().match(/[0-9a-fA-F]{64}/);
    return m ? m[0].toLowerCase() : null;
  } catch { return null; }
}

// 已装检测（同步、只看文件系统+manifest，不启动浏览器验版本）。
// 返回 { installed, version, platform, installDir, executablePath, reason }
// reason: 'ok' | 'not-installed' | 'manifest-missing' | 'version-mismatch'
//       | 'platform-mismatch' | 'executable-missing'
function checkInstalled({ dataDir, version = CFT_VERSION, platform = platformFor() } = {}) {
  if (!dataDir) throw new TypeError('checkInstalled: dataDir 必填');
  const installDir = installDirFor(dataDir, version);
  const executablePath = executablePathFor(dataDir, version, platform);
  const base = { installed: false, version, platform, installDir, executablePath: null };
  const manifest = readJsonSafe(path.join(installDir, 'install.json'));
  if (!manifest) {
    return { ...base, reason: fs.existsSync(executablePath) ? 'manifest-missing' : 'not-installed' };
  }
  if (manifest.version !== version) return { ...base, reason: 'version-mismatch' };
  if (manifest.platform !== platform) return { ...base, reason: 'platform-mismatch' };
  if (!fs.existsSync(executablePath)) return { ...base, reason: 'executable-missing' };
  return { ...base, installed: true, executablePath, reason: 'ok', manifest };
}

class CftManager {
  constructor({
    dataDir,
    version = CFT_VERSION,
    platform,
    arch,
    baseUrl = CFT_BASE_URL,
    expectedSha256 = null,
    downloadImpl = defaultDownload,
    execImpl = defaultExec,
    onProgress = null,
  } = {}) {
    if (!dataDir) throw new TypeError('CftManager: dataDir 必填');
    this.dataDir = dataDir;
    this.version = version;
    this.platform = platform || platformFor(process.platform, arch || process.arch);
    this.baseUrl = baseUrl;
    this.expectedSha256 = expectedSha256 ? String(expectedSha256).toLowerCase() : null;
    this.downloadImpl = downloadImpl;
    this.execImpl = execImpl;
    this.onProgress = onProgress;
    this.installDir = installDirFor(dataDir, version);
    this.executablePath = executablePathFor(dataDir, version, this.platform);
    this.url = downloadUrl(version, this.platform, baseUrl);
    this.shaRecordFile = path.join(this.installDir, `chrome-${this.platform}.zip.sha256`);
    this.manifestFile = path.join(this.installDir, 'install.json');
  }

  checkInstalled() {
    return checkInstalled({ dataDir: this.dataDir, version: this.version, platform: this.platform });
  }

  // 确保锁定版本已装；已装且版本/平台相符直接返回（downloaded:false）。
  // 版本不符/未装/force 时下载->校验->暂存解压->验证->换入。
  // 成功返回 { installed:true, downloaded, version, platform, installDir,
  //            executablePath, sha256, reason }
  async ensureInstalled({ force = false, expectedSha256 } = {}) {
    const before = this.checkInstalled();
    if (before.installed && !force) {
      return { ...before, downloaded: false, sha256: (before.manifest && before.manifest.sha256) || null };
    }
    // 固化 SHA 只对锁定版本+真实下载生效；注入 downloadImpl（测试/镜像）时
    // 不强制，避免假包/镜像包被误杀，显式 expectedSha256 仍优先。
    const pinned = (this.version === CFT_VERSION &&
      this.downloadImpl === defaultDownload) ? CFT_SHA256[this.platform] : null;
    const expected = (expectedSha256 ? String(expectedSha256).toLowerCase() : null) ||
      this.expectedSha256 || pinned ||
      readShaRecord(this.shaRecordFile);

    fs.mkdirSync(this.installDir, { recursive: true });
    const rand = `${process.pid}-${crypto.randomBytes(4).toString('hex')}`;
    const partFile = path.join(this.installDir, `chrome-${this.platform}.zip.part-${rand}`);
    const stagingDir = path.join(this.installDir, `.extract-${rand}`);
    try {
      await this.downloadImpl(this.url, partFile, { onProgress: this.onProgress });
      if (!fs.existsSync(partFile) || fs.statSync(partFile).size === 0) {
        const e = new Error(`下载结果为空: ${this.url}`);
        e.code = 'CFT_DOWNLOAD_FAILED';
        throw e;
      }
      const sha256 = await sha256File(partFile);
      if (expected && sha256 !== expected) {
        const e = new Error(
          `Chrome for Testing ${this.version} (${this.platform}) SHA256 不符：` +
          `期望 ${expected}，实际 ${sha256}，已清理下载残件`);
        e.code = 'CFT_SHA256_MISMATCH';
        e.expectedSha256 = expected;
        e.actualSha256 = sha256;
        throw e;
      }

      await extractZip(partFile, stagingDir, { platform: this.platform, execImpl: this.execImpl });
      const stagedExe = path.join(stagingDir, executableRelPath(this.platform));
      if (!fs.existsSync(stagedExe)) {
        const e = new Error(
          `解压后未找到浏览器可执行文件（期望 ${executableRelPath(this.platform)}），安装中止`);
        e.code = 'CFT_EXTRACT_INVALID';
        throw e;
      }

      // 换入：旧目录先挪开、新目录就位后再删旧，失败不毁已有安装。
      const topDirName = `chrome-${this.platform}`;
      const finalTop = path.join(this.installDir, topDirName);
      const stagedTop = path.join(stagingDir, topDirName);
      const trashDir = path.join(this.installDir, `.old-${rand}`);
      let movedOld = false;
      try {
        if (fs.existsSync(finalTop)) { fs.renameSync(finalTop, trashDir); movedOld = true; }
        fs.renameSync(stagedTop, finalTop);
      } catch (e) {
        if (movedOld && !fs.existsSync(finalTop) && fs.existsSync(trashDir)) {
          try { fs.renameSync(trashDir, finalTop); } catch {}
        }
        throw e;
      }
      fs.rmSync(trashDir, { recursive: true, force: true });

      if (this.platform !== 'win64') {
        try { fs.chmodSync(this.executablePath, 0o755); } catch {}
      }
      fs.writeFileSync(this.shaRecordFile, `${sha256}  chrome-${this.platform}.zip\n`);
      const manifest = {
        version: this.version,
        platform: this.platform,
        sha256,
        executable: executableRelPath(this.platform),
        url: this.url,
        installedAt: new Date().toISOString(),
      };
      fs.writeFileSync(this.manifestFile, JSON.stringify(manifest, null, 2));
      return {
        installed: true, downloaded: true, version: this.version, platform: this.platform,
        installDir: this.installDir, executablePath: this.executablePath,
        sha256, reason: before.reason,
      };
    } finally {
      // 无论成败都清残件：.part 下载件与暂存解压目录。
      fs.rmSync(partFile, { force: true });
      fs.rmSync(stagingDir, { recursive: true, force: true });
    }
  }
}

function createCftManager(opts) { return new CftManager(opts); }

// 一步到位便捷函数（main 接线用）。
async function ensureChromeForTesting(opts = {}) {
  const { force, expectedSha256, ...rest } = opts;
  return createCftManager(rest).ensureInstalled({ force, expectedSha256 });
}

module.exports = {
  CFT_VERSION,
  CFT_BASE_URL,
  CFT_SHA256,
  platformFor,
  downloadUrl,
  installDirFor,
  executableRelPath,
  executablePathFor,
  sha256File,
  extractZip,
  checkInstalled,
  CftManager,
  createCftManager,
  ensureChromeForTesting,
};
