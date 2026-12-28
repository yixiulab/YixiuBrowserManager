'use strict';
// 指纹浏览器管家 · 掉线检测与保险库自动重登自愈（加速线A，老师 8 状态机）
// IDLE → PREFLIGHT → LAUNCHING → ONLINE_HEALTHY → SESSION_SUSPECT
//      → AUTO_RELOGIN → NEED_HUMAN（红灯停手）/ HEALED → ONLINE_HEALTHY
// 铁律：自动重登硬限连续 2 次；命中验证码/滑块/短信/Checkpoint 立即停手
// 转 NEED_HUMAN 通知真人，绝不绕过、绝不静默失败。
// 凭据永不进本模块：重登动作由外部 runner 执行（保险库本地填入），
// 本模块只传 envId / 保险库条目 id，收结构化结果码。
const { spawn } = require('child_process');

const STATES = ['IDLE', 'PREFLIGHT', 'LAUNCHING', 'ONLINE_HEALTHY',
  'SESSION_SUSPECT', 'AUTO_RELOGIN', 'NEED_HUMAN', 'HEALED'];
const TRANSITIONS = {
  IDLE: ['PREFLIGHT'],
  PREFLIGHT: ['LAUNCHING', 'NEED_HUMAN', 'IDLE'],
  LAUNCHING: ['ONLINE_HEALTHY', 'SESSION_SUSPECT', 'NEED_HUMAN', 'IDLE'],
  ONLINE_HEALTHY: ['SESSION_SUSPECT', 'IDLE', 'NEED_HUMAN'],
  SESSION_SUSPECT: ['AUTO_RELOGIN', 'ONLINE_HEALTHY', 'NEED_HUMAN'],
  AUTO_RELOGIN: ['HEALED', 'NEED_HUMAN', 'SESSION_SUSPECT'],
  NEED_HUMAN: ['IDLE', 'PREFLIGHT'],
  HEALED: ['ONLINE_HEALTHY', 'IDLE'],
};
// 环境列表状态色点映射（与 core.js STATUSES 对齐）
const ENV_STATUS = { IDLE: 'stopped', PREFLIGHT: 'running', LAUNCHING: 'running',
  ONLINE_HEALTHY: 'logged_in', SESSION_SUSPECT: 'healing',
  AUTO_RELOGIN: 'healing', NEED_HUMAN: 'needs_verify', HEALED: 'logged_in' };
const MAX_RELOGIN = 2;

// 页面信号分类：输入 {url, title, text}（检测探针采集），输出判定。
// need_human 优先于一切：验证类命中绝不自动处理。
const HUMAN_PATTERNS = [
  /recaptcha|captcha|hcaptcha|turnstile/i,
  /conferma di non essere un robot|i'?m not a robot|证明你不是机器人|人机验证|滑块|滑动验证/i,
  /checkpoint|verify your identity|验证你的身份|确认是你在登录/i,
  /enter the code|验证码|短信验证|two-factor|2-step verification|两步验证/i,
  /challenge\/(recaptcha|selection|ipp|dp)|accounts\.google\.com\/.*challenge/i,
];
const LOGGED_OUT_PATTERNS = [
  /\/login|\/signin|\/sign-in|accounts\.google\.com\/v3\/signin/i,
  /log in|sign in|登录|登入|accedi/i,
];
function classifyPage({ url = '', title = '', text = '' } = {}) {
  const hay = `${url}\n${title}\n${text}`;
  if (HUMAN_PATTERNS.some(re => re.test(hay))) return 'need_human';
  if (LOGGED_OUT_PATTERNS.some(re => re.test(url)) ||
      (LOGGED_OUT_PATTERNS[1].test(title) && !/welcome|home|主页/i.test(title))) {
    return 'logged_out';
  }
  return 'healthy';
}

class HealController {
  // deps: check(env)->'healthy'|'logged_out'|'need_human'（掉线探针）
  //       relogin(env)->{ok, code}（保险库 runner，code: ok|need_human|failed）
  //       notify(env, state, detail)（红灯通知真人） onState(env, state)
  constructor({ check, relogin, notify, onState, maxRelogin = MAX_RELOGIN } = {}) {
    if (typeof check !== 'function' || typeof relogin !== 'function') {
      throw new Error('HealController 需要 check 与 relogin 依赖');
    }
    this.check = check; this.relogin = relogin;
    this.notify = notify || (() => {});
    this.onState = onState || (() => {});
    this.maxRelogin = maxRelogin;
    this.perEnv = new Map(); // envId -> {state, attempts, history:[]}
  }
  _rec(envId) {
    if (!this.perEnv.has(envId)) {
      this.perEnv.set(envId, { state: 'IDLE', attempts: 0, history: [] });
    }
    return this.perEnv.get(envId);
  }
  state(envId) { return this._rec(envId).state; }
  _go(env, next, detail = '') {
    const rec = this._rec(env.id);
    if (!TRANSITIONS[rec.state].includes(next)) {
      throw new Error(`非法状态迁移 ${rec.state} -> ${next}`);
    }
    rec.state = next;
    rec.history.push({ state: next, at: new Date().toISOString(), detail });
    this.onState(env, next, ENV_STATUS[next], detail);
    if (next === 'NEED_HUMAN') this.notify(env, next, detail);
    return next;
  }
  // 环境启动后巡检一轮：健康直接 ONLINE；掉线走自愈；验证命中红灯。
  async patrol(env) {
    const rec = this._rec(env.id);
    if (rec.state === 'IDLE') { this._go(env, 'PREFLIGHT'); this._go(env, 'LAUNCHING'); }
    const verdict = await this.check(env);
    if (verdict === 'healthy') {
      rec.attempts = 0;
      if (rec.state !== 'ONLINE_HEALTHY') this._go(env, 'ONLINE_HEALTHY');
      return { state: rec.state, verdict };
    }
    if (verdict === 'need_human') {
      this._go(env, 'NEED_HUMAN', '检测命中验证类页面，停手等真人');
      return { state: rec.state, verdict };
    }
    // logged_out
    if (rec.state === 'LAUNCHING' || rec.state === 'ONLINE_HEALTHY') {
      this._go(env, 'SESSION_SUSPECT', '探针判定掉线');
    }
    return this._heal(env);
  }
  async _heal(env) {
    const rec = this._rec(env.id);
    while (rec.attempts < this.maxRelogin) {
      rec.attempts++;
      this._go(env, 'AUTO_RELOGIN', `第 ${rec.attempts}/${this.maxRelogin} 次保险库自动重登`);
      let r;
      try { r = await this.relogin(env); }
      catch (e) { r = { ok: false, code: 'failed', detail: e.message }; }
      if (r && r.code === 'need_human') {
        this._go(env, 'NEED_HUMAN', '重登命中验证码/Checkpoint，立即停手');
        return { state: rec.state, attempts: rec.attempts };
      }
      if (r && r.ok) {
        const verdict = await this.check(env);
        if (verdict === 'healthy') {
          this._go(env, 'HEALED', '重登后探针健康');
          rec.attempts = 0;
          this._go(env, 'ONLINE_HEALTHY');
          return { state: rec.state, attempts: 0, healed: true };
        }
        if (verdict === 'need_human') {
          this._go(env, 'NEED_HUMAN', '重登后命中验证，停手');
          return { state: rec.state, attempts: rec.attempts };
        }
      }
      // 本次失败：回 SESSION_SUSPECT 准备下一次（或耗尽）
      if (rec.attempts < this.maxRelogin) this._go(env, 'SESSION_SUSPECT', '本次重登未恢复');
    }
    this._go(env, 'NEED_HUMAN', `自动重登已达硬限 ${this.maxRelogin} 次，停手等真人`);
    return { state: rec.state, attempts: rec.attempts };
  }
  reset(env) {
    const rec = this._rec(env.id);
    if (rec.state !== 'IDLE') this._go(env, 'IDLE', '人工重置');
    rec.attempts = 0;
  }
}

// 保险库 runner 适配器：调用外部 runner 命令（现有 vault-runner 路线），
// 只传 envId 与条目 id；runner 在本机经保险库填凭据，stdout 回 JSON 结果码。
// 约定输出最后一行 JSON：{"ok":true} / {"ok":false,"code":"need_human"|"failed"}
function vaultRunnerRelogin({ command, args = [], timeoutMs = 180000 } = {}) {
  if (!command) throw new Error('vaultRunnerRelogin 需要 runner command');
  return env => new Promise(resolve => {
    const child = spawn(command,
      [...args, '--env', String(env.id), '--vault-entry', String(env.vaultEntryId || '')],
      { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    const timer = setTimeout(() => { child.kill(); resolve({ ok: false, code: 'failed', detail: 'runner timeout' }); }, timeoutMs);
    child.stdout.on('data', d => { out += d; });
    child.on('error', e => { clearTimeout(timer); resolve({ ok: false, code: 'failed', detail: e.message }); });
    child.on('close', () => {
      clearTimeout(timer);
      const lines = out.trim().split(/\r?\n/).filter(Boolean);
      try { resolve(JSON.parse(lines[lines.length - 1])); }
      catch { resolve({ ok: false, code: 'failed', detail: 'runner 无结构化结果' }); }
    });
  });
}

module.exports = { HealController, classifyPage, vaultRunnerRelogin,
  STATES, TRANSITIONS, ENV_STATUS, MAX_RELOGIN };
