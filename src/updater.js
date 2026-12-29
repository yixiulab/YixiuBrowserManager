'use strict';
// 指纹浏览器管家 · 自动更新（第四阶段子任务B）
// 仓库归属未定：以「本地更新包导入」为主，GitHub Release 检查为可选
// （repo 配置为空时直接跳过，不发任何请求）。
// 纯 Node、零依赖（zip 用 zlib + 中央目录解析手写，不引第三方包）。
// 安全边界：
//  - applyLocalUpdate 只把更新包解压/拷贝到 staging 目录并生成「重启后替换」
//    计划与延迟脚本，绝不直接覆盖正在运行的程序，绝不自动执行脚本；
//    由调用方在用户确认、程序退出后执行脚本完成替换。
//  - zip 条目做 zip-slip 防护（拒绝 ..、绝对路径、盘符、符号链接条目）。
//  - 网络可注入（fetchImpl），单测不真连 GitHub。
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const zlib = require('zlib');

const DEFAULT_PACKAGE_NAME = 'browser-manager';
const DEFAULT_EXE_NAME = '指纹浏览器管家.exe';
const LEGACY_EXE_NAME = '浏览器管家.exe'; // v0.6.0 及以前的旧名，更新替换时清掉

// ---------- 版本比较（semver 核心 + 预发布） ----------
// parseVersion('v1.2.3-beta.1+build') -> {major,minor,patch,prerelease:['beta','1']}；不合法返回 null。
function parseVersion(v) {
  if (typeof v !== 'string') return null;
  const m = v.trim().match(/^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/);
  if (!m) return null;
  return {
    major: Number(m[1]), minor: Number(m[2]), patch: Number(m[3]),
    prerelease: m[4] ? m[4].split('.') : [],
  };
}
// compareVersions(a,b) -> -1 | 0 | 1（a<b / a=b / a>b）；任一不合法抛 TypeError。
function compareVersions(a, b) {
  const pa = parseVersion(a);
  const pb = parseVersion(b);
  if (!pa || !pb) throw new TypeError(`版本号不合法：${!pa ? a : b}（应为 x.y.z，可带 v 前缀/预发布后缀）`);
  for (const k of ['major', 'minor', 'patch']) {
    if (pa[k] !== pb[k]) return pa[k] < pb[k] ? -1 : 1;
  }
  // 无预发布 > 有预发布；预发布逐段比：数字段按数值、数字段 < 字符串段、段数少者小。
  const ra = pa.prerelease, rb = pb.prerelease;
  if (ra.length === 0 && rb.length === 0) return 0;
  if (ra.length === 0) return 1;
  if (rb.length === 0) return -1;
  for (let i = 0; i < Math.max(ra.length, rb.length); i++) {
    if (i >= ra.length) return -1;
    if (i >= rb.length) return 1;
    const xa = ra[i], xb = rb[i];
    if (xa === xb) continue;
    const na = /^\d+$/.test(xa), nb = /^\d+$/.test(xb);
    if (na && nb) return Number(xa) < Number(xb) ? -1 : 1;
    if (na) return -1;
    if (nb) return 1;
    return xa < xb ? -1 : 1;
  }
  return 0;
}
function isNewer(candidate, current) {
  return compareVersions(candidate, current) > 0;
}

// ---------- GitHub Release 检查（可选，repo 为空跳过） ----------
// checkGithubRelease(repo, currentVersion, fetchImpl?)
//  repo: 'owner/name'；为空/null -> { skipped:true, reason:'repo-not-configured', updateAvailable:false }
//  fetchImpl: (url, init) => Promise<{ok,status,json()}>，默认 global fetch。
//  返回 { ok, skipped, updateAvailable, currentVersion, latestVersion, tag, name,
//         notes, publishedAt, htmlUrl, asset:{name,size,downloadUrl}|null, error? }
async function checkGithubRelease(repo, currentVersion, fetchImpl) {
  if (!repo || (typeof repo === 'string' && !repo.trim())) {
    return { ok: true, skipped: true, reason: 'repo-not-configured', updateAvailable: false, currentVersion };
  }
  const r = String(repo).trim();
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(r)) {
    return { ok: false, skipped: false, updateAvailable: false, currentVersion,
      error: `GitHub 仓库格式不对：${r}（应为 owner/name）` };
  }
  if (!parseVersion(currentVersion)) {
    return { ok: false, skipped: false, updateAvailable: false, currentVersion,
      error: `当前版本号不合法：${currentVersion}` };
  }
  const doFetch = fetchImpl || (typeof fetch === 'function' ? fetch : null);
  if (!doFetch) {
    return { ok: false, skipped: false, updateAvailable: false, currentVersion,
      error: '当前环境没有 fetch，无法检查 GitHub Release' };
  }
  let resp;
  try {
    resp = await doFetch(`https://api.github.com/repos/${r}/releases/latest`, {
      headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'browser-manager-updater' },
    });
  } catch (e) {
    return { ok: false, skipped: false, updateAvailable: false, currentVersion,
      error: `检查更新失败（网络）：${e && e.message ? e.message : e}` };
  }
  if (!resp || !resp.ok) {
    return { ok: false, skipped: false, updateAvailable: false, currentVersion,
      error: `检查更新失败（HTTP ${resp ? resp.status : '?'}）` };
  }
  let data;
  try { data = await resp.json(); } catch {
    return { ok: false, skipped: false, updateAvailable: false, currentVersion,
      error: '检查更新失败：Release 数据不是合法 JSON' };
  }
  const tag = data && data.tag_name;
  const latest = parseVersion(tag);
  if (!latest) {
    return { ok: false, skipped: false, updateAvailable: false, currentVersion,
      error: `最新 Release 标签不是版本号：${tag}` };
  }
  const latestVersion = `${latest.major}.${latest.minor}.${latest.patch}` +
    (latest.prerelease.length ? '-' + latest.prerelease.join('.') : '');
  const assets = Array.isArray(data.assets) ? data.assets : [];
  const zipAssets = assets.filter((a) => a && /\.zip$/i.test(a.name || ''));
  const picked = zipAssets.find((a) => /win/i.test(a.name)) || zipAssets[0] || null;
  const sums = assets.find((a) => a && /^SHA256SUMS(\.txt)?$/i.test(a.name || '')) || null;
  return {
    ok: true, skipped: false,
    updateAvailable: isNewer(latestVersion, currentVersion),
    currentVersion, latestVersion, tag,
    name: data.name || tag,
    notes: typeof data.body === 'string' ? data.body.slice(0, 4000) : '',
    publishedAt: data.published_at || null,
    htmlUrl: data.html_url || null,
    asset: picked ? {
      name: picked.name, size: picked.size ?? null,
      downloadUrl: picked.browser_download_url || null,
    } : null,
    checksumAsset: sums ? {
      name: sums.name, size: sums.size ?? null,
      downloadUrl: sums.browser_download_url || null,
    } : null,
  };
}

// ---------- 纯 Node zip 读取 ----------
function readZipEntries(buf) {
  // 找 End Of Central Directory（从尾部向前扫，注释最长 64KB）
  const minEocd = 22;
  if (buf.length < minEocd) throw new Error('不是有效的 zip 文件（太小）');
  let eocd = -1;
  const scanStart = Math.max(0, buf.length - minEocd - 0xffff);
  for (let i = buf.length - minEocd; i >= scanStart; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error('不是有效的 zip 文件（找不到中央目录）');
  const total = buf.readUInt16LE(eocd + 10);
  const cdOffset = buf.readUInt32LE(eocd + 16);
  if (total === 0xffff || cdOffset === 0xffffffff) {
    throw new Error('暂不支持 ZIP64 更新包，请重新打包为普通 zip');
  }
  const entries = [];
  let p = cdOffset;
  for (let i = 0; i < total; i++) {
    if (p + 46 > buf.length || buf.readUInt32LE(p) !== 0x02014b50) {
      throw new Error('zip 中央目录损坏');
    }
    const flags = buf.readUInt16LE(p + 8);
    const method = buf.readUInt16LE(p + 10);
    const compSize = buf.readUInt32LE(p + 20);
    const size = buf.readUInt32LE(p + 24);
    const nameLen = buf.readUInt16LE(p + 28);
    const extraLen = buf.readUInt16LE(p + 30);
    const commentLen = buf.readUInt16LE(p + 32);
    const externalAttrs = buf.readUInt32LE(p + 38);
    const localOffset = buf.readUInt32LE(p + 42);
    if (compSize === 0xffffffff || size === 0xffffffff || localOffset === 0xffffffff) {
      throw new Error('暂不支持 ZIP64 更新包，请重新打包为普通 zip');
    }
    const name = buf.toString('utf8', p + 46, p + 46 + nameLen);
    entries.push({ name, method, compSize, size, flags, externalAttrs, localOffset, isDir: name.endsWith('/') });
    p += 46 + nameLen + extraLen + commentLen;
  }
  return entries;
}
function readZipEntryData(buf, entry) {
  const p = entry.localOffset;
  if (p + 30 > buf.length || buf.readUInt32LE(p) !== 0x04034b50) {
    throw new Error(`zip 条目损坏：${entry.name}`);
  }
  const nameLen = buf.readUInt16LE(p + 26);
  const extraLen = buf.readUInt16LE(p + 28);
  const start = p + 30 + nameLen + extraLen;
  const comp = buf.subarray(start, start + entry.compSize);
  if (entry.flags & 0x1) throw new Error(`zip 条目已加密，不支持：${entry.name}`);
  if (entry.method === 0) return Buffer.from(comp);
  if (entry.method === 8) return zlib.inflateRawSync(comp);
  throw new Error(`zip 压缩方式不支持（method=${entry.method}）：${entry.name}`);
}
// zip-slip / 危险条目检查，返回问题描述或 null。
function zipEntryProblem(entry) {
  const name = entry.name.replace(/\\/g, '/');
  if (!name || name.includes('\0')) return '条目名为空或含非法字符';
  if (name.startsWith('/') || /^[a-zA-Z]:/.test(name)) return `条目是绝对路径：${entry.name}`;
  if (name.split('/').includes('..')) return `条目含 .. 越界路径：${entry.name}`;
  // Unix 符号链接：externalAttrs 高 16 位为 mode，文件类型 0o120000
  const mode = (entry.externalAttrs >>> 16) & 0xffff;
  if ((mode & 0o170000) === 0o120000) return `条目是符号链接，拒绝解压：${entry.name}`;
  return null;
}

// ---------- SHA256 ----------
function sha256Buffer(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}
async function sha256File(filePath) {
  const hash = crypto.createHash('sha256');
  await new Promise((resolve, reject) => {
    const s = fs.createReadStream(filePath);
    s.on('data', (d) => hash.update(d));
    s.on('end', resolve);
    s.on('error', reject);
  });
  return hash.digest('hex');
}

// 在条目/文件清单里定位 package.json：根目录优先，其次单一顶层文件夹内。
function locatePackageJson(names) {
  const norm = names.map((n) => n.replace(/\\/g, '/'));
  if (norm.includes('package.json')) return { pkgPath: 'package.json', rootPrefix: '' };
  const tops = new Set(norm.filter((n) => n.includes('/')).map((n) => n.split('/')[0]));
  if (tops.size === 1) {
    const top = [...tops][0];
    if (norm.includes(`${top}/package.json`)) return { pkgPath: `${top}/package.json`, rootPrefix: `${top}/` };
  }
  const nested = norm.find((n) => n.endsWith('/package.json'));
  if (nested) return { pkgPath: nested, rootPrefix: nested.slice(0, -'package.json'.length) };
  return null;
}

// 打包版 zip（electron-builder）根目录没有 package.json，只有 exe + resources/app.asar。
// 定位这种包：找 exe 条目，其同级必须有 resources/app.asar。
function locatePackagedApp(names) {
  const norm = names.map((n) => n.replace(/\\/g, '/'));
  for (const exeName of [DEFAULT_EXE_NAME, LEGACY_EXE_NAME]) {
    const hit = norm.find((n) => n === exeName || n.endsWith('/' + exeName));
    if (!hit) continue;
    const rootPrefix = hit.slice(0, hit.length - exeName.length);
    if (norm.includes(`${rootPrefix}resources/app.asar`)) return { rootPrefix, exeName };
  }
  return null;
}
function versionFromFileName(p) {
  const m = String(p || '').match(/(\d+\.\d+\.\d+(?:-(?:alpha|beta|rc)[0-9A-Za-z.-]*)?)/);
  return m ? m[1] : null;
}

// ---------- 本地更新包校验 ----------
// validateUpdatePackage(pkgPath, opts?) -> Promise<{
//   ok, kind:'zip'|'dir'|null, version, currentVersion, isNewer, name,
//   packageJsonPath, rootPrefix, entryCount, sha256, sha256Match,
//   errors:[], warnings:[]
// }>
// opts: { currentVersion（必填）, expectedSha256?, expectedName='browser-manager'（null 跳过名校验）,
//         allowSameVersion=false }
async function validateUpdatePackage(pkgPath, opts = {}) {
  const errors = [];
  const warnings = [];
  const currentVersion = opts.currentVersion;
  const base = {
    ok: false, kind: null, version: null, currentVersion: currentVersion ?? null,
    isNewer: false, name: null, packageJsonPath: null, rootPrefix: '',
    entryCount: null, sha256: null, sha256Match: null, errors, warnings,
  };
  if (!currentVersion || !parseVersion(currentVersion)) {
    errors.push(`当前版本号不合法：${currentVersion}`);
    return base;
  }
  let stat;
  try { stat = await fs.promises.stat(pkgPath); } catch {
    errors.push(`更新包不存在：${pkgPath}`);
    return base;
  }

  let pkgJsonText = null;
  if (stat.isDirectory()) {
    base.kind = 'dir';
    const names = [];
    const walk = async (dir, rel) => {
      for (const e of await fs.promises.readdir(dir, { withFileTypes: true })) {
        const r = rel ? `${rel}/${e.name}` : e.name;
        if (e.isDirectory()) { if (rel.split('/').length < 3) await walk(path.join(dir, e.name), r); }
        else names.push(r);
      }
    };
    await walk(pkgPath, '');
    base.entryCount = names.length;
    const loc = locatePackageJson(names);
    if (!loc) {
      const packed = locatePackagedApp(names);
      if (!packed) { errors.push('更新包目录里找不到 package.json，也不是打包版程序目录'); return base; }
      base.rootPrefix = packed.rootPrefix;
      pkgJsonText = JSON.stringify({ name: DEFAULT_PACKAGE_NAME,
        version: opts.expectedVersion || versionFromFileName(pkgPath) });
    } else {
      base.packageJsonPath = loc.pkgPath;
      base.rootPrefix = loc.rootPrefix;
      pkgJsonText = await fs.promises.readFile(path.join(pkgPath, loc.pkgPath), 'utf8');
    }
    if (opts.expectedSha256) {
      warnings.push('目录形式的更新包无法做整包 SHA256 校验，已跳过（zip 包才支持）');
    }
  } else if (/\.zip$/i.test(pkgPath)) {
    base.kind = 'zip';
    const buf = await fs.promises.readFile(pkgPath);
    base.sha256 = sha256Buffer(buf);
    if (opts.expectedSha256) {
      base.sha256Match = base.sha256.toLowerCase() === String(opts.expectedSha256).trim().toLowerCase();
      if (!base.sha256Match) errors.push('更新包 SHA256 与期望值不一致，拒绝更新');
    }
    let entries;
    try { entries = readZipEntries(buf); } catch (e) {
      errors.push(e.message);
      return base;
    }
    base.entryCount = entries.length;
    for (const entry of entries) {
      const problem = zipEntryProblem(entry);
      if (problem) errors.push(problem);
    }
    if (errors.length) return base;
    const fileNames = entries.filter((e) => !e.isDir).map((e) => e.name);
    const loc = locatePackageJson(fileNames);
    if (!loc) {
      const packed = locatePackagedApp(fileNames);
      if (!packed) { errors.push('更新包 zip 里找不到 package.json，也不是打包版程序包'); return base; }
      base.rootPrefix = packed.rootPrefix;
      pkgJsonText = JSON.stringify({ name: DEFAULT_PACKAGE_NAME,
        version: opts.expectedVersion || versionFromFileName(pkgPath) });
    } else {
      base.packageJsonPath = loc.pkgPath;
      base.rootPrefix = loc.rootPrefix;
      const entry = entries.find((e) => e.name.replace(/\\/g, '/') === loc.pkgPath);
      try {
        pkgJsonText = readZipEntryData(buf, entry).toString('utf8');
      } catch (e) {
        errors.push(`读取更新包 package.json 失败：${e.message}`);
        return base;
      }
    }
  } else {
    errors.push('更新包必须是 .zip 文件或解压后的目录');
    return base;
  }

  let pkg;
  try { pkg = JSON.parse(pkgJsonText); } catch {
    errors.push('更新包 package.json 不是合法 JSON');
    return base;
  }
  base.name = pkg.name || null;
  base.version = pkg.version || null;
  const expectedName = opts.expectedName === undefined ? DEFAULT_PACKAGE_NAME : opts.expectedName;
  if (expectedName && pkg.name !== expectedName) {
    errors.push(`更新包名称不匹配：${pkg.name || '(无)'}，期望 ${expectedName}，疑似拿错包`);
  }
  if (!parseVersion(pkg.version)) {
    errors.push(`更新包版本号不合法：${pkg.version}`);
    return base;
  }
  const cmp = compareVersions(pkg.version, currentVersion);
  base.isNewer = cmp > 0;
  if (cmp < 0) errors.push(`更新包版本 ${pkg.version} 比当前 ${currentVersion} 还旧，拒绝降级`);
  else if (cmp === 0 && !opts.allowSameVersion) {
    errors.push(`更新包版本与当前相同（${currentVersion}），无需更新`);
  }
  base.ok = errors.length === 0;
  return base;
}

// ---------- 替换脚本生成（不执行） ----------
// buildReplaceScript({ platform, payloadRoot, installDir, exeName, logPath })
//  -> { fileName, content }
// Windows：延迟批处理——等程序退出后 robocopy 覆盖（排除 data/profiles 用户数据），再重启。
// POSIX：sh 版同理（cp -a，排除 data/profiles）。
function buildReplaceScript({ platform, payloadRoot, installDir, exeName, logPath } = {}) {
  const exe = exeName || DEFAULT_EXE_NAME;
  if (platform === 'win32') {
    // PowerShell 脚本（UTF-8 BOM 写入，中文 exe 名不乱码），隐藏窗口运行：
    // 不弹黑框、不需要用户关窗口，完成后自动重启新版并自删脚本。
    const log = logPath || path.win32.join(installDir, 'update-apply.log');
    const q = (v) => `'${String(v).replace(/'/g, "''")}'`;
    const content = [
      "$ErrorActionPreference = 'Continue'",
      `$Payload = ${q(payloadRoot)}`,
      `$Install = ${q(installDir)}`,
      `$ExeName = ${q(exe)}`,
      `$LegacyExe = ${q(LEGACY_EXE_NAME)}`,
      `$Log = ${q(log)}`,
      'function Write-Log($msg) { Add-Content -LiteralPath $Log -Value ("[{0}] {1}" -f (Get-Date -Format "yyyy-MM-dd HH:mm:ss"), $msg) -Encoding UTF8 }',
      'Write-Log "waiting for app exit..."',
      'Start-Sleep -Seconds 3',
      '$exePath = Join-Path $Install $ExeName',
      'for ($i = 0; $i -lt 15; $i++) {',
      '  $running = Get-Process -ErrorAction SilentlyContinue | Where-Object { $_.Path -eq $exePath }',
      '  if (-not $running) { break }',
      '  Start-Sleep -Seconds 2',
      '}',
      'Write-Log "copying update..."',
      '& robocopy $Payload $Install /E /XD data profiles /R:3 /W:2 /NFL /NDL /NJH /NJS | Out-Null',
      'if ($LASTEXITCODE -ge 8) { Write-Log "UPDATE FAILED robocopy exit $LASTEXITCODE"; exit 1 }',
      'Remove-Item -LiteralPath (Join-Path $Install $LegacyExe) -Force -ErrorAction SilentlyContinue',
      'Write-Log "update done, restarting..."',
      'Start-Process -FilePath $exePath -WorkingDirectory $Install',
      'Remove-Item -LiteralPath $PSCommandPath -Force -ErrorAction SilentlyContinue',
      '',
    ].join('\r\n');
    return { fileName: 'apply-update.ps1', content };
  }
  const log = logPath || path.posix.join(installDir, 'update-apply.log');
  const content = [
    '#!/bin/sh',
    '# 指纹浏览器管家更新替换脚本：由 updater 生成，程序退出后执行，勿手动提前运行',
    `PAYLOAD=${JSON.stringify(payloadRoot)}`,
    `INSTALL=${JSON.stringify(installDir)}`,
    `LOG=${JSON.stringify(log)}`,
    'echo "$(date) waiting for app exit..." >> "$LOG"',
    'sleep 3',
    'echo "$(date) copying update..." >> "$LOG"',
    'mkdir -p "$INSTALL"',
    '(cd "$PAYLOAD" && tar cf - --exclude=./data --exclude=./profiles .) | (cd "$INSTALL" && tar xf -) >> "$LOG" 2>&1 || { echo "$(date) UPDATE FAILED" >> "$LOG"; exit 1; }',
    'echo "$(date) update done" >> "$LOG"',
    'rm -- "$0"',
    '',
  ].join('\n');
  return { fileName: 'apply-update.sh', content };
}

// ---------- 本地更新包导入：解压到 staging + 重启替换计划 ----------
// applyLocalUpdate(pkgPath, opts) -> Promise<{
//   ok, version, stagingDir, payloadRoot, installDir, scriptPath, scriptContent,
//   steps:[中文说明], validation, error?
// }>
// opts: { currentVersion（必填）, installDir（必填，程序安装目录）,
//         stagingDir?（默认 installDir 同级 .bm-update-staging-<version>）,
//         expectedSha256?, expectedName?, allowSameVersion?, exeName?,
//         platform?（默认 process.platform，仅影响脚本类型） }
// 只做：校验 -> 解压/拷贝到 staging -> 写替换脚本。绝不覆盖 installDir、绝不执行脚本。
async function applyLocalUpdate(pkgPath, opts = {}) {
  const validation = await validateUpdatePackage(pkgPath, opts);
  if (!validation.ok) {
    return { ok: false, version: validation.version, validation,
      error: validation.errors.join('；'), steps: [] };
  }
  if (!opts.installDir) {
    return { ok: false, version: validation.version, validation,
      error: '缺少 installDir（程序安装目录），无法生成替换计划', steps: [] };
  }
  const platform = opts.platform || process.platform;
  const installDir = path.resolve(opts.installDir);
  // staging 每次用全新目录：旧残留被杀毒/索引占用时 rmdir 会 ENOTEMPTY，
  // 绝不能让残留目录挡住更新（用户实测 v0.6.8 更新失败）。
  const stagingDir = opts.stagingDir
    ? path.resolve(opts.stagingDir)
    : path.join(path.dirname(installDir),
        `.bm-update-staging-${validation.version}-${Date.now().toString(36)}`);
  if (stagingDir === installDir || stagingDir.startsWith(installDir + path.sep)) {
    return { ok: false, version: validation.version, validation,
      error: 'staging 目录不能位于安装目录内', steps: [] };
  }

  // staging 全新重建（只删自己命名的 staging 目录）
  await fs.promises.rm(stagingDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 }).catch(() => {});
  await fs.promises.mkdir(stagingDir, { recursive: true });

  if (validation.kind === 'zip') {
    const buf = await fs.promises.readFile(pkgPath);
    const entries = readZipEntries(buf);
    for (const entry of entries) {
      const problem = zipEntryProblem(entry);
      if (problem) throw new Error(problem); // validate 已查过，双保险
      const rel = entry.name.replace(/\\/g, '/');
      const dest = path.join(stagingDir, rel);
      if (entry.isDir) {
        await fs.promises.mkdir(dest, { recursive: true });
      } else {
        await fs.promises.mkdir(path.dirname(dest), { recursive: true });
        await fs.promises.writeFile(dest, readZipEntryData(buf, entry));
      }
    }
  } else {
    await fs.promises.cp(pkgPath, stagingDir, { recursive: true });
  }

  const payloadRoot = validation.rootPrefix
    ? path.join(stagingDir, validation.rootPrefix.replace(/\/$/, ''))
    : stagingDir;
  const script = buildReplaceScript({
    platform, payloadRoot, installDir, exeName: opts.exeName,
  });
  const scriptPath = path.join(stagingDir, script.fileName);
  await fs.promises.writeFile(scriptPath,
    script.fileName.endsWith('.ps1') ? '\ufeff' + script.content : script.content, 'utf8');
  if (platform !== 'win32') await fs.promises.chmod(scriptPath, 0o755).catch(() => {});

  const steps = [
    `更新包 v${validation.version} 已校验并解压到暂存目录：${stagingDir}`,
    '当前运行中的程序未被改动；请先正常退出指纹浏览器管家（脚本也会等进程退出）',
    platform === 'win32'
      ? `退出后运行替换脚本：${scriptPath}（自动覆盖安装目录、保留 data/profiles、完成后自动重启）`
      : `退出后运行替换脚本：sh ${scriptPath}（自动覆盖安装目录、保留 data/profiles），再手动启动新版`,
    `替换日志：${path.join(installDir, 'update-apply.log')}；出问题看日志，旧版文件未删除前不要清 staging`,
    '新版启动确认无误后，可手动删除暂存目录',
  ];
  return {
    ok: true, version: validation.version, stagingDir, payloadRoot,
    installDir, scriptPath, scriptContent: script.content, steps, validation,
  };
}


// ---------- 在线下载更新包（GitHub Release 资产 + SHA256 校验） ----------
// parseSha256Sums(text, fileName) -> 期望 sha256（小写）或 null
function parseSha256Sums(text, fileName) {
  for (const line of String(text || '').split(/\r?\n/)) {
    const m = line.trim().match(/^([0-9a-fA-F]{64})\s+\*?(.+)$/);
    if (m && (!fileName || m[2].trim() === fileName)) return m[1].toLowerCase();
  }
  return null;
}
async function fetchBuffer(url, fetchImpl, onProgress) {
  const doFetch = fetchImpl || (typeof fetch === 'function' ? fetch : null);
  if (!doFetch) throw new Error('当前环境没有 fetch，无法下载更新');
  const resp = await doFetch(url, { headers: { 'User-Agent': 'fingerprint-browser-manager-updater' } });
  if (!resp || !resp.ok) throw new Error(`下载失败（HTTP ${resp ? resp.status : '?'}）：${url}`);
  const total = Number(resp.headers && resp.headers.get && resp.headers.get('content-length')) || 0;
  if (resp.body && typeof resp.body.getReader === 'function') {
    const reader = resp.body.getReader();
    const chunks = []; let got = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(Buffer.from(value)); got += value.length;
      if (onProgress) onProgress({ got, total, percent: total ? Math.round(got / total * 100) : null });
    }
    return Buffer.concat(chunks);
  }
  return Buffer.from(await resp.arrayBuffer());
}
// downloadReleaseUpdate(check, destDir, opts?) -> { zipPath, sha256, expectedSha256, version }
// check 为 checkGithubRelease 返回值；有 SHA256SUMS 资产时强制校验，不符抛错且不留包。
async function downloadReleaseUpdate(check, destDir, opts = {}) {
  if (!check || !check.asset || !check.asset.downloadUrl) {
    throw new Error('最新 Release 没有可下载的 Windows 更新包');
  }
  await fs.promises.mkdir(destDir, { recursive: true });
  const zipPath = path.join(destDir, check.asset.name);
  const buf = await fetchBuffer(check.asset.downloadUrl, opts.fetchImpl, opts.onProgress);
  const sha256 = sha256Buffer(buf);
  let expectedSha256 = null;
  if (check.checksumAsset && check.checksumAsset.downloadUrl) {
    const sumsText = (await fetchBuffer(check.checksumAsset.downloadUrl, opts.fetchImpl)).toString('utf8');
    expectedSha256 = parseSha256Sums(sumsText, check.asset.name);
    if (!expectedSha256) throw new Error('SHA256SUMS 里找不到更新包的校验值，拒绝安装');
    if (expectedSha256 !== sha256) {
      throw new Error(`更新包 SHA256 校验不符（期望 ${expectedSha256.slice(0, 12)}…，实际 ${sha256.slice(0, 12)}…），拒绝安装`);
    }
  }
  await fs.promises.writeFile(zipPath, buf);
  return { zipPath, sha256, expectedSha256, version: check.latestVersion };
}

module.exports = {
  parseVersion,
  compareVersions,
  isNewer,
  checkGithubRelease,
  validateUpdatePackage,
  applyLocalUpdate,
  buildReplaceScript,
  sha256File,
  sha256Buffer,
  DEFAULT_PACKAGE_NAME,
  DEFAULT_EXE_NAME,
  LEGACY_EXE_NAME,
  parseSha256Sums,
  downloadReleaseUpdate,
};
