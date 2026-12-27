'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { dict, t, LANGS } = require('../renderer/i18n.js');

const placeholders = s => [...s.matchAll(/\{(\w+)\}/g)].map(m => m[1]).sort();

test('LANGS 与 dict 语言一致', () => {
  assert.deepEqual(LANGS, ['zh', 'en', 'it']);
  assert.deepEqual(Object.keys(dict).sort(), [...LANGS].sort());
});

test('三语 key 完全一致', () => {
  const zhKeys = Object.keys(dict.zh).sort();
  assert.ok(zhKeys.length > 0);
  for (const lang of LANGS) {
    assert.deepEqual(Object.keys(dict[lang]).sort(), zhKeys, lang);
  }
});

test('无空值、无非字符串', () => {
  for (const lang of LANGS) {
    for (const [key, value] of Object.entries(dict[lang])) {
      assert.equal(typeof value, 'string', `${lang}.${key}`);
      assert.ok(value.trim().length > 0, `${lang}.${key} 为空`);
    }
  }
});

test('三语插值占位符一致', () => {
  for (const key of Object.keys(dict.zh)) {
    const want = placeholders(dict.zh[key]);
    for (const lang of LANGS) {
      assert.deepEqual(placeholders(dict[lang][key]), want, `${lang}.${key}`);
    }
  }
});

test('t 插值', () => {
  assert.equal(t('zh', 'batch.selected', { count: 3 }), '已选 3 个环境');
  assert.equal(t('en', 'batch.selected', { count: 3 }), '3 environment(s) selected');
  assert.equal(t('it', 'batch.selected', { count: 3 }), '3 ambiente/i selezionati');
  assert.equal(
    t('zh', 'pager.info', { pageSize: 50, page: 2, pages: 5, total: 231 }),
    '每页 50 条 · 第 2 / 5 页 · 共 231 个环境');
  assert.equal(t('en', 'sync.healDone', { healed: 2, pending: 1 }),
    'Check complete: 2 healed, 1 pending');
  // 数字 0 也要插进去，不能被当成缺失
  assert.equal(t('zh', 'win.tileDone', { count: 0 }), '已平铺 0 个窗口');
});

test('t 缺失变量保留占位、无变量原样返回', () => {
  assert.equal(t('zh', 'batch.selected'), '已选 {count} 个环境');
  assert.equal(t('zh', 'batch.selected', {}), '已选 {count} 个环境');
  assert.equal(t('zh', 'nav.env'), '环境');
  assert.equal(t('en', 'nav.env'), 'Environments');
  assert.equal(t('it', 'nav.env'), 'Ambienti');
});

test('t 语言归一与回落', () => {
  assert.equal(t('zh-CN', 'nav.sync'), '同步');
  assert.equal(t('en-US', 'nav.sync'), 'Sync');
  assert.equal(t('it-IT', 'nav.sync'), 'Sincronizzazione');
  assert.equal(t('fr', 'nav.sync'), '同步');
  assert.equal(t('', 'nav.sync'), '同步');
  assert.equal(t(null, 'nav.sync'), '同步');
});

test('t 未知 key 返回 key 本身', () => {
  assert.equal(t('zh', 'no.such.key'), 'no.such.key');
  assert.equal(t('en', 'no.such.key', { count: 1 }), 'no.such.key');
});

test('关键模块文案齐全（导航/同步/设置/状态）', () => {
  const required = [
    'nav.env', 'nav.proxy', 'nav.win', 'nav.sync', 'nav.vault', 'nav.settings',
    'status.running', 'status.logged_in', 'status.healing',
    'status.needs_verify', 'status.stopped',
    'sync.push', 'sync.pull', 'sync.rollback', 'sync.lease', 'sync.passphrase',
    'sync.dir', 'sync.heal', 'sync.needsVerify', 'sync.vaultEntry', 'sync.source',
    'settings.language', 'settings.syncPassphrase', 'settings.syncDir',
    'settings.runnerCmd',
    'env.title', 'proxy.title', 'win.title', 'drawer.newTitle',
    'confirm.ok', 'error.generic',
  ];
  for (const key of required) {
    for (const lang of LANGS) assert.ok(dict[lang][key], `${lang}.${key} 缺失`);
  }
});
