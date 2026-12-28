'use strict';
// 指纹浏览器管家 · 同步目录部署目标（第四阶段子任务B）
// 三种目标：local（本机目录）/ nas（UNC 共享或已挂载路径）/ vps-sftp（执行机 VPS）。
// 纯 Node、零依赖。安全边界：
//  - vps-sftp 只做配置格式校验 + 生成待配置清单与连通测试命令说明，
//    绝不发起网络连接、绝不连接或改动任何生产服务、绝不保存密码
//    （配置里出现 password/passphrase/token 等字段一律报错并从 normalized 中剔除，
//     认证走 SSH 密钥，密钥口令如需保管走保险库，不进本配置）。
//  - local/nas 的连通测试只在目标目录写/读/删一个探针文件，不碰同步数据本身。
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const TARGET_TYPES = ['local', 'nas', 'vps-sftp'];
const SECRET_FIELDS = ['password', 'passphrase', 'token', 'secret', 'privateKey'];
const DEFAULT_SYNC_SUBDIR = 'sync';

// ---------- 工具 ----------
function isUncPath(p) {
  return typeof p === 'string' && /^\\\\[^\\]+\\[^\\]+/.test(p);
}
function isWindowsAbsPath(p) {
  return typeof p === 'string' && /^[a-zA-Z]:[\\/]/.test(p);
}
function isPosixAbsPath(p) {
  return typeof p === 'string' && p.startsWith('/');
}
function isAbsPath(p) {
  return isUncPath(p) || isWindowsAbsPath(p) || isPosixAbsPath(p);
}
// 主机名 / IPv4 / IPv6（裸地址，不带端口）格式校验；占位符 <...> 视为未填写。
function isValidHost(host) {
  if (typeof host !== 'string' || !host.trim()) return false;
  const h = host.trim();
  if (/[<>\s]/.test(h)) return false;
  if (/^(\d{1,3}\.){3}\d{1,3}$/.test(h)) {
    return h.split('.').every((n) => Number(n) <= 255);
  }
  if (h.includes(':')) { // IPv6 粗校验：只允许 hex、冒号、点
    return /^[0-9a-fA-F:.]+$/.test(h) && h.split(':').length >= 3;
  }
  return /^[a-zA-Z0-9]([a-zA-Z0-9-]*[a-zA-Z0-9])?(\.[a-zA-Z0-9]([a-zA-Z0-9-]*[a-zA-Z0-9])?)*$/.test(h);
}
function isPlaceholder(v) {
  return typeof v === 'string' && /<[^>]+>/.test(v);
}

// 剔除一切秘密字段，返回可安全落盘/展示的配置副本。
function sanitizeConfig(cfg) {
  if (!cfg || typeof cfg !== 'object') return {};
  const out = {};
  for (const [k, v] of Object.entries(cfg)) {
    if (SECRET_FIELDS.includes(k)) continue;
    out[k] = v;
  }
  return out;
}

// ---------- 配置校验 ----------
// validateTarget(cfg) -> { ok, errors:[{field,code,message}], warnings:[{field,code,message}], normalized }
// normalized 为补齐默认值、剔除秘密字段后的配置；ok=false 时 normalized 仍给出（便于设置页回显）。
function validateTarget(cfg) {
  const errors = [];
  const warnings = [];
  const err = (field, code, message) => errors.push({ field, code, message });
  const warn = (field, code, message) => warnings.push({ field, code, message });

  if (!cfg || typeof cfg !== 'object' || Array.isArray(cfg)) {
    err('type', 'config-not-object', '同步目标配置必须是对象');
    return { ok: false, errors, warnings, normalized: { type: 'local', path: '' } };
  }
  for (const f of SECRET_FIELDS) {
    if (cfg[f] !== undefined && cfg[f] !== '') {
      err(f, 'secret-not-stored', `配置不保存 ${f}：SFTP 认证走 SSH 密钥，口令类秘密只放保险库`);
    }
  }
  const type = cfg.type;
  if (!TARGET_TYPES.includes(type)) {
    err('type', 'unknown-type', `同步目标类型必须是 ${TARGET_TYPES.join(' / ')} 之一`);
    return { ok: false, errors, warnings, normalized: sanitizeConfig(cfg) };
  }

  let normalized;
  if (type === 'local') {
    const p = typeof cfg.path === 'string' ? cfg.path.trim() : '';
    if (cfg.path !== undefined && typeof cfg.path !== 'string') {
      err('path', 'path-not-string', '本机同步目录路径必须是字符串（留空 = 数据目录下 sync）');
    }
    if (p.includes('\0')) err('path', 'path-invalid-char', '路径含非法字符');
    if (p && !isAbsPath(p)) {
      warn('path', 'path-relative', '路径是相对路径，将相对于数据目录解析；建议填绝对路径');
    }
    normalized = { type, path: p };
  } else if (type === 'nas') {
    const p = typeof cfg.path === 'string' ? cfg.path.trim() : '';
    if (!p) {
      err('path', 'path-required', 'NAS 目标必须填共享路径，如 \\\\NAS主机名\\共享名\\browser-manager-sync 或已挂载的盘符/挂载点路径');
    } else if (p.includes('\0')) {
      err('path', 'path-invalid-char', '路径含非法字符');
    } else if (!isAbsPath(p)) {
      err('path', 'path-not-absolute', 'NAS 路径必须是 UNC 路径（\\\\主机\\共享\\...）或已挂载的绝对路径');
    } else if (isUncPath(p) && p.replace(/^\\\\/, '').split('\\').filter(Boolean).length < 2) {
      err('path', 'unc-incomplete', 'UNC 路径至少要到共享名一层：\\\\主机\\共享名');
    }
    if (isPlaceholder(p)) warn('path', 'path-placeholder', '路径里还有占位符，请替换成真实 NAS 地址');
    normalized = { type, path: p };
  } else { // vps-sftp
    const host = typeof cfg.host === 'string' ? cfg.host.trim() : '';
    const user = typeof cfg.user === 'string' ? cfg.user.trim() : '';
    const remotePath = typeof cfg.remotePath === 'string' ? cfg.remotePath.trim() : '';
    const keyPath = typeof cfg.keyPath === 'string' ? cfg.keyPath.trim() : '';
    let port = cfg.port === undefined || cfg.port === '' ? 22 : Number(cfg.port);

    if (!host) err('host', 'host-required', 'VPS SFTP 必须填主机地址（IP 或域名）');
    else if (isPlaceholder(host)) err('host', 'host-placeholder', '主机地址还是占位符，请填执行机 VPS 的真实地址');
    else if (!isValidHost(host)) err('host', 'host-invalid', '主机地址格式不对（应为 IP 或域名，不带端口/协议）');

    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      err('port', 'port-invalid', 'SSH 端口必须是 1-65535 的整数');
      port = 22;
    }
    if (!user) err('user', 'user-required', 'VPS SFTP 必须填 SSH 用户名');
    else if (isPlaceholder(user)) err('user', 'user-placeholder', '用户名还是占位符，请填真实 SSH 用户名');
    else if (!/^[a-zA-Z0-9._-]+$/.test(user)) err('user', 'user-invalid', 'SSH 用户名只能含字母、数字、点、下划线、连字符');

    if (!remotePath) err('remotePath', 'remote-path-required', '必须填 VPS 上的远程同步目录（绝对路径）');
    else if (!isPosixAbsPath(remotePath)) err('remotePath', 'remote-path-not-absolute', '远程目录必须是 Linux 绝对路径（以 / 开头），不要用 ~');
    else if (remotePath.includes('..')) err('remotePath', 'remote-path-traversal', '远程目录不能含 ..');
    else if (remotePath === '/') err('remotePath', 'remote-path-root', '远程目录不能直接用根目录 /，请建专用子目录');

    if (keyPath && !isAbsPath(keyPath)) {
      warn('keyPath', 'key-path-relative', 'SSH 私钥路径建议填绝对路径；留空则用系统默认密钥（~/.ssh/id_ed25519 等）');
    }
    normalized = { type, host, port, user, remotePath, keyPath, auth: 'ssh-key' };
  }

  return { ok: errors.length === 0, errors, warnings, normalized };
}

// ---------- 解析实际同步目录 ----------
// resolveSyncDir(cfg, dataDir) -> { type, dir, isRemote, remote }
//  local：path 为空 -> <dataDir>/sync；相对路径相对于 dataDir；绝对路径原样。
//  nas：dir = 配置的 UNC/挂载路径（原样保留，Windows 下 fs 直接可用）。
//  vps-sftp：dir = null（本机没有对应目录，同步引擎走 SFTP），remote 给连接参数（无秘密）。
// 配置不合法时抛错（message 汇总 errors），调用方应先 validateTarget 给用户看。
function resolveSyncDir(cfg, dataDir) {
  const v = validateTarget(cfg);
  if (!v.ok) {
    throw new Error('同步目标配置不合法：' + v.errors.map((e) => e.message).join('；'));
  }
  const c = v.normalized;
  if (c.type === 'local') {
    if (!c.path) {
      if (!dataDir) throw new Error('本机同步目录留空时必须提供 dataDir');
      return { type: c.type, dir: path.join(dataDir, DEFAULT_SYNC_SUBDIR), isRemote: false, remote: null };
    }
    const dir = isAbsPath(c.path) ? c.path
      : path.join(dataDir || process.cwd(), c.path);
    return { type: c.type, dir, isRemote: false, remote: null };
  }
  if (c.type === 'nas') {
    return { type: c.type, dir: c.path, isRemote: false, remote: null };
  }
  return {
    type: c.type, dir: null, isRemote: true,
    remote: { host: c.host, port: c.port, user: c.user, remotePath: c.remotePath, keyPath: c.keyPath, auth: 'ssh-key' },
  };
}

// ---------- 连通测试 ----------
// testConnectivity(cfg, opts?) -> Promise<{
//   ok, type, tested, latencyMs, writable, readable, dir, error,
//   checklist?, commands?  // 仅 vps-sftp
// }>
// local/nas：建目录 -> 写探针文件 -> 读回校验 -> 删除，测总延迟。opts: { dataDir, timeoutMs=15000 }
//   （NAS 掉线时 UNC 访问可能长时间挂起，timeoutMs 到点先返回超时结果，底层 fs 操作无法取消但结果已定。探针文件名带随机后缀，不与同步数据冲突。）
// vps-sftp：不发起任何网络连接。只校验格式，返回待配置清单 + 可手动执行的测试命令说明。
async function testConnectivity(cfg, opts = {}) {
  const v = validateTarget(cfg);
  const type = cfg && cfg.type;
  if (!v.ok) {
    return {
      ok: false, type: type || null, tested: false, latencyMs: null,
      writable: false, readable: false, dir: null,
      error: v.errors.map((e) => e.message).join('；'),
      errors: v.errors,
    };
  }
  const c = v.normalized;

  if (c.type === 'vps-sftp') {
    return {
      ok: true, type: c.type, tested: false, latencyMs: null,
      writable: null, readable: null, dir: null, error: null,
      note: 'SFTP 目标不在程序内直连测试（不存密码、不碰生产服务）；请按清单配好 SSH 密钥后，用下面命令手动验证。',
      checklist: sftpChecklist(c),
      commands: sftpTestCommands(c),
    };
  }

  const { dir } = resolveSyncDir(c, opts.dataDir);
  const timeoutMs = opts.timeoutMs ?? 15000;
  const probeName = `.bm-probe-${crypto.randomBytes(6).toString('hex')}.tmp`;
  const probePath = path.join(dir, probeName);
  const token = crypto.randomBytes(16).toString('hex');
  const started = Date.now();

  const probe = (async () => {
    await fs.promises.mkdir(dir, { recursive: true });
    await fs.promises.writeFile(probePath, token, 'utf8');
    const back = await fs.promises.readFile(probePath, 'utf8');
    if (back !== token) throw new Error('探针文件读回内容不一致（共享可能只读或缓存异常）');
    await fs.promises.unlink(probePath);
  })();

  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`连通测试超时（${timeoutMs}ms）：目录不可达，NAS 可能离线或未挂载`)), timeoutMs);
  });
  try {
    await Promise.race([probe, timeout]);
    return {
      ok: true, type: c.type, tested: true, latencyMs: Date.now() - started,
      writable: true, readable: true, dir, error: null,
    };
  } catch (e) {
    // 尽力清理探针残留（超时场景底层操作可能稍后才完成，清理失败不掩盖主错误）
    fs.promises.unlink(probePath).catch(() => {});
    return {
      ok: false, type: c.type, tested: true, latencyMs: Date.now() - started,
      writable: false, readable: false, dir,
      error: e && e.message ? e.message : String(e),
    };
  } finally {
    clearTimeout(timer);
  }
}

// SFTP 待配置清单（设置页直接展示；不含任何真实地址/秘密，值来自用户配置）
function sftpChecklist(c) {
  return [
    `在执行机 VPS 上建专用同步目录：${c.remotePath}（属主为 ${c.user}，权限 700）`,
    '本机生成 SSH 密钥对（已有可跳过）：ssh-keygen -t ed25519',
    `把本机公钥加到 VPS 的 ~${c.user}/.ssh/authorized_keys（不要把私钥/密码发到任何地方）`,
    c.keyPath
      ? `确认私钥路径存在：${c.keyPath}`
      : '私钥用系统默认位置（~/.ssh/id_ed25519）；如用其他路径，在设置里填 keyPath',
    '先手动跑一遍下面的测试命令，确认免密登录 + 目录可写，再在程序里启用 SFTP 同步',
    '同步内容全是 E2EE 密文，VPS 上只存密文；但仍建议该目录只给同步专用账号访问',
  ];
}
// 可手动执行的连通测试命令（说明性质，本模块不执行）
function sftpTestCommands(c) {
  const keyArg = c.keyPath ? ` -i "${c.keyPath}"` : '';
  const dest = `${c.user}@${c.host}`;
  return [
    {
      label: '免密登录 + 远程目录可写测试',
      command: `ssh -p ${c.port}${keyArg} ${dest} "mkdir -p ${c.remotePath} && touch ${c.remotePath}/.bm-probe && rm ${c.remotePath}/.bm-probe && echo OK"`,
    },
    {
      label: 'SFTP 交互验证（进去后 ls / put 一个小文件试试）',
      command: `sftp -P ${c.port}${keyArg} ${dest}:${c.remotePath}`,
    },
    {
      label: 'Windows 本机若无 ssh/sftp，先装 OpenSSH 客户端（设置→可选功能）',
      command: 'ssh -V',
    },
  ];
}

// ---------- 设置页结构与一键预设 ----------
// 每种目标的字段定义，设置页可直接渲染表单。
const TARGET_FIELDS = {
  local: [
    { key: 'path', label: '本机同步目录', input: 'text', required: false,
      placeholder: '留空 = 数据目录下的 sync 文件夹',
      hint: '适合单机使用或靠网盘软件同步该目录；多台电脑共用请选 NAS / VPS' },
  ],
  nas: [
    { key: 'path', label: 'NAS 共享路径', input: 'text', required: true,
      placeholder: '\\\\NAS主机名\\共享名\\browser-manager-sync',
      hint: 'UNC 路径或已映射的盘符/挂载点路径；各台电脑填同一个共享即可互通' },
  ],
  'vps-sftp': [
    { key: 'host', label: 'VPS 地址', input: 'text', required: true,
      placeholder: '<执行机VPS地址>', hint: 'IP 或域名，不带端口' },
    { key: 'port', label: 'SSH 端口', input: 'number', required: false,
      placeholder: '22', hint: '默认 22' },
    { key: 'user', label: 'SSH 用户名', input: 'text', required: true,
      placeholder: '<用户名>', hint: '建议用同步专用账号' },
    { key: 'remotePath', label: '远程同步目录', input: 'text', required: true,
      placeholder: '/opt/browser-manager-sync', hint: 'Linux 绝对路径，程序不自动在服务器上建目录之外的任何改动' },
    { key: 'keyPath', label: 'SSH 私钥路径（可选）', input: 'text', required: false,
      placeholder: '留空 = 系统默认密钥', hint: '只填路径，绝不填密码；认证走 SSH 密钥' },
  ],
};

// 一键配置预设：VPS 地址/用户名一律占位符，不写任何真实 IP。
// getPresets() 每次返回深拷贝，设置页可直接改。
function getPresets() {
  return [
    {
      id: 'local-default',
      label: '本机目录（单机）',
      description: '同步包存在本机数据目录下，零配置；换电脑需手动拷目录或改选 NAS/VPS。',
      config: { type: 'local', path: '' },
      fields: TARGET_FIELDS.local,
    },
    {
      id: 'nas-share',
      label: 'NAS 共享（局域网多机）',
      description: '同步包放 NAS 共享文件夹，局域网内各台电脑填同一路径即可互通。',
      config: { type: 'nas', path: '\\\\<NAS主机名>\\<共享名>\\browser-manager-sync' },
      fields: TARGET_FIELDS.nas,
    },
    {
      id: 'vps-sftp-executor',
      label: '执行机 VPS SFTP（跨网络多机）',
      description: '同步包经 SFTP 放执行机 VPS，SSH 密钥认证、不存密码；填好地址后按待配置清单配密钥。',
      config: {
        type: 'vps-sftp', host: '<执行机VPS地址>', port: 22,
        user: '<用户名>', remotePath: '/opt/browser-manager-sync', keyPath: '',
      },
      fields: TARGET_FIELDS['vps-sftp'],
    },
  ].map((p) => JSON.parse(JSON.stringify(p)));
}

// 设置页一句话摘要（不含秘密）
function describeTarget(cfg) {
  const v = validateTarget(cfg);
  const c = v.normalized;
  if (!c || !c.type) return '未配置同步目标';
  if (c.type === 'local') return c.path ? `本机目录：${c.path}` : '本机目录：数据目录下 sync';
  if (c.type === 'nas') return `NAS 共享：${c.path || '（未填路径）'}`;
  if (c.type === 'vps-sftp') {
    return `VPS SFTP：${c.user || '<用户名>'}@${c.host || '<执行机VPS地址>'}:${c.port}${c.remotePath || ''}`;
  }
  return '未配置同步目标';
}

module.exports = {
  TARGET_TYPES,
  TARGET_FIELDS,
  DEFAULT_SYNC_SUBDIR,
  validateTarget,
  resolveSyncDir,
  testConnectivity,
  getPresets,
  sanitizeConfig,
  describeTarget,
  isUncPath,
  isValidHost,
};
