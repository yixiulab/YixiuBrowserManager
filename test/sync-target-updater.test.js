'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const zlib = require('zlib');
const {
  validateTarget, resolveSyncDir, testConnectivity, getPresets, describeTarget,
} = require('../src/sync-target');
const {
  parseVersion, compareVersions, isNewer, checkGithubRelease,
  validateUpdatePackage, applyLocalUpdate, buildReplaceScript, sha256Buffer,
  parseSha256Sums, downloadReleaseUpdate,
} = require('../src/updater');

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'bm-stu-'));
}

// ---------- 最小 zip 打包助手（stored / deflate） ----------
const CRC_TABLE = (() => {
  const t = [];
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();
function crc32(buf) {
  let c = 0xffffffff;
  for (const b of buf) c = CRC_TABLE[(c ^ b) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function makeZip(entries) { // entries: [{name, data(string|Buffer), deflate?}]
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const e of entries) {
    const name = Buffer.from(e.name, 'utf8');
    const data = Buffer.isBuffer(e.data) ? e.data : Buffer.from(e.data || '', 'utf8');
    const method = e.deflate ? 8 : 0;
    const comp = e.deflate ? zlib.deflateRawSync(data) : data;
    const crc = crc32(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(method, 8);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(comp.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(name.length, 26);
    locals.push(local, name, comp);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(method, 10);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(comp.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE(offset, 42);
    centrals.push(central, name);
    offset += 30 + name.length + comp.length;
  }
  const cdSize = centrals.reduce((s, b) => s + b.length, 0);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cdSize, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, ...centrals, eocd]);
}
function pkgJson(version, name = 'browser-manager') {
  return JSON.stringify({ name, version });
}

// ================= sync-target =================

test('validateTarget local：留空/绝对/相对', () => {
  assert.equal(validateTarget({ type: 'local', path: '' }).ok, true);
  assert.equal(validateTarget({ type: 'local', path: 'D:\\sync' }).ok, true);
  const rel = validateTarget({ type: 'local', path: 'rel/sync' });
  assert.equal(rel.ok, true);
  assert.equal(rel.warnings[0].code, 'path-relative');
  assert.equal(validateTarget({ type: 'wat' }).ok, false);
  assert.equal(validateTarget(null).ok, false);
});

test('validateTarget nas：UNC/挂载路径/非法', () => {
  assert.equal(validateTarget({ type: 'nas', path: '\\\\NAS01\\share\\browser-manager-sync' }).ok, true);
  assert.equal(validateTarget({ type: 'nas', path: 'Z:\\browser-manager-sync' }).ok, true);
  assert.equal(validateTarget({ type: 'nas', path: '/mnt/nas/sync' }).ok, true);
  assert.equal(validateTarget({ type: 'nas', path: '' }).errors[0].code, 'path-required');
  assert.equal(validateTarget({ type: 'nas', path: 'relative/path' }).ok, false);
});

test('validateTarget vps-sftp：格式校验 + 绝不存密码', () => {
  const good = { type: 'vps-sftp', host: 'vps.example.com', port: 5522, user: 'syncer', remotePath: '/opt/browser-manager-sync' };
  const v = validateTarget(good);
  assert.equal(v.ok, true);
  assert.equal(v.normalized.auth, 'ssh-key');
  assert.equal(validateTarget({ ...good, port: undefined }).normalized.port, 22);

  assert.equal(validateTarget({ ...good, host: '<执行机VPS地址>' }).errors[0].code, 'host-placeholder');
  assert.equal(validateTarget({ ...good, host: 'https://x.com' }).ok, false);
  assert.equal(validateTarget({ ...good, host: '999.1.1.1' }).ok, false);
  assert.equal(validateTarget({ ...good, port: 70000 }).ok, false);
  assert.equal(validateTarget({ ...good, user: 'bad user!' }).ok, false);
  assert.equal(validateTarget({ ...good, remotePath: '~/sync' }).ok, false);
  assert.equal(validateTarget({ ...good, remotePath: '/' }).ok, false);
  assert.equal(validateTarget({ ...good, remotePath: '/opt/../etc' }).ok, false);

  const withPw = validateTarget({ ...good, password: 'should-not-store' });
  assert.equal(withPw.ok, false);
  assert.equal(withPw.errors[0].code, 'secret-not-stored');
  assert.equal('password' in withPw.normalized, false);
});

test('resolveSyncDir：local 默认/相对/nas 原样/sftp 无本地目录', () => {
  const data = tmpDir();
  assert.equal(resolveSyncDir({ type: 'local', path: '' }, data).dir, path.join(data, 'sync'));
  assert.equal(resolveSyncDir({ type: 'local', path: 'sub' }, data).dir, path.join(data, 'sub'));
  const unc = '\\\\NAS01\\share\\browser-manager-sync';
  assert.equal(resolveSyncDir({ type: 'nas', path: unc }, data).dir, unc);
  const sftp = resolveSyncDir(
    { type: 'vps-sftp', host: 'vps.example.com', user: 'syncer', remotePath: '/opt/sync' }, data);
  assert.equal(sftp.dir, null);
  assert.equal(sftp.isRemote, true);
  assert.equal(sftp.remote.host, 'vps.example.com');
  assert.throws(() => resolveSyncDir({ type: 'nas', path: '' }, data), /不合法/);
});

test('testConnectivity local/nas：探针写读删 + 延迟 + 无残留', async () => {
  const data = tmpDir();
  const r = await testConnectivity({ type: 'local', path: '' }, { dataDir: data });
  assert.equal(r.ok, true);
  assert.equal(r.writable, true);
  assert.equal(typeof r.latencyMs, 'number');
  assert.deepEqual(fs.readdirSync(path.join(data, 'sync')), []); // 探针已删

  const nasDir = path.join(tmpDir(), 'nas-mount', 'sync');
  const r2 = await testConnectivity({ type: 'nas', path: nasDir });
  assert.equal(r2.ok, true);
  assert.deepEqual(fs.readdirSync(nasDir), []);

  const bad = await testConnectivity({ type: 'nas', path: '' });
  assert.equal(bad.ok, false);
  assert.equal(bad.tested, false);
});

test('testConnectivity vps-sftp：不联网，只给清单与命令', async () => {
  const r = await testConnectivity({
    type: 'vps-sftp', host: 'vps.example.com', port: 5522,
    user: 'syncer', remotePath: '/opt/browser-manager-sync',
  });
  assert.equal(r.ok, true);
  assert.equal(r.tested, false);
  assert.equal(r.latencyMs, null);
  assert.ok(r.checklist.length >= 4);
  assert.ok(r.commands.some((c) => c.command.includes('ssh -p 5522 syncer@vps.example.com')));
  assert.ok(r.commands.some((c) => c.command.startsWith('sftp -P 5522')));
  // 占位符未填时直接报配置错误，同样不联网
  const preset = getPresets().find((p) => p.id === 'vps-sftp-executor');
  const r2 = await testConnectivity(preset.config);
  assert.equal(r2.ok, false);
  assert.equal(r2.tested, false);
});

test('presets：三预设、占位符、无真实 IP、深拷贝、设置页字段', () => {
  const presets = getPresets();
  assert.deepEqual(presets.map((p) => p.id), ['local-default', 'nas-share', 'vps-sftp-executor']);
  const text = JSON.stringify(presets);
  assert.equal(/\b\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}\b/.test(text), false); // 不写真实 IP
  assert.ok(text.includes('<执行机VPS地址>'));
  for (const p of presets) {
    assert.ok(p.label && p.description && p.config && Array.isArray(p.fields) && p.fields.length > 0);
  }
  presets[0].config.path = 'mutated';
  assert.equal(getPresets()[0].config.path, ''); // 深拷贝，改副本不影响下次取
  assert.ok(describeTarget({ type: 'local', path: '' }).includes('sync'));
  assert.ok(describeTarget({ type: 'vps-sftp', host: 'h', user: 'u', remotePath: '/opt/s' }).includes('u@h:22/opt/s'));
});

// ================= updater =================

test('compareVersions / parseVersion / isNewer', () => {
  assert.equal(compareVersions('0.3.0', '0.3.0'), 0);
  assert.equal(compareVersions('v0.4.0', '0.3.9'), 1);
  assert.equal(compareVersions('0.3.0', '0.10.0'), -1);
  assert.equal(compareVersions('1.0.0-beta.1', '1.0.0'), -1);
  assert.equal(compareVersions('1.0.0-beta.2', '1.0.0-beta.10'), -1);
  assert.equal(compareVersions('1.0.0-alpha', '1.0.0-beta'), -1);
  assert.equal(isNewer('0.4.0', '0.3.0'), true);
  assert.equal(parseVersion('1.2'), null);
  assert.equal(parseVersion('v1.2.3+build').patch, 3);
  assert.throws(() => compareVersions('x', '1.0.0'), TypeError);
});

test('checkGithubRelease：repo 为空跳过（不发请求）', async () => {
  let called = false;
  const fetchImpl = async () => { called = true; throw new Error('不应被调用'); };
  for (const repo of ['', null, undefined, '  ']) {
    const r = await checkGithubRelease(repo, '0.3.0', fetchImpl);
    assert.equal(r.skipped, true);
    assert.equal(r.updateAvailable, false);
  }
  assert.equal(called, false);
  const bad = await checkGithubRelease('not-a-repo', '0.3.0', fetchImpl);
  assert.equal(bad.ok, false);
  assert.equal(called, false);
});

test('checkGithubRelease：注入 fetch，有新版/无新版/HTTP错/网络错', async () => {
  const mk = (tag) => async (url, init) => {
    assert.ok(url.includes('/repos/owner/repo/releases/latest'));
    assert.ok(init.headers.Accept.includes('github'));
    return {
      ok: true, status: 200,
      json: async () => ({
        tag_name: tag, name: `Release ${tag}`, body: 'notes',
        published_at: '2026-12-27T00:00:00Z', html_url: 'https://example.com/r',
        assets: [
          { name: 'notes.txt', size: 1, browser_download_url: 'https://example.com/t' },
          { name: 'BrowserManager-0.4.0-win-x64.zip', size: 123, browser_download_url: 'https://example.com/z' },
        ],
      }),
    };
  };
  const newer = await checkGithubRelease('owner/repo', '0.3.0', mk('v0.4.0'));
  assert.equal(newer.ok, true);
  assert.equal(newer.updateAvailable, true);
  assert.equal(newer.latestVersion, '0.4.0');
  assert.equal(newer.asset.name, 'BrowserManager-0.4.0-win-x64.zip');
  assert.equal(newer.asset.downloadUrl, 'https://example.com/z');

  const same = await checkGithubRelease('owner/repo', '0.4.0', mk('v0.4.0'));
  assert.equal(same.updateAvailable, false);

  const httpErr = await checkGithubRelease('owner/repo', '0.3.0',
    async () => ({ ok: false, status: 404, json: async () => ({}) }));
  assert.equal(httpErr.ok, false);
  assert.ok(httpErr.error.includes('404'));

  const netErr = await checkGithubRelease('owner/repo', '0.3.0',
    async () => { throw new Error('offline'); });
  assert.equal(netErr.ok, false);
  assert.ok(netErr.error.includes('offline'));
});

test('validateUpdatePackage：目录包 新版/同版/旧版/错名', async () => {
  const dir = tmpDir();
  fs.writeFileSync(path.join(dir, 'package.json'), pkgJson('0.4.0'));
  const ok = await validateUpdatePackage(dir, { currentVersion: '0.3.0' });
  assert.equal(ok.ok, true);
  assert.equal(ok.kind, 'dir');
  assert.equal(ok.version, '0.4.0');
  assert.equal(ok.isNewer, true);

  assert.equal((await validateUpdatePackage(dir, { currentVersion: '0.4.0' })).ok, false);
  assert.equal((await validateUpdatePackage(dir,
    { currentVersion: '0.4.0', allowSameVersion: true })).ok, true);
  const downgrade = await validateUpdatePackage(dir, { currentVersion: '0.5.0' });
  assert.equal(downgrade.ok, false);
  assert.ok(downgrade.errors.join().includes('降级'));

  const wrong = tmpDir();
  fs.writeFileSync(path.join(wrong, 'package.json'), pkgJson('9.9.9', 'other-app'));
  assert.equal((await validateUpdatePackage(wrong, { currentVersion: '0.3.0' })).ok, false);
  assert.equal((await validateUpdatePackage(path.join(dir, 'nope.zip'),
    { currentVersion: '0.3.0' })).ok, false);
});

test('validateUpdatePackage：zip 包（顶层文件夹+deflate）与 SHA256', async () => {
  const dir = tmpDir();
  const zip = makeZip([
    { name: 'BrowserManager/package.json', data: pkgJson('0.4.0'), deflate: true },
    { name: 'BrowserManager/src/main.js', data: '// new', deflate: true },
    { name: 'BrowserManager/readme.txt', data: 'hi' },
  ]);
  const zipPath = path.join(dir, 'update.zip');
  fs.writeFileSync(zipPath, zip);
  const sha = sha256Buffer(zip);
  assert.equal(sha, crypto.createHash('sha256').update(zip).digest('hex'));

  const ok = await validateUpdatePackage(zipPath,
    { currentVersion: '0.3.0', expectedSha256: sha.toUpperCase() });
  assert.equal(ok.ok, true);
  assert.equal(ok.kind, 'zip');
  assert.equal(ok.rootPrefix, 'BrowserManager/');
  assert.equal(ok.sha256Match, true);
  assert.equal(ok.entryCount, 3);

  const badSha = await validateUpdatePackage(zipPath,
    { currentVersion: '0.3.0', expectedSha256: '0'.repeat(64) });
  assert.equal(badSha.ok, false);
  assert.equal(badSha.sha256Match, false);
});

test('validateUpdatePackage：zip-slip 条目拒绝', async () => {
  const dir = tmpDir();
  const zipPath = path.join(dir, 'evil.zip');
  fs.writeFileSync(zipPath, makeZip([
    { name: 'package.json', data: pkgJson('0.4.0') },
    { name: '../evil.txt', data: 'pwn' },
  ]));
  const r = await validateUpdatePackage(zipPath, { currentVersion: '0.3.0' });
  assert.equal(r.ok, false);
  assert.ok(r.errors.join().includes('越界'));
});

test('applyLocalUpdate：zip 解压到 staging + Windows 延迟脚本，安装目录不动', async () => {
  const base = tmpDir();
  const installDir = path.join(base, 'install');
  fs.mkdirSync(installDir, { recursive: true });
  fs.writeFileSync(path.join(installDir, 'package.json'), pkgJson('0.3.0'));
  fs.writeFileSync(path.join(installDir, 'sentinel.txt'), 'old');

  const zipPath = path.join(base, 'update.zip');
  fs.writeFileSync(zipPath, makeZip([
    { name: 'BrowserManager/package.json', data: pkgJson('0.4.0'), deflate: true },
    { name: 'BrowserManager/src/main.js', data: '// v0.4.0', deflate: true },
  ]));

  const r = await applyLocalUpdate(zipPath,
    { currentVersion: '0.3.0', installDir, platform: 'win32' });
  assert.equal(r.ok, true);
  assert.equal(r.version, '0.4.0');
  assert.equal(fs.readFileSync(path.join(r.payloadRoot, 'src', 'main.js'), 'utf8'), '// v0.4.0');
  assert.ok(r.scriptPath.endsWith('apply-update.ps1'));
  assert.ok(r.scriptContent.includes('robocopy'));
  assert.ok(r.scriptContent.includes('/XD data profiles'));
  assert.ok(r.steps.length >= 4);
  // 运行中程序目录绝不被覆盖
  assert.equal(fs.readFileSync(path.join(installDir, 'sentinel.txt'), 'utf8'), 'old');
  assert.equal(JSON.parse(fs.readFileSync(path.join(installDir, 'package.json'), 'utf8')).version, '0.3.0');
  assert.equal(fs.existsSync(path.join(installDir, 'src')), false);
});

test('applyLocalUpdate：目录包 + POSIX 脚本；校验失败不解压', async () => {
  const base = tmpDir();
  const installDir = path.join(base, 'install');
  fs.mkdirSync(installDir, { recursive: true });
  const pkgDir = path.join(base, 'pkg');
  fs.mkdirSync(path.join(pkgDir, 'src'), { recursive: true });
  fs.writeFileSync(path.join(pkgDir, 'package.json'), pkgJson('0.4.0'));
  fs.writeFileSync(path.join(pkgDir, 'src', 'main.js'), '// new');

  const r = await applyLocalUpdate(pkgDir,
    { currentVersion: '0.3.0', installDir, platform: 'linux' });
  assert.equal(r.ok, true);
  assert.ok(r.scriptPath.endsWith('apply-update.sh'));
  assert.ok(r.scriptContent.includes('--exclude=./data'));
  assert.equal(fs.readFileSync(path.join(r.payloadRoot, 'src', 'main.js'), 'utf8'), '// new');

  const fail = await applyLocalUpdate(pkgDir,
    { currentVersion: '0.9.0', installDir, platform: 'linux' });
  assert.equal(fail.ok, false);
  assert.ok(fail.error.includes('降级'));

  const noInstall = await applyLocalUpdate(pkgDir, { currentVersion: '0.3.0' });
  assert.equal(noInstall.ok, false);
});

test('buildReplaceScript：win32/posix 形态', () => {
  const win = buildReplaceScript({
    platform: 'win32', payloadRoot: 'C:\\staging\\app',
    installDir: 'C:\\Program Files\\BrowserManager', exeName: '浏览器管家.exe',
  });
  assert.equal(win.fileName, 'apply-update.ps1');
  assert.ok(win.content.includes('Get-Process'));
  assert.ok(win.content.includes('Start-Process'));
  const sh = buildReplaceScript({
    platform: 'linux', payloadRoot: '/tmp/staging/app', installDir: '/opt/app',
  });
  assert.equal(sh.fileName, 'apply-update.sh');
  assert.ok(sh.content.startsWith('#!/bin/sh'));
});

test('parseSha256Sums + downloadReleaseUpdate：下载并校验 SHA256', async () => {
  const zipBuf = Buffer.from('fake-zip-bytes');
  const sha = sha256Buffer(zipBuf);
  assert.equal(parseSha256Sums(`${sha}  FingerprintBrowserManager-0.6.3-win-x64.zip\n`,
    'FingerprintBrowserManager-0.6.3-win-x64.zip'), sha);
  assert.equal(parseSha256Sums('garbage', 'x.zip'), null);
  const check = { latestVersion: '0.6.3',
    asset: { name: 'FingerprintBrowserManager-0.6.3-win-x64.zip', downloadUrl: 'https://example.com/z.zip' },
    checksumAsset: { name: 'SHA256SUMS.txt', downloadUrl: 'https://example.com/SHA256SUMS.txt' } };
  const fetchImpl = async url => ({
    ok: true, status: 200, headers: { get: () => null },
    arrayBuffer: async () => (url.endsWith('SHA256SUMS.txt')
      ? Buffer.from(`${sha}  FingerprintBrowserManager-0.6.3-win-x64.zip\n`)
      : zipBuf),
  });
  const dir = tmpDir();
  const dl = await downloadReleaseUpdate(check, dir, { fetchImpl });
  assert.equal(dl.sha256, sha);
  assert.equal(fs.readFileSync(dl.zipPath).toString(), 'fake-zip-bytes');
  // 校验不符拒绝且不留包
  const badFetch = async url => ({
    ok: true, status: 200, headers: { get: () => null },
    arrayBuffer: async () => (url.endsWith('SHA256SUMS.txt')
      ? Buffer.from(`${'0'.repeat(64)}  FingerprintBrowserManager-0.6.3-win-x64.zip\n`)
      : zipBuf),
  });
  await assert.rejects(() => downloadReleaseUpdate(check, tmpDir(), { fetchImpl: badFetch }), /SHA256 校验不符/);
});

test('打包版 zip（exe+app.asar，无 package.json）也能校验通过', async () => {
  const dir = tmpDir();
  const zipPath = path.join(dir, 'FingerprintBrowserManager-0.6.5-win-x64.zip');
  fs.writeFileSync(zipPath, makeZip([
    { name: '指纹浏览器管家.exe', data: 'MZ-fake' },
    { name: 'resources/app.asar', data: 'asar-fake' },
    { name: 'icon.ico', data: 'ico' },
  ]));
  const v = await validateUpdatePackage(zipPath, { currentVersion: '0.6.3' });
  assert.equal(v.ok, true, v.errors.join(';'));
  assert.equal(v.version, '0.6.5');
  assert.equal(v.rootPrefix, '');
  const applied = await applyLocalUpdate(zipPath, {
    currentVersion: '0.6.3', installDir: path.join(dir, 'install'),
    stagingDir: path.join(dir, 'staging'), platform: 'win32' });
  assert.equal(applied.ok, true, applied.error);
  assert.ok(fs.existsSync(path.join(applied.payloadRoot, '指纹浏览器管家.exe')));
});
test('build/update-package.json 版本与 package.json 同步（旧版更新器靠它认包）', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'package.json'), 'utf8'));
  const upd = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'build', 'update-package.json'), 'utf8'));
  assert.equal(upd.name, pkg.name);
  assert.equal(upd.version, pkg.version);
});

test('Windows 替换脚本：PowerShell 隐藏运行、无 bat 乱码、自动重启自删', () => {
  const win = buildReplaceScript({ platform: 'win32',
    payloadRoot: 'C:\\staging', installDir: 'C:\\app', exeName: '指纹浏览器管家.exe' });
  assert.equal(win.fileName, 'apply-update.ps1');
  assert.ok(win.content.includes('Start-Process'));
  assert.ok(win.content.includes('Remove-Item -LiteralPath $PSCommandPath'));
  assert.ok(!win.content.includes('tasklist'));
  assert.ok(!win.content.includes('@echo off'));
});
