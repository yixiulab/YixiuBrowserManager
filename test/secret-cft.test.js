'use strict';
// secret-store + cft-manager 单测：全注入假 cipher/下载/解压，不联网、不下大文件。
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const {
  ENC_PREFIX, encryptSecrets, decryptSecrets, hasPlaintextSecrets,
  hasEncryptedSecrets, needsMigration, makeSafeStorageCipher, SecretStore,
} = require('../src/secret-store');
const {
  CFT_VERSION, platformFor, downloadUrl, installDirFor, executablePathFor,
  sha256File, extractZip, checkInstalled, createCftManager, ensureChromeForTesting,
} = require('../src/cft-manager');

// ---------- 假 cipher：可逆变换 + 计数，损坏密文抛错 ----------
function fakeCipher() {
  const calls = { encrypt: 0, decrypt: 0 };
  return {
    calls,
    encrypt(str) {
      calls.encrypt++;
      return Buffer.from('X' + str.split('').reverse().join(''), 'utf8').toString('base64');
    },
    decrypt(b64) {
      calls.decrypt++;
      const raw = Buffer.from(b64, 'base64').toString('utf8');
      if (!raw.startsWith('X')) throw new Error('bad ciphertext');
      return raw.slice(1).split('').reverse().join('');
    },
  };
}

function sampleStore() {
  return {
    seq: 2,
    envs: [
      { id: 1, name: '甲环境', proxy: { type: 'socks5', host: '1.2.3.4', port: 1080, username: 'u1', password: 'p@ss-甲', region: 'US' } },
      { id: 2, name: '乙环境', proxy: null },
      { id: 3, name: '丙环境', proxy: { type: 'http', host: '5.6.7.8', port: 8080, username: '', password: '', region: '' } },
    ],
    environments: [
      { id: 9, name: '丁环境', proxy: { type: 'http', host: '9.9.9.9', port: 80, username: 'u9', password: 'pw9', region: '' } },
    ],
    proxies: [
      { id: 1, type: 'http', host: '2.2.2.2', port: 3128, username: 'pu', password: 'pool-pw', region: 'IT', lastCheck: null },
      { id: 2, type: 'http', host: '3.3.3.3', port: 3128, username: '', password: '', region: '' },
    ],
  };
}

// ---------- secret-store ----------

test('secret: 加密 envs/environments/proxies，落盘无明文、形态 enc:v1:', () => {
  const cipher = fakeCipher();
  const store = sampleStore();
  const disk = encryptSecrets(store, cipher);
  assert.match(disk.envs[0].proxy.passwordEnc, /^enc:v1:[A-Za-z0-9+/=]+$/);
  assert.strictEqual('password' in disk.envs[0].proxy, false);
  assert.match(disk.environments[0].proxy.passwordEnc, /^enc:v1:/);
  assert.match(disk.proxies[0].passwordEnc, /^enc:v1:/);
  assert.strictEqual('password' in disk.proxies[0], false);
  // 空密码：不留 password/passwordEnc
  assert.strictEqual('password' in disk.envs[2].proxy, false);
  assert.strictEqual('passwordEnc' in disk.envs[2].proxy, false);
  assert.strictEqual('password' in disk.proxies[1], false);
  // 非秘密字段原样
  assert.strictEqual(disk.envs[0].proxy.username, 'u1');
  assert.strictEqual(disk.envs[0].proxy.host, '1.2.3.4');
  // 入参不被修改（内存明文保留）
  assert.strictEqual(store.envs[0].proxy.password, 'p@ss-甲');
  assert.strictEqual('passwordEnc' in store.envs[0].proxy, false);
  // 序列化后不含任何明文密码
  const json = JSON.stringify(disk);
  for (const pw of ['p@ss-甲', 'pw9', 'pool-pw']) assert.ok(!json.includes(pw), pw);
});

test('secret: 解密还原明文到内存，round-trip 一致', () => {
  const cipher = fakeCipher();
  const store = sampleStore();
  const back = decryptSecrets(encryptSecrets(store, cipher), cipher);
  assert.strictEqual(back.envs[0].proxy.password, 'p@ss-甲');
  assert.strictEqual(back.environments[0].proxy.password, 'pw9');
  assert.strictEqual(back.proxies[0].password, 'pool-pw');
  assert.strictEqual(back.envs[2].proxy.password, '');
  assert.strictEqual(back.proxies[1].password, '');
  assert.strictEqual('passwordEnc' in back.envs[0].proxy, false);
  assert.strictEqual(hasPlaintextSecrets(back), true);
  assert.strictEqual(hasEncryptedSecrets(encryptSecrets(store, cipher)), true);
});

test('secret: 幂等——已加密再加密不重复调用 cipher、不变样', () => {
  const cipher = fakeCipher();
  const disk1 = encryptSecrets(sampleStore(), cipher);
  const n = cipher.calls.encrypt;
  const disk2 = encryptSecrets(disk1, cipher);
  assert.strictEqual(cipher.calls.encrypt, n);
  assert.deepStrictEqual(disk2, disk1);
});

test('secret: 明文旧 store 迁移——needsMigration 判定 + 解密直通 + 加密落盘', () => {
  const cipher = fakeCipher();
  const legacy = sampleStore();
  assert.strictEqual(needsMigration(legacy), true);
  const loaded = decryptSecrets(legacy, cipher); // 明文直通，不报错
  assert.strictEqual(loaded.envs[0].proxy.password, 'p@ss-甲');
  const migrated = encryptSecrets(loaded, cipher);
  assert.strictEqual(needsMigration(migrated), false);
  assert.strictEqual(hasPlaintextSecrets(migrated), false);
});

test('secret: 无 cipher 有明文 -> 明确报错不静默明文；allowPlaintext 仅测试降级', () => {
  assert.throws(() => encryptSecrets(sampleStore(), null),
    e => e.code === 'SECRET_CIPHER_UNAVAILABLE');
  const plain = encryptSecrets(sampleStore(), null, { allowPlaintext: true });
  assert.strictEqual(plain.envs[0].proxy.password, 'p@ss-甲');
  // 全部已加密/无密码时无 cipher 也可通过（无明文可泄漏）
  const cipher = fakeCipher();
  const disk = encryptSecrets(sampleStore(), cipher);
  assert.deepStrictEqual(encryptSecrets(disk, null), disk);
  // 解密方向：有密文无 cipher 必须报错，allowPlaintext 不绕过
  assert.throws(() => decryptSecrets(disk, null),
    e => e.code === 'SECRET_CIPHER_UNAVAILABLE');
  assert.throws(() => decryptSecrets(disk, null, { allowPlaintext: true }),
    e => e.code === 'SECRET_CIPHER_UNAVAILABLE');
});

test('secret: 损坏密文报错标明环境名且不泄漏值', () => {
  const cipher = fakeCipher();
  const disk = encryptSecrets(sampleStore(), cipher);
  // 合法 base64 但内容损坏
  disk.envs[0].proxy.passwordEnc = ENC_PREFIX + Buffer.from('garbage!!').toString('base64');
  assert.throws(() => decryptSecrets(disk, cipher), e => {
    assert.strictEqual(e.code, 'SECRET_DECRYPT_FAILED');
    assert.ok(e.message.includes('甲环境'), e.message);
    assert.ok(!e.message.includes('garbage'), e.message);
    assert.ok(!e.message.includes('p@ss'), e.message);
    return true;
  });
  // 格式损坏（非 enc:v1: / 非 base64）
  const disk2 = encryptSecrets(sampleStore(), cipher);
  disk2.proxies[0].passwordEnc = 'enc:v1:not!!base64';
  assert.throws(() => decryptSecrets(disk2, cipher),
    e => e.code === 'SECRET_CIPHERTEXT_CORRUPT' && e.message.includes('代理池#1'));
  const disk3 = encryptSecrets(sampleStore(), cipher);
  disk3.envs[0].proxy.passwordEnc = 'plain-lookalike';
  assert.throws(() => encryptSecrets(disk3, cipher),
    e => e.code === 'SECRET_CIPHERTEXT_CORRUPT' && e.message.includes('甲环境'));
});

test('secret: 明文与密文并存时明文为准（刚编辑过）', () => {
  const cipher = fakeCipher();
  const disk = encryptSecrets(sampleStore(), cipher);
  disk.envs[0].proxy.password = 'new-pw';
  const redisk = encryptSecrets(disk, cipher);
  assert.strictEqual('password' in redisk.envs[0].proxy, false);
  assert.strictEqual(decryptSecrets(redisk, cipher).envs[0].proxy.password, 'new-pw');
  const loaded = decryptSecrets(disk, cipher);
  assert.strictEqual(loaded.envs[0].proxy.password, 'new-pw');
  assert.strictEqual('passwordEnc' in loaded.envs[0].proxy, false);
});

test('secret: cipher 抛错/返回垃圾 -> 标明位置的错误，不泄漏明文', () => {
  const boom = { encrypt() { throw new Error('keychain locked'); }, decrypt() { throw new Error('x'); } };
  assert.throws(() => encryptSecrets(sampleStore(), boom), e => {
    assert.strictEqual(e.code, 'SECRET_ENCRYPT_FAILED');
    assert.ok(e.message.includes('甲环境'));
    assert.ok(!e.message.includes('p@ss'));
    return true;
  });
  const junk = { encrypt: () => '!!!', decrypt: () => 42 };
  assert.throws(() => encryptSecrets(sampleStore(), junk),
    e => e.code === 'SECRET_ENCRYPT_FAILED');
});

test('secret: makeSafeStorageCipher 适配 + 不可用返回 null；SecretStore 类封装', () => {
  const fakeSafe = {
    isEncryptionAvailable: () => true,
    encryptString: s => Buffer.from('SS:' + s, 'utf8'),
    decryptString: buf => {
      const s = buf.toString('utf8');
      if (!s.startsWith('SS:')) throw new Error('bad');
      return s.slice(3);
    },
  };
  const cipher = makeSafeStorageCipher(fakeSafe);
  const disk = encryptSecrets(sampleStore(), cipher);
  assert.strictEqual(decryptSecrets(disk, cipher).proxies[0].password, 'pool-pw');
  assert.strictEqual(makeSafeStorageCipher({ isEncryptionAvailable: () => false }), null);
  assert.strictEqual(makeSafeStorageCipher(null), null);

  const ss = new SecretStore({ cipher: fakeCipher() });
  assert.strictEqual(ss.needsMigration(sampleStore()), true);
  const back = ss.decrypt(ss.encrypt(sampleStore()));
  assert.strictEqual(back.envs[0].proxy.password, 'p@ss-甲');
  assert.throws(() => new SecretStore({ cipher: {} }), TypeError);
  assert.throws(() => encryptSecrets(null, fakeCipher()), TypeError);
});

// ---------- cft-manager ----------

function tmpDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cft-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const FAKE_ZIP = Buffer.from('fake-cft-zip-bytes-159');
const FAKE_SHA = crypto.createHash('sha256').update(FAKE_ZIP).digest('hex');

// 假下载：把 FAKE_ZIP 写到 dest；可改内容/抛错。
function fakeDownload({ bytes = FAKE_ZIP, fail = null, calls } = {}) {
  return async (url, dest) => {
    if (calls) calls.push(url);
    if (fail) { fs.writeFileSync(dest, Buffer.from('partial')); throw fail; }
    fs.writeFileSync(dest, bytes);
  };
}

// 假解压 exec：按命令形态在目标目录造 chrome-<platform>/ 可执行文件。
function fakeExec({ calls, fail = null } = {}) {
  return async (cmd, args) => {
    if (calls) calls.push({ cmd, args });
    if (fail) throw fail;
    let dest;
    if (cmd === 'powershell.exe') {
      const m = args[args.length - 1].match(/-DestinationPath '([^']+)'/);
      dest = m[1];
      const dir = path.join(dest, 'chrome-win64');
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, 'chrome.exe'), 'MZ-fake');
    } else if (cmd === 'unzip') {
      dest = args[args.indexOf('-d') + 1];
      const dir = path.join(dest, 'chrome-linux64');
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, 'chrome'), 'ELF-fake');
    } else if (cmd === 'tar') {
      dest = args[args.indexOf('-C') + 1];
      const dir = path.join(dest, 'chrome-linux64');
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, 'chrome'), 'ELF-fake');
    }
    return { stdout: '', stderr: '' };
  };
}

function leftovers(installDir) {
  if (!fs.existsSync(installDir)) return [];
  return fs.readdirSync(installDir).filter(n => n.includes('.part-') || n.startsWith('.extract-') || n.startsWith('.old-'));
}

test('cft: 平台映射 / URL / 路径（锁定版本 159.0.8154.112）', () => {
  assert.strictEqual(CFT_VERSION, '159.0.8154.112');
  assert.strictEqual(platformFor('win32', 'x64'), 'win64');
  assert.strictEqual(platformFor('linux', 'x64'), 'linux64');
  assert.strictEqual(platformFor('darwin', 'arm64'), 'mac-arm64');
  assert.strictEqual(platformFor('darwin', 'x64'), 'mac-x64');
  assert.throws(() => platformFor('linux', 'arm64'), e => e.code === 'CFT_UNSUPPORTED_PLATFORM');
  assert.strictEqual(downloadUrl(CFT_VERSION, 'win64'),
    'https://storage.googleapis.com/chrome-for-testing-public/159.0.8154.112/win64/chrome-win64.zip');
  assert.strictEqual(installDirFor('/data'), path.join('/data', 'cft', CFT_VERSION));
  assert.strictEqual(executablePathFor('/data', CFT_VERSION, 'win64'),
    path.join('/data', 'cft', CFT_VERSION, 'chrome-win64', 'chrome.exe'));
  assert.strictEqual(executablePathFor('/data', CFT_VERSION, 'linux64'),
    path.join('/data', 'cft', CFT_VERSION, 'chrome-linux64', 'chrome'));
  assert.ok(executablePathFor('/data', CFT_VERSION, 'mac-arm64')
    .endsWith(path.join('Google Chrome for Testing.app', 'Contents', 'MacOS', 'Google Chrome for Testing')));
});

test('cft: sha256File 已知向量', async (t) => {
  const dir = tmpDir(t);
  const f = path.join(dir, 'a.bin');
  fs.writeFileSync(f, 'abc');
  assert.strictEqual(await sha256File(f),
    'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
});

test('cft: 首次 ensure 下载+校验+解压+manifest+sha 记录；二次零下载', async (t) => {
  const dataDir = tmpDir(t);
  const dlCalls = [], execCalls = [];
  const mgr = createCftManager({
    dataDir, platform: 'linux64',
    downloadImpl: fakeDownload({ calls: dlCalls }),
    execImpl: fakeExec({ calls: execCalls }),
  });
  assert.strictEqual(mgr.checkInstalled().reason, 'not-installed');
  const r1 = await mgr.ensureInstalled();
  assert.strictEqual(r1.downloaded, true);
  assert.strictEqual(r1.sha256, FAKE_SHA);
  assert.strictEqual(r1.executablePath, executablePathFor(dataDir, CFT_VERSION, 'linux64'));
  assert.ok(fs.existsSync(r1.executablePath));
  assert.strictEqual(dlCalls.length, 1);
  assert.ok(dlCalls[0].endsWith('/linux64/chrome-linux64.zip'));
  assert.strictEqual(execCalls[0].cmd, 'unzip');
  const installDir = installDirFor(dataDir);
  const manifest = JSON.parse(fs.readFileSync(path.join(installDir, 'install.json'), 'utf8'));
  assert.strictEqual(manifest.version, CFT_VERSION);
  assert.strictEqual(manifest.platform, 'linux64');
  assert.strictEqual(manifest.sha256, FAKE_SHA);
  assert.ok(fs.readFileSync(path.join(installDir, 'chrome-linux64.zip.sha256'), 'utf8').includes(FAKE_SHA));
  assert.deepStrictEqual(leftovers(installDir), []);

  const r2 = await mgr.ensureInstalled();
  assert.strictEqual(r2.downloaded, false);
  assert.strictEqual(r2.executablePath, r1.executablePath);
  assert.strictEqual(dlCalls.length, 1, '已装不应再下载');
  assert.strictEqual(checkInstalled({ dataDir, platform: 'linux64' }).installed, true);
});

test('cft: Windows 走 PowerShell Expand-Archive', async (t) => {
  const dataDir = tmpDir(t);
  const execCalls = [];
  const r = await ensureChromeForTesting({
    dataDir, platform: 'win64',
    downloadImpl: fakeDownload(), execImpl: fakeExec({ calls: execCalls }),
  });
  assert.ok(r.executablePath.endsWith(path.join('chrome-win64', 'chrome.exe')));
  assert.strictEqual(execCalls[0].cmd, 'powershell.exe');
  assert.ok(execCalls[0].args.join(' ').includes('Expand-Archive'));
});

test('cft: expectedSha256 不符 -> 报错清理残件、不留安装', async (t) => {
  const dataDir = tmpDir(t);
  const mgr = createCftManager({
    dataDir, platform: 'linux64',
    downloadImpl: fakeDownload(), execImpl: fakeExec(),
  });
  await assert.rejects(
    mgr.ensureInstalled({ expectedSha256: '0'.repeat(64) }),
    e => e.code === 'CFT_SHA256_MISMATCH' && e.actualSha256 === FAKE_SHA);
  assert.strictEqual(mgr.checkInstalled().installed, false);
  assert.deepStrictEqual(leftovers(installDirFor(dataDir)), []);
});

test('cft: 后续下载与 .sha256 记录不符 -> 报错且旧安装完好', async (t) => {
  const dataDir = tmpDir(t);
  const good = createCftManager({
    dataDir, platform: 'linux64', downloadImpl: fakeDownload(), execImpl: fakeExec(),
  });
  const r1 = await good.ensureInstalled();
  const tampered = createCftManager({
    dataDir, platform: 'linux64',
    downloadImpl: fakeDownload({ bytes: Buffer.from('tampered-zip') }),
    execImpl: fakeExec(),
  });
  await assert.rejects(tampered.ensureInstalled({ force: true }),
    e => e.code === 'CFT_SHA256_MISMATCH' && e.expectedSha256 === FAKE_SHA);
  const after = tampered.checkInstalled();
  assert.strictEqual(after.installed, true);
  assert.strictEqual(fs.readFileSync(r1.executablePath, 'utf8'), 'ELF-fake');
  assert.deepStrictEqual(leftovers(installDirFor(dataDir)), []);
  // 显式给新 expectedSha256 可覆盖记录并更新
  const newSha = crypto.createHash('sha256').update('tampered-zip').digest('hex');
  const r2 = await tampered.ensureInstalled({ force: true, expectedSha256: newSha });
  assert.strictEqual(r2.sha256, newSha);
  assert.ok(fs.readFileSync(path.join(installDirFor(dataDir), 'chrome-linux64.zip.sha256'), 'utf8').includes(newSha));
});

test('cft: 下载失败 / 解压失败清理残件', async (t) => {
  const dataDir = tmpDir(t);
  const dlFail = createCftManager({
    dataDir, platform: 'linux64',
    downloadImpl: fakeDownload({ fail: new Error('network down') }),
    execImpl: fakeExec(),
  });
  await assert.rejects(dlFail.ensureInstalled(), /network down/);
  assert.deepStrictEqual(leftovers(installDirFor(dataDir)), []);
  assert.strictEqual(dlFail.checkInstalled().installed, false);

  const dataDir2 = tmpDir(t);
  const exFail = createCftManager({
    dataDir: dataDir2, platform: 'linux64',
    downloadImpl: fakeDownload(),
    execImpl: fakeExec({ fail: new Error('unzip corrupt') }),
  });
  await assert.rejects(exFail.ensureInstalled(), /unzip corrupt/);
  assert.deepStrictEqual(leftovers(installDirFor(dataDir2)), []);
  assert.strictEqual(exFail.checkInstalled().installed, false);
});

test('cft: 版本/平台不符判定为未装并重下；manifest 缺失亦然', async (t) => {
  const dataDir = tmpDir(t);
  const dlCalls = [];
  const mgr = createCftManager({
    dataDir, platform: 'linux64',
    downloadImpl: fakeDownload({ calls: dlCalls }), execImpl: fakeExec(),
  });
  await mgr.ensureInstalled();
  const manifestFile = path.join(installDirFor(dataDir), 'install.json');

  const m = JSON.parse(fs.readFileSync(manifestFile, 'utf8'));
  fs.writeFileSync(manifestFile, JSON.stringify({ ...m, version: '150.0.0.0' }));
  assert.strictEqual(mgr.checkInstalled().reason, 'version-mismatch');
  const r = await mgr.ensureInstalled();
  assert.strictEqual(r.downloaded, true);
  assert.strictEqual(r.reason, 'version-mismatch');
  assert.strictEqual(dlCalls.length, 2);

  fs.writeFileSync(manifestFile, JSON.stringify({ ...m, platform: 'win64' }));
  assert.strictEqual(mgr.checkInstalled().reason, 'platform-mismatch');

  fs.rmSync(manifestFile);
  assert.strictEqual(mgr.checkInstalled().reason, 'manifest-missing');

  // 请求别的版本 -> 独立目录、未装
  assert.strictEqual(
    checkInstalled({ dataDir, version: '160.0.0.0', platform: 'linux64' }).reason,
    'not-installed');
});

test('cft: extractZip unzip 缺失回退 tar；其它错误不回退', async (t) => {
  const dir = tmpDir(t);
  const zip = path.join(dir, 'x.zip');
  fs.writeFileSync(zip, FAKE_ZIP);
  const calls = [];
  const enoent = Object.assign(new Error('spawn unzip ENOENT'), { code: 'ENOENT' });
  await extractZip(zip, path.join(dir, 'out'), {
    platform: 'linux64',
    execImpl: async (cmd, args) => {
      calls.push(cmd);
      if (cmd === 'unzip') throw enoent;
      return fakeExec()(cmd, args);
    },
  });
  assert.deepStrictEqual(calls, ['unzip', 'tar']);
  assert.ok(fs.existsSync(path.join(dir, 'out', 'chrome-linux64', 'chrome')));

  const calls2 = [];
  await assert.rejects(extractZip(zip, path.join(dir, 'out2'), {
    platform: 'linux64',
    execImpl: async (cmd) => { calls2.push(cmd); throw new Error('corrupt zip'); },
  }), /corrupt zip/);
  assert.deepStrictEqual(calls2, ['unzip']);
});
