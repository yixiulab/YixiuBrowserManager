'use strict';
// 代理账密加密落盘（纯 Node，无 Electron 依赖）。
//
// 设计：内存里 store 保持明文 password（core.js 现有逻辑不变），只在落盘/读盘
// 边界做转换：
//   save:  fs.writeFileSync(file, JSON.stringify(encryptSecrets(store.data, cipher)))
//   load:  store.data = decryptSecrets(JSON.parse(raw), cipher)
// cipher 由 main 注入，形态 { encrypt(str)->base64, decrypt(base64)->str }，
// Electron safeStorage 用 makeSafeStorageCipher(safeStorage) 适配。
//
// 落盘形态：passwordEnc = 'enc:v1:<base64>'，且删除明文 password 字段。
// 覆盖位置：
//   data.envs[].proxy.password        （core.js 实际字段）
//   data.environments[].proxy.password（任务书字段名，兼容）
//   data.proxies[].password           （代理池行，密码在行本身）
// 只加密 password；username/host 等保持明文（与现有 UI 掩码逻辑一致）。
//
// 安全约定：
// - 无 cipher 且存在非空明文密码 -> 抛错（code=SECRET_CIPHER_UNAVAILABLE），
//   绝不静默明文落盘。allowPlaintext:true 仅供测试/显式降级。
// - 无 cipher 但全部已加密/无密码 -> encryptSecrets 直接通过（无明文可泄漏）；
//   decryptSecrets 遇到密文无 cipher -> 抛错。
// - 幂等：已是 enc:v1: 的不重复加密（不调用 cipher.encrypt）。
// - 明文与密文同时存在时以明文为准（视为刚编辑过），重新加密覆盖旧密文；
//   解密方向同样明文为准并丢弃 passwordEnc。
// - 空密码（''/null/缺失）：落盘删 password 与 passwordEnc，读回还原 password:''。
// - 损坏密文/解密失败：抛错并标明环境名/代理池编号，错误信息绝不含密文或明文值。
// - 不修改入参，返回深拷贝。

const ENC_PREFIX = 'enc:v1:';
const BASE64_RE = /^[A-Za-z0-9+/]+={0,2}$/;

function clone(v) {
  return typeof structuredClone === 'function'
    ? structuredClone(v)
    : JSON.parse(JSON.stringify(v));
}

function errWithCode(code, message) {
  const e = new Error(message);
  e.code = code;
  return e;
}

// 收集所有持有密码的对象及其可读标签（标签不含任何秘密值）。
function collectTargets(data) {
  const targets = [];
  for (const key of ['envs', 'environments']) {
    const arr = data[key];
    if (!Array.isArray(arr)) continue;
    arr.forEach((env, i) => {
      if (env && typeof env === 'object' && env.proxy && typeof env.proxy === 'object') {
        const name = env.name ? `环境「${env.name}」` : `环境#${env.id ?? i}`;
        targets.push({ holder: env.proxy, label: name });
      }
    });
  }
  if (Array.isArray(data.proxies)) {
    data.proxies.forEach((row, i) => {
      if (row && typeof row === 'object') {
        const where = row.host ? ` ${row.host}:${row.port ?? ''}` : '';
        targets.push({ holder: row, label: `代理池#${row.id ?? i}${where}` });
      }
    });
  }
  return targets;
}

function assertStoreData(data, fnName) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    throw new TypeError(`${fnName}: storeData 必须是对象`);
  }
}

function assertCipherShape(cipher) {
  if (cipher == null) return;
  if (typeof cipher.encrypt !== 'function' || typeof cipher.decrypt !== 'function') {
    throw new TypeError('cipher 必须是 { encrypt(str)->base64, decrypt(base64)->str }');
  }
}

function isEncryptedValue(v) {
  return typeof v === 'string' && v.startsWith(ENC_PREFIX) && v.length > ENC_PREFIX.length;
}

// store 里是否存在非空明文密码（旧版明文 store 迁移判定）。
function hasPlaintextSecrets(data) {
  assertStoreData(data, 'hasPlaintextSecrets');
  return collectTargets(data).some(({ holder }) =>
    typeof holder.password === 'string' && holder.password !== '');
}

function hasEncryptedSecrets(data) {
  assertStoreData(data, 'hasEncryptedSecrets');
  return collectTargets(data).some(({ holder }) => isEncryptedValue(holder.passwordEnc));
}

// 旧明文 store 需要迁移（读入后应立即以加密形态重写落盘）。
function needsMigration(data) {
  return hasPlaintextSecrets(data);
}

// 内存明文 -> 落盘形态。返回新对象，不改入参。
function encryptSecrets(storeData, cipher, { allowPlaintext = false } = {}) {
  assertStoreData(storeData, 'encryptSecrets');
  assertCipherShape(cipher);
  const out = clone(storeData);
  const targets = collectTargets(out);

  const plaintextTargets = targets.filter(({ holder }) =>
    typeof holder.password === 'string' && holder.password !== '');
  if (plaintextTargets.length && !cipher && !allowPlaintext) {
    throw errWithCode('SECRET_CIPHER_UNAVAILABLE',
      `加密存储不可用，拒绝明文落盘（${plaintextTargets.length} 处代理密码，如${plaintextTargets[0].label}）`);
  }

  for (const { holder, label } of targets) {
    const plain = typeof holder.password === 'string' ? holder.password : '';
    if (plain !== '') {
      if (allowPlaintext && !cipher) continue; // 显式降级：保持明文（仅测试）
      let b64;
      try {
        b64 = cipher.encrypt(plain);
      } catch {
        throw errWithCode('SECRET_ENCRYPT_FAILED', `${label}的代理密码加密失败`);
      }
      if (typeof b64 !== 'string' || !BASE64_RE.test(b64)) {
        throw errWithCode('SECRET_ENCRYPT_FAILED', `${label}的代理密码加密失败（cipher 返回非 base64）`);
      }
      holder.passwordEnc = ENC_PREFIX + b64;
      delete holder.password;
    } else if (holder.passwordEnc !== undefined) {
      // 无明文、已有密文：校验形态后原样保留（幂等，不重复加密）。
      if (!isEncryptedValue(holder.passwordEnc) ||
          !BASE64_RE.test(holder.passwordEnc.slice(ENC_PREFIX.length))) {
        throw errWithCode('SECRET_CIPHERTEXT_CORRUPT',
          `${label}的代理密码密文已损坏（格式不符），拒绝覆盖落盘`);
      }
      delete holder.password;
    } else {
      // 空密码：落盘不留 password 字段，读回时还原为 ''。
      delete holder.password;
    }
  }
  return out;
}

// 落盘形态 -> 内存明文。返回新对象，不改入参。
// 旧明文 store 直接通过（明文保留），调用方用 needsMigration() 判定后重写落盘。
function decryptSecrets(data, cipher, { allowPlaintext = false } = {}) {
  assertStoreData(data, 'decryptSecrets');
  assertCipherShape(cipher);
  const out = clone(data);
  const targets = collectTargets(out);

  for (const { holder, label } of targets) {
    const plain = typeof holder.password === 'string' ? holder.password : '';
    const enc = holder.passwordEnc;
    if (plain !== '') {
      // 明文为准（旧 store 或刚编辑），丢弃可能存在的旧密文。
      delete holder.passwordEnc;
      continue;
    }
    if (enc === undefined) {
      holder.password = '';
      continue;
    }
    if (!isEncryptedValue(enc) || !BASE64_RE.test(enc.slice(ENC_PREFIX.length))) {
      throw errWithCode('SECRET_CIPHERTEXT_CORRUPT',
        `${label}的代理密码密文已损坏（格式不符），无法解密`);
    }
    if (!cipher) {
      throw errWithCode('SECRET_CIPHER_UNAVAILABLE',
        `加密存储不可用，无法解密${label}的代理密码`);
    }
    let plainOut;
    try {
      plainOut = cipher.decrypt(enc.slice(ENC_PREFIX.length));
    } catch {
      throw errWithCode('SECRET_DECRYPT_FAILED',
        `${label}的代理密码解密失败（密文损坏或加密钥匙不匹配）`);
    }
    if (typeof plainOut !== 'string') {
      throw errWithCode('SECRET_DECRYPT_FAILED', `${label}的代理密码解密失败（cipher 返回非字符串）`);
    }
    holder.password = plainOut;
    delete holder.passwordEnc;
  }
  void allowPlaintext; // 解密方向无降级：有密文必须有 cipher，allowPlaintext 不绕过
  return out;
}

// Electron safeStorage -> cipher 适配器（main 注入用）。
// safeStorage.encryptString(str)->Buffer，decryptString(Buffer)->str。
// 加密不可用时返回 null，让 encryptSecrets/decryptSecrets 明确报错，
// 而不是在这里静默降级。
function makeSafeStorageCipher(safeStorage) {
  if (!safeStorage || typeof safeStorage.isEncryptionAvailable !== 'function' ||
      !safeStorage.isEncryptionAvailable()) {
    return null;
  }
  return {
    encrypt(str) {
      return safeStorage.encryptString(str).toString('base64');
    },
    decrypt(b64) {
      return safeStorage.decryptString(Buffer.from(b64, 'base64'));
    },
  };
}

// 类封装：main 里建一次，save/load 时调用。
class SecretStore {
  constructor({ cipher = null, allowPlaintext = false } = {}) {
    assertCipherShape(cipher);
    this.cipher = cipher;
    this.allowPlaintext = !!allowPlaintext;
  }
  encrypt(storeData) {
    return encryptSecrets(storeData, this.cipher, { allowPlaintext: this.allowPlaintext });
  }
  decrypt(data) {
    return decryptSecrets(data, this.cipher, { allowPlaintext: this.allowPlaintext });
  }
  needsMigration(data) { return needsMigration(data); }
  hasPlaintextSecrets(data) { return hasPlaintextSecrets(data); }
  hasEncryptedSecrets(data) { return hasEncryptedSecrets(data); }
}

module.exports = {
  ENC_PREFIX,
  encryptSecrets,
  decryptSecrets,
  hasPlaintextSecrets,
  hasEncryptedSecrets,
  needsMigration,
  makeSafeStorageCipher,
  SecretStore,
};
