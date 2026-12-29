'use strict';
const $ = s => document.querySelector(s);
const STATUS = {
  running: ['g', '运行中'], logged_in: ['g', '已登录'],
  healing: ['y', '掉线自愈中'], needs_verify: ['r', '需真人验证'],
  stopped: ['gray', '未启动'],
};
let page = 1, editingId = null;
let LANG = localStorage.getItem('bm-lang') || 'zh';
const T = (key, vars) => window.I18N ? window.I18N.t(LANG, key, vars) : key;
function statusLabel(st) { return T('status.' + st); }
function applyLang(lang) {
  LANG = ['zh', 'en', 'it'].includes(lang) ? lang : 'zh';
  localStorage.setItem('bm-lang', LANG);
  document.documentElement.lang = { zh: 'zh-CN', en: 'en', it: 'it' }[LANG];
  const map = {
    '#navEnv': 'nav.env', '#navProxy': 'nav.proxy', '#navWin': 'nav.win',
    '#navSync': 'nav.sync', '#navVault': 'nav.vault', '#navSettings': 'nav.settings',
    '#btnNew': 'env.new', '#btnBatchOpen': 'env.batchOpen',
    '#btnBatchStop': 'env.batchStop', '#btnTile': 'env.tile',
    '#btnTileOpen': 'win.tileAll', '#btnWinRefresh': 'win.refresh',
    '#btnThumbWall': 'win.thumbWall', '#btnGroupStart': 'win.groupStart',
    '#btnGroupStop': 'win.groupStop', '#lblHumanDelay': 'win.humanDelay', '#lblHumanTraj': 'win.humanTraj',
    '#btnNewProxy': 'proxy.add', '#btnCheckAllProxy': 'proxy.checkAll',
    '#btnImportProxy': 'proxy.import', '#btnSyncRefresh': 'common.refresh',
    '#bbOpen': 'batch.open', '#bbTile': 'batch.tile', '#bbStop': 'batch.stop',
    '#bbClear': 'batch.clear', '#prevPage': 'pager.prev', '#nextPage': 'pager.next',
    '#proxyCancel': 'common.cancel', '#importCancel': 'common.cancel',
    '#dlgCancel': 'common.cancel',
  };
  for (const [sel, key] of Object.entries(map)) {
    const el = document.querySelector(sel);
    if (el) el.textContent = T(key);
  }
  const titles = { '#envView h1': 'env.title', '#proxyView h1': 'proxy.title',
    '#winView h1': 'win.title', '#syncView h1': 'sync.title',
    '#vaultView h1': 'vault.title', '#settingsView h1': 'settings.title' };
  for (const [sel, key] of Object.entries(titles)) {
    const el = document.querySelector(sel);
    if (el) el.textContent = T(key);
  }
  document.querySelectorAll('[data-i18n]').forEach(el => {
    el.textContent = T(el.dataset.i18n);
  });
  const search = $('#search');
  if (search) search.placeholder = T('env.searchPlaceholder');
  refresh();
}
const checked = new Set();
// 应用内确认框：原生 confirm 在 Electron 里会让窗口失去键盘焦点，
// 之后新建/编辑抽屉的输入框打不进字（用户实测），一律改用这个。
function askConfirm(text) {
  return new Promise(resolve => {
    const mask = $('#confirmMask');
    $('#confirmText').textContent = text;
    mask.style.display = 'flex';
    const done = v => { mask.style.display = 'none'; resolve(v); };
    $('#confirmYes').onclick = () => done(true);
    $('#confirmNo').onclick = () => done(false);
    mask.onclick = e => { if (e.target === mask) done(false); };
    $('#confirmYes').focus();
  });
}


function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, c =>
    ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
function showMsg(text) {
  const m = $('#msg');
  m.textContent = text || '';
  m.style.display = text ? 'block' : 'none';
}
function proxyText(p) {
  if (!p) return '本地直连';
  const host = p.host.replace(/(\d+\.\d+)\..*/, '$1.**.**');
  return `${p.region ? p.region + ' · ' : ''}${host}:${p.port} (${p.type})`;
}
function timeText(t) {
  if (!t) return '从未';
  const d = new Date(t), now = new Date();
  const hm = d.toTimeString().slice(0, 5);
  return d.toDateString() === now.toDateString() ? `今天 ${hm}`
    : `${d.getMonth() + 1}-${d.getDate()} ${hm}`;
}

async function refresh() {
  const r = await window.api.list({
    search: $('#search').value, group: $('#groupFilter').value,
    status: $('#statusFilter').value, page, pageSize: 50,
  });
  page = r.page;
  const s = r.stats;
  $('#stats').innerHTML =
    `<span>${T('stats.total')} <b>${s.total}</b></span><span>${T('stats.running')} <b>${s.running}</b></span>` +
    `<span>${T('stats.logged_in')} <b>${s.logged_in}</b></span><span>${T('stats.healing')} <b>${s.healing}</b></span>` +
    `<span>${T('stats.needs_verify')} <b>${s.needs_verify}</b></span><span>${T('stats.selected')} <b>${checked.size}</b></span>`;
  const gf = $('#groupFilter'), cur = gf.value;
  gf.innerHTML = '<option value="">全部分组</option>' +
    r.groups.map(g => `<option ${g === cur ? 'selected' : ''}>${esc(g)}</option>`).join('');
  $('#rows').innerHTML = r.rows.length ? r.rows.map(e => {
    const [dot, label] = STATUS[e.status] || STATUS.stopped;
    return `<tr>
      <td><input type="checkbox" class="rowCheck" data-id="${e.id}" ${checked.has(e.id) ? 'checked' : ''}></td>
      <td class="num">${e.id}</td><td class="name">${esc(e.name)}${
        e.isHome === false ? '<span class="badge away">非主宿主机</span>'
                           : '<span class="badge home">主宿主机</span>'}</td>
      <td><span class="tag">${esc(e.platform || '—')}</span></td><td>${esc(e.group)}</td>
      <td>${esc(proxyText(e.proxy))}</td>
      <td><span class="dot ${dot}"></span>${label}</td>
      <td class="sub">${timeText(e.lastOpened)}</td>
      <td>${e.status === 'running'
        ? `<button class="stop" data-act="stop" data-id="${e.id}">关闭</button>`
        : `<button class="open" data-act="open" data-id="${e.id}">打开</button>`}
        <button class="more" data-act="edit" data-id="${e.id}">编辑</button>
        <button class="more" data-act="copy" data-id="${e.id}">复制</button>
        <button class="more" data-act="del" data-id="${e.id}">删除</button></td></tr>`;
  }).join('') : '<tr class="empty"><td colspan="9">还没有环境，点「+ 新建环境」建第一个</td></tr>';
  $('#batchBar').style.display = checked.size ? 'flex' : 'none';
  $('#batchCount').textContent = T('batch.selected', { count: checked.size });
  $('#pagerInfo').textContent = T('pager.info', { pageSize: 50, page: r.page, pages: r.pages, total: r.total });
  document.querySelectorAll('.rowCheck').forEach(cb => cb.onchange = () => {
    cb.checked ? checked.add(+cb.dataset.id) : checked.delete(+cb.dataset.id);
    refresh();
  });
  document.querySelectorAll('[data-act]').forEach(b => b.onclick = () => rowAction(b));
}

async function rowAction(b) {
  const id = +b.dataset.id;
  try {
    showMsg('');
    if (b.dataset.act === 'open') {
      const r = await window.api.launch(id);
      if (r && r.ok === false && r.code === 'NON_HOME_HOST') {
        if (await askConfirm(r.error)) await window.api.launch(id, true);
      }
    }
    if (b.dataset.act === 'stop') await window.api.stop(id);
    if (b.dataset.act === 'copy') await window.api.copy(id);
    if (b.dataset.act === 'del' && await askConfirm('确定删除这个环境？登录数据目录保留，可手动清理。')) {
      checked.delete(id); await window.api.remove(id);
    }
    if (b.dataset.act === 'edit') return openDialog(id);
  } catch (e) { showMsg(e.message || String(e)); }
  refresh();
}

function formProxy(f) {
  const pick = $('#proxyPick');
  if (pick && pick.value) return { proxyId: +pick.value };
  const host = f.proxyHost.value.trim();
  if (!host) return null;
  return { type: f.proxyType.value, host, port: +f.proxyPort.value,
    region: f.proxyRegion.value.trim(), username: f.proxyUser.value.trim(),
    password: f.proxyPass.value };
}
let proxyPoolCache = [];
async function loadProxyPick(selectedId) {
  const pick = $('#proxyPick');
  if (!pick) return;
  try { proxyPoolCache = await window.api.proxyList(); } catch { proxyPoolCache = []; }
  pick.innerHTML = '<option value="">手动填写 / 本地直连</option>' + proxyPoolCache.map(p =>
    `<option value="${p.id}">#${p.id} ${esc(p.type)} ${esc(p.host)}:${p.port}${p.region ? ' · ' + esc(p.region) : ''}</option>`).join('');
  pick.value = selectedId ? String(selectedId) : '';
}
function applyProxyPick() {
  const pick = $('#proxyPick');
  const f = $('#envForm');
  const row = proxyPoolCache.find(p => p.id === +pick.value);
  if (!row) return;
  f.proxyType.value = row.type; f.proxyHost.value = row.host;
  f.proxyPort.value = row.port; f.proxyRegion.value = row.region || '';
  f.proxyUser.value = row.username || '';
  f.proxyPass.value = '';
  f.proxyPass.placeholder = row.password ? '已保存密码，选中即用' : '';
  $('#probeResult').textContent = `已选代理池 #${row.id}，保存即绑定`;
}
async function openDialog(id) {
  editingId = id || null;
  const f = $('#envForm');
  f.reset(); $('#probeResult').textContent = '';
  f.proxyPass.placeholder = '';
  $('#dlgTitle').textContent = id ? '编辑环境' : '新建环境';
  if (id) {
    const r = await window.api.list({ pageSize: 500 });
    const e = r.rows.find(x => x.id === id);
    if (e) {
      f.name.value = e.name; f.platform.value = e.platform;
      f.group.value = e.group; f.startUrl.value = e.startUrl;
      if (e.fingerprint) {
        f.fpTimezoneMode.value = e.fingerprint.timezoneMode === 'manual' ? 'manual' : 'auto';
        f.fpTimezone.value = e.fingerprint.timezone || '';
        f.fpTimezone.disabled = f.fpTimezoneMode.value === 'auto';
        $('#tzDetected').textContent = e.detectedExit
          ? `上次检测出口：${e.detectedExit.ip || ''} ${e.detectedExit.country || ''} ${e.detectedExit.city || ''} · 时区 ${e.detectedExit.timezone}`
          : '';
        f.fpLanguage.value = e.fingerprint.language || '';
        f.fpWidth.value = e.fingerprint.width || '';
        f.fpHeight.value = e.fingerprint.height || '';
        f.fpUA.value = e.fingerprint.userAgent || '';
      }
      f.vaultEntryId.value = e.vaultEntryId || '';
      f.syncOrigins.value = (e.syncOrigins || []).join(' ');
      f.anchorExitIp.value = e.anchorExitIp || '';
      f.autoHeal.checked = e.autoHeal !== false;
      $('#homeInfo').textContent = e.isHome === false
        ? `主宿主机：${e.homeHostName || e.homeHostId}（当前不是主宿主机，启动会二次警告）`
        : `主宿主机：${e.homeHostName || e.homeHostId || '本机'}`;
      if (e.proxy) {
        f.proxyType.value = e.proxy.type; f.proxyHost.value = e.proxy.host;
        f.proxyPort.value = e.proxy.port; f.proxyRegion.value = e.proxy.region || '';
        f.proxyUser.value = e.proxy.username || '';
      }
      await loadProxyPick(null);
      const matchId = e.proxyId || (e.proxy
        ? (proxyPoolCache.find(p => p.host === e.proxy.host && +p.port === +e.proxy.port
            && (p.username || '') === (e.proxy.username || '')) || {}).id
        : null);
      if (matchId) { $('#proxyPick').value = String(matchId); applyProxyPick(); }
    }
  } else {
    await loadProxyPick(null);
  }
  $('#drawer').style.display = 'block';
  $('#drawerMask').style.display = 'block';
  window.focus();
  setTimeout(() => { const n = $('#envForm').name; if (n) { n.focus(); n.select(); } }, 60);
}

$('#btnNew').onclick = () => openDialog(null);
function closeDrawer() {
  $('#drawer').style.display = 'none';
  $('#drawerMask').style.display = 'none';
}
$('#dlgCancel').onclick = closeDrawer;
$('#drawerMask').onclick = closeDrawer;
$('#btnProbe').onclick = async () => {
  const p = formProxy($('#envForm'));
  $('#probeResult').textContent = p ? '探测中…' : '未填代理（直连）';
  if (!p) return;
  const r = await window.api.probeProxy(p);
  $('#probeResult').textContent = r.ok ? `✓ 通（${r.ms}ms）` : `✗ 不通（${r.detail}）`;
};
$('#envForm').onsubmit = async ev => {
  ev.preventDefault();
  const f = ev.target;
  const fp = { timezoneMode: f.fpTimezoneMode.value,
    timezone: f.fpTimezoneMode.value === 'manual' ? f.fpTimezone.value.trim() : '',
    language: f.fpLanguage.value.trim(),
    width: +f.fpWidth.value || undefined, height: +f.fpHeight.value || undefined,
    userAgent: f.fpUA.value.trim() };
  const input = { name: f.name.value.trim(), platform: f.platform.value.trim(),
    group: f.group.value.trim() || '默认分组',
    startUrl: f.startUrl.value.trim() || 'about:blank',
    proxy: formProxy(f) && formProxy(f).proxyId ? undefined : formProxy(f),
    proxyId: formProxy(f) && formProxy(f).proxyId ? formProxy(f).proxyId : null,
    fingerprint: fp, vaultEntryId: f.vaultEntryId.value.trim(),
    syncOrigins: f.syncOrigins.value.trim(),
    anchorExitIp: f.anchorExitIp.value.trim(), autoHeal: f.autoHeal.checked };
  try {
    if (editingId) {
      // 编辑时密码留空表示不改：沿用旧密码需主进程支持，这里留空即清空，界面已提示重填
      await window.api.update(editingId, input);
    } else await window.api.create(input);
    closeDrawer(); refresh();
  } catch (e) { showMsg(e.message || String(e)); }
};

async function batch(tile) {
  if (!checked.size) return showMsg('先勾选环境再批量操作');
  showMsg('');
  let rs = await window.api.batchLaunch([...checked], tile);
  const nonHome = rs.filter(r => !r.ok && r.code === 'NON_HOME_HOST');
  if (nonHome.length && await askConfirm(
      `${nonHome.length} 个环境的主宿主机不是本机，在非主宿主机启动可能触发风控/会话吊销，确认继续？`)) {
    const retry = await window.api.batchLaunch(nonHome.map(r => r.id), tile, true);
    rs = rs.filter(r => r.ok || r.code !== 'NON_HOME_HOST').concat(retry);
  }
  const bad = rs.filter(r => !r.ok);
  if (bad.length) showMsg('部分启动失败：' + bad.map(r => `#${r.id} ${r.error}`).join('；'));
  refresh();
}
$('#btnBatchOpen').onclick = () => batch(false);
$('#btnBatchStop').onclick = async () => {
  if (!checked.size) return showMsg('先勾选环境再批量操作');
  await window.api.batchStop([...checked]); refresh();
};
$('#btnTile').onclick = () => batch(true);
$('#checkAll').onchange = e => {
  document.querySelectorAll('.rowCheck').forEach(cb => {
    cb.checked = e.target.checked;
    e.target.checked ? checked.add(+cb.dataset.id) : checked.delete(+cb.dataset.id);
  });
  refresh();
};
for (const id of ['#search', '#groupFilter', '#statusFilter']) {
  $(id).oninput = () => { page = 1; refresh(); };
}
$('#prevPage').onclick = () => { if (page > 1) { page--; refresh(); } };
$('#nextPage').onclick = () => { page++; refresh(); };
document.querySelectorAll('[data-soon]').forEach(a => a.onclick = e => {
  e.preventDefault(); showMsg(`「${a.dataset.soon}」模块二期开发中，环境列表已可用`);
});
refresh();
setInterval(refresh, 5000);

// ---- 代理模块 ----
async function refreshProxies() {
  const rows = await window.api.proxyList();
  $('#proxyRows').innerHTML = rows.length ? rows.map(p => `<tr>
    <td class="num">${p.id}</td><td><span class="tag">${esc(p.type)}</span></td>
    <td>${esc(p.host)}:${p.port}</td><td>${esc(p.region || '—')}</td>
    <td>${p.lastOk === null ? '<span class="dot gray"></span>未检测'
      : p.lastOk ? '<span class="dot g"></span>正常' : '<span class="dot r"></span>失效'}</td>
    <td>${p.lastMs == null ? '—' : p.lastMs + 'ms'}</td>
    <td class="sub">${timeText(p.lastCheck)}</td>
    <td><button class="open" data-proxy-check="${p.id}">测活</button>
    <button class="more" data-proxy-del="${p.id}">删除</button></td></tr>`).join('')
    : '<tr class="empty"><td colspan="8">还没有代理，点「+ 添加代理」</td></tr>';
  document.querySelectorAll('[data-proxy-check]').forEach(b => b.onclick = async () => {
    b.textContent = '测中…'; await window.api.proxyCheck(+b.dataset.proxyCheck); refreshProxies();
  });
  document.querySelectorAll('[data-proxy-del]').forEach(b => b.onclick = async () => {
    if (await askConfirm('确定删除这个代理？')) { await window.api.proxyRemove(+b.dataset.proxyDel); refreshProxies(); }
  });
}
function switchView(proxy) {
  $('#envView').style.display = proxy ? 'none' : '';
  $('#proxyView').style.display = proxy ? '' : 'none';
  $('#navEnv').classList.toggle('on', !proxy);
  $('#navProxy').classList.toggle('on', proxy);
  if (proxy) refreshProxies(); else refresh();
}
$('#navEnv').onclick = e => { e.preventDefault(); switchView(false); };
$('#navProxy').onclick = e => { e.preventDefault(); switchView(true); };
$('#btnNewProxy').onclick = () => { $('#proxyForm').reset(); $('#proxyDialog').showModal(); };
$('#proxyCancel').onclick = () => $('#proxyDialog').close();
$('#proxyForm').onsubmit = async ev => {
  ev.preventDefault();
  const f = ev.target;
  await window.api.proxyAdd({ type: f.type.value, host: f.host.value.trim(),
    port: +f.port.value, region: f.region.value.trim(),
    username: f.username.value.trim(), password: f.password.value });
  $('#proxyDialog').close(); refreshProxies();
};
$('#btnCheckAllProxy').onclick = async () => {
  const rows = await window.api.proxyList();
  for (const p of rows) await window.api.proxyCheck(p.id);
  refreshProxies();
};

// ---- 主宿主机 / 批量条 / 窗口模块 / 代理批量导入 ----
let hostInfo = null;
window.api.settingsGet().then(st => {
  if (st && st.language && st.language !== LANG) applyLang(st.language);
}).catch(() => {});
applyLang(LANG);
window.api.hostInfo().then(async h => {
  hostInfo = h;
  let ver = '';
  try { const r = await window.api.appVersion(); if (r && r.ok) ver = `<br>v${esc(r.data)}`; } catch {}
  $('#sideFoot').innerHTML = `本机：${esc(h.hostName)}<br>一账号一独立浏览器${ver}`;
});
$('#btnSetHome').onclick = async () => {
  if (!editingId || !hostInfo) return showMsg('先保存环境再锚定，或本机信息未就绪');
  await window.api.update(editingId,
    { homeHostId: hostInfo.hostId, homeHostName: hostInfo.hostName });
  $('#homeInfo').textContent = `主宿主机：${hostInfo.hostName}（本机）`;
  refresh();
};
$('#bbOpen').onclick = () => batch(false);
$('#bbTile').onclick = () => batch(true);
$('#bbStop').onclick = async () => { await window.api.batchStop([...checked]); refresh(); };
$('#bbClear').onclick = () => { checked.clear(); refresh(); };

async function refreshWindows() {
  const rows = await window.api.winList();
  $('#winRows').innerHTML = rows.length ? rows.map(w => `<tr>
    <td class="num">${w.id}</td><td class="name">${esc(w.name)}</td>
    <td><span class="tag">${esc(w.platform || '—')}</span></td>
    <td><span class="dot g"></span>${(STATUS[w.status] || STATUS.running)[1]}</td>
    <td class="sub">${timeText(w.lastOpened)}</td>
    <td><button class="open" data-win-focus="${w.id}">聚焦</button>
    <button class="more" data-win-stop="${w.id}">关闭</button></td></tr>`).join('')
    : '<tr class="empty"><td colspan="6">没有已开窗口，去环境列表启动</td></tr>';
  document.querySelectorAll('[data-win-focus]').forEach(b => b.onclick = async () => {
    const ok = await window.api.winFocus(+b.dataset.winFocus);
    $('#winMsg').textContent = ok ? '' : '聚焦失败：窗口可能已关闭或系统不支持';
    $('#winMsg').style.display = ok ? 'none' : 'block';
  });
  document.querySelectorAll('[data-win-stop]').forEach(b => b.onclick = async () => {
    await window.api.stop(+b.dataset.winStop); refreshWindows(); refresh();
  });
}
$('#btnWinRefresh').onclick = refreshWindows;
$('#btnTileOpen').onclick = async () => {
  const rs = await window.api.winTile();
  const bad = rs.filter(r => !r.ok).length;
  $('#winMsg').textContent = rs.length === 0 ? '没有已开窗口可平铺'
    : bad ? `已平铺 ${rs.length - bad}/${rs.length}，${bad} 个窗口移动失败（可能已关闭）`
    : `已平铺 ${rs.length} 个窗口`;
  $('#winMsg').style.display = 'block';
};
function switchWin() {
  $('#envView').style.display = 'none';
  $('#proxyView').style.display = 'none';
  $('#winView').style.display = '';
  $('#navEnv').classList.remove('on');
  $('#navProxy').classList.remove('on');
  $('#navWin').classList.add('on');
  refreshWindows();
}
$('#navWin').onclick = e => { e.preventDefault(); switchWin(); };
const _switchView = switchView;
switchView = function (proxy) {
  $('#winView').style.display = 'none';
  $('#navWin').classList.remove('on');
  _switchView(proxy);
};
$('#btnImportProxy').onclick = () => {
  $('#importText').value = ''; $('#importResult').textContent = '';
  $('#importDialog').showModal();
};
$('#importCancel').onclick = () => $('#importDialog').close();
$('#importForm').onsubmit = async ev => {
  ev.preventDefault();
  const r = await window.api.proxyImport($('#importText').value);
  $('#importResult').textContent =
    `导入成功 ${r.added} 条，重复跳过 ${r.skipped} 条` +
    (r.errors.length ? `，失败 ${r.errors.length} 行（第 ${r.errors.map(e => e.line).join('、')} 行）` : '');
  refreshProxies();
  if (!r.errors.length) setTimeout(() => $('#importDialog').close(), 800);
};


// ---- 同步中心 / 保险库 / 设置 ----
const VIEWS = ['envView', 'proxyView', 'winView', 'syncView', 'vaultView', 'settingsView'];
const NAVS = { envView: 'navEnv', proxyView: 'navProxy', winView: 'navWin',
  syncView: 'navSync', vaultView: 'navVault', settingsView: 'navSettings' };
function showView(view) {
  for (const v of VIEWS) document.getElementById(v).style.display = v === view ? '' : 'none';
  for (const [v, n] of Object.entries(NAVS)) {
    document.getElementById(n).classList.toggle('on', v === view);
  }
  if (view === 'syncView') refreshSync();
  if (view === 'vaultView') refreshVault();
  if (view === 'settingsView') refreshSettings();
  if (view === 'proxyView') refreshProxies();
  if (view === 'winView') refreshWindows();
  if (view === 'envView') refresh();
}
for (const [view, nav] of Object.entries(NAVS)) {
  document.getElementById(nav).onclick = e => { e.preventDefault(); showView(view); };
}
function syncShow(text) {
  const m = $('#syncMsg');
  m.textContent = text || ''; m.style.display = text ? 'block' : 'none';
}
async function refreshSync() {
  const [r, st] = await Promise.all([
    window.api.list({ pageSize: 500 }), window.api.settingsGet()]);
  $('#syncDirInfo').textContent =
    `同步目录：${st.syncDirEffective} · 口令：${st.hasPassphrase ? '已设置' : '未设置（去设置页填）'}`;
  const rows = [];
  for (const e of r.rows) {
    const s = await window.api.syncStatus(e.id);
    const d = s.ok ? s.data : {};
    const lease = d.lease && d.lease.held
      ? `${esc(d.lease.holder)} 占用中` : '空闲';
    rows.push(`<tr><td class="num">${e.id}</td><td class="name">${esc(e.name)}</td>
      <td><span class="dot ${(STATUS[e.status] || STATUS.stopped)[0]}"></span>${(STATUS[e.status] || STATUS.stopped)[1]}</td>
      <td>${esc(e.healState || 'IDLE')}</td>
      <td>${d.current ? 'v' + d.current + '（共 ' + (d.versions || []).length + ' 版）' : '未同步'}</td>
      <td>${lease}</td>
      <td><button class="open" data-sync-push="${e.id}">推送同步</button>
      <button class="more" data-sync-pull="${e.id}">拉取注入</button>
      <button class="more" data-sync-rollback="${e.id}">回滚</button>
      <button class="more" data-heal-patrol="${e.id}">自愈巡检</button>
      <button class="more" data-sync-force="${e.id}">强制接管</button></td></tr>`);
  }
  $('#syncRows').innerHTML = rows.length ? rows.join('')
    : '<tr class="empty"><td colspan="7">还没有环境</td></tr>';
  const act = async (btn, fn, done) => {
    btn.disabled = true; syncShow('');
    const r = await fn();
    syncShow(r && r.ok === false ? `失败：${r.error}` : done(r && r.data));
    refreshSync(); refresh();
  };
  document.querySelectorAll('[data-sync-push]').forEach(b => b.onclick = () =>
    act(b, () => window.api.syncPush(+b.dataset.syncPush),
      d => `已推送 v${d.version}（${d.cookieCount} 个 cookie，密文入仓）`));
  document.querySelectorAll('[data-sync-pull]').forEach(b => b.onclick = () =>
    act(b, () => window.api.syncPull(+b.dataset.syncPull, {}),
      d => `已拉取注入 v${d.version}（${d.imported}/${d.total}）`));
  document.querySelectorAll('[data-sync-rollback]').forEach(b => b.onclick = async () => {
    const v = prompt('回滚到哪个版本？输入版本号');
    if (!v) return;
    act(b, () => window.api.syncRollback(+b.dataset.syncRollback, +v),
      () => `已回滚指针到 v${v}，拉取注入后生效`);
  });
  document.querySelectorAll('[data-heal-patrol]').forEach(b => b.onclick = () =>
    act(b, () => window.api.healPatrol(+b.dataset.healPatrol),
      d => `巡检完成：${d.state}${d.healed ? '（已自愈）' : ''}`));
  document.querySelectorAll('[data-sync-force]').forEach(b => b.onclick = async () => {
    if (await askConfirm('强制接管租约？另一台机器可能正在用这个环境，双开有吊销风险。')) {
      act(b, () => window.api.syncForceTakeover(+b.dataset.syncForce), () => '已强制接管');
    }
  });
}
$('#btnSyncRefresh').onclick = refreshSync;
async function refreshVault() {
  const r = await window.api.list({ pageSize: 500 });
  $('#vaultRows').innerHTML = r.rows.length ? r.rows.map(e => `<tr>
    <td class="num">${e.id}</td><td class="name">${esc(e.name)}</td>
    <td><span class="tag">${esc(e.platform || '—')}</span></td>
    <td>${e.vaultEntryId ? '条目 ' + esc(e.vaultEntryId) : '<span class="sub">未绑定</span>'}</td>
    <td>${e.autoHeal === false ? '关' : '开（硬限 2 次）'}</td>
    <td><span class="dot ${(STATUS[e.status] || STATUS.stopped)[0]}"></span>${(STATUS[e.status] || STATUS.stopped)[1]}</td>
    <td><button class="more" data-vault-edit="${e.id}">编辑绑定</button>
    <button class="open" data-vault-patrol="${e.id}">自愈巡检</button></td></tr>`).join('')
    : '<tr class="empty"><td colspan="7">还没有环境</td></tr>';
  document.querySelectorAll('[data-vault-edit]').forEach(b => b.onclick = () =>
    openDialog(+b.dataset.vaultEdit));
  document.querySelectorAll('[data-vault-patrol]').forEach(b => b.onclick = async () => {
    const r = await window.api.healPatrol(+b.dataset.vaultPatrol);
    alert(r.ok ? `巡检完成：${r.data.state}` : `巡检失败：${r.error}`);
    refreshVault(); refresh();
  });
}
async function refreshSettings() {
  const st = await window.api.settingsGet();
  const f = $('#settingsForm');
  f.language.value = st.language || 'zh';
  f.syncDir.value = st.syncDir || '';
  if (f.syncTargetType) f.syncTargetType.value = st.syncTargetType || 'local';
  if (f.updateRepo) f.updateRepo.value = st.updateRepo || '';
  if (window.api.cftStatus) window.api.cftStatus().then(c => {
    $('#cftState').textContent = c.installed
      ? `锁定版浏览器 ${c.version} 已托管：${c.executablePath}`
      : `锁定版浏览器 ${c.version} 未托管（${c.reason}），点上方按钮下载校验`;
  });
  f.runnerCommand.value = st.runnerCommand || '';
  f.runnerArgs.value = (st.runnerArgs || []).join(' ');
  f.syncPassphrase.value = '';
  $('#passphraseState').textContent = st.hasPassphrase
    ? '同步口令已设置（系统加密存储）' : '同步口令未设置，同步推送/拉取前必须设置';
}
$('#settingsForm').onsubmit = async ev => {
  ev.preventDefault();
  const f = ev.target;
  const patch = { language: f.language.value, syncDir: f.syncDir.value.trim(),
    runnerCommand: f.runnerCommand.value.trim(),
    runnerArgs: f.runnerArgs.value.trim() ? f.runnerArgs.value.trim().split(/\s+/) : [],
    syncTargetType: f.syncTargetType ? f.syncTargetType.value : 'local',
    updateRepo: f.updateRepo ? f.updateRepo.value.trim() : '' };
  if (f.syncPassphrase.value) patch.syncPassphrase = f.syncPassphrase.value;
  const r = await window.api.settingsSet(patch);
  const m = $('#settingsMsg');
  m.textContent = r.ok ? '设置已保存' : `保存失败：${r.error}`;
  m.style.display = 'block';
  if (r.ok) { applyLang(f.language.value); refreshSettings(); }
};
if (window.api.onHealAlert) {
  window.api.onHealAlert(d => {
    showMsg(`⚠ 环境「${d.name}」需真人处理：${d.detail || d.state}`);
    refresh();
  });
}

// ---- 第四阶段：同步目标/CfT/更新/群控 ----
const settingsMsg = t => { const m = $('#settingsMsg'); m.textContent = t; m.style.display = 'block'; };
if ($('#btnSyncTargetTest')) $('#btnSyncTargetTest').onclick = async () => {
  const f = $('#settingsForm');
  const cfg = { type: f.syncTargetType.value, path: f.syncDir.value.trim() };
  const r = await window.api.syncTargetTest(cfg);
  settingsMsg(r.ok ? `连通测试：${JSON.stringify(r.data)}` : `连通测试失败：${r.error}`);
};
if ($('#btnCft')) $('#btnCft').onclick = async () => {
  settingsMsg('正在下载/校验锁定版浏览器…');
  const r = await window.api.cftEnsure();
  settingsMsg(r.ok ? `浏览器已就绪：${r.data.executablePath}` : `下载失败：${r.error}`);
  refreshSettings();
};
async function checkUpdateBanner() {
  try {
    const r = await window.api.updateCheck();
    if (r.ok && r.data && r.data.updateAvailable) {
      $('#updateBannerText').textContent = T('update.available', { version: r.data.latestVersion });
      $('#btnUpdateNow').textContent = T('update.now');
      $('#btnUpdateLater').textContent = T('update.later');
      $('#updateBanner').style.display = 'flex';
      return r.data;
    }
  } catch {}
  return null;
}
if ($('#btnUpdateLater')) $('#btnUpdateLater').onclick = () => { $('#updateBanner').style.display = 'none'; };
if ($('#btnUpdateNow')) $('#btnUpdateNow').onclick = async () => {
  const btn = $('#btnUpdateNow');
  btn.disabled = true;
  $('#updateBannerText').textContent = T('update.downloading', { percent: 0 });
  const r = await window.api.updateApplyOnline();
  if (!r.ok) {
    btn.disabled = false;
    $('#updateBannerText').textContent = T('update.failed', { error: r.error });
  } else if (r.data && r.data.upToDate) {
    $('#updateBanner').style.display = 'none';
  } else {
    $('#updateBannerText').textContent = T('update.applying');
  }
};
if (window.api.onUpdateProgress) window.api.onUpdateProgress(p => {
  if (p.stage === 'downloading') {
    $('#updateBanner').style.display = 'flex';
    $('#updateBannerText').textContent = T('update.downloading', { percent: p.percent ?? 0 });
  } else if (p.stage === 'staging' || p.stage === 'restarting') {
    $('#updateBannerText').textContent = T('update.applying');
  }
});
setTimeout(checkUpdateBanner, 1500); // 启动自动检查更新
if ($('#btnUpdateCheck')) $('#btnUpdateCheck').onclick = async () => {
  const r = await window.api.updateCheck();
  settingsMsg(r.ok ? (r.data.skipped ? '未配置更新仓库，跳过 GitHub 检查，可导入本地更新包'
    : r.data.updateAvailable ? `有新版 ${r.data.latestVersion}，点顶部横幅「立即更新」` : '已是最新版')
    : `检查失败：${r.error}`);
  if (r.ok && r.data && r.data.updateAvailable) checkUpdateBanner();
};
if ($('#btnUpdateImport')) $('#btnUpdateImport').onclick = async () => {
  const r = await window.api.updateImportLocal();
  settingsMsg(r.ok ? (r.data.canceled ? '已取消' :
    `更新包已准备：${r.data.version || ''}，按提示重启替换`) : `导入失败：${r.error}`);
};
if ($('#btnGroupStart')) $('#btnGroupStart').onclick = async () => {
  const rows = await window.api.winList();
  if (!rows || rows.length < 2) { $('#groupState').textContent = '群控需要至少 2 个已启动环境'; return; }
  const rhythm = { enabled: !!($('#chkHumanDelay')?.checked || $('#chkHumanTraj')?.checked),
    randomDelay: !!$('#chkHumanDelay')?.checked,
    trajectory: !!$('#chkHumanTraj')?.checked };
  const r = await window.api.groupStart(rows[0].id, rows.slice(1).map(w => w.id), rhythm);
  $('#groupState').textContent = r.ok
    ? `群控运行中：主窗 ${rows[0].name}，子窗 ${rows.length - 1} 个`
    : `群控启动失败：${r.error}`;
};
if ($('#btnGroupStop')) $('#btnGroupStop').onclick = async () => {
  await window.api.groupStop();
  $('#groupState').textContent = '群控已停止';
};
// ---- 窗口缩略图墙 ----
let thumbTimer = null;
async function refreshThumbWall() {
  const wall = $('#thumbWall');
  if (!wall || wall.style.display === 'none') return;
  const r = await window.api.winThumbnails();
  if (!r.ok) { wall.innerHTML = `<div class="hint">${esc(T('win.thumbFail'))}：${esc(r.error)}</div>`; return; }
  const rows = r.data;
  wall.innerHTML = rows.length ? rows.map(w => `
    <div class="thumb-card" data-thumb-focus="${w.id}" title="${esc(w.name)}">
      ${w.shot && w.shot.ok
        ? `<img src="${w.shot.dataUrl}" alt="${esc(w.name)}">`
        : `<div class="thumb-err">${esc(T('win.thumbFail'))}<br>${esc((w.shot && w.shot.error) || '')}</div>`}
      <div class="thumb-meta"><div class="t"><span class="dot g"></span>${esc(w.name)}
        <span class="tag">${esc(w.platform || '—')}</span></div>
      <div class="u">${esc((w.shot && (w.shot.title || w.shot.url)) || '')}</div></div>
    </div>`).join('')
    : `<div class="hint">${esc(T('win.thumbEmpty'))}</div>`;
  document.querySelectorAll('[data-thumb-focus]').forEach(c => c.onclick = async () => {
    await window.api.winFocus(+c.dataset.thumbFocus);
  });
}
if ($('#btnThumbWall')) $('#btnThumbWall').onclick = async () => {
  const wall = $('#thumbWall');
  const show = wall.style.display === 'none';
  wall.style.display = show ? '' : 'none';
  if (thumbTimer) { clearInterval(thumbTimer); thumbTimer = null; }
  if (show) {
    wall.innerHTML = `<div class="hint">${esc(T('win.thumbLoading'))}</div>`;
    await refreshThumbWall();
    thumbTimer = setInterval(refreshThumbWall, 5000); // 打开时每 5 秒刷新
  }
};

// 代理池下拉选择 + 手动改字段自动切回手动
if ($('#proxyPick')) $('#proxyPick').onchange = applyProxyPick;
for (const sel of ['proxyType','proxyHost','proxyPort','proxyRegion','proxyUser','proxyPass']) {
  const el = document.querySelector(`#envForm [name="${sel}"]`);
  if (el) el.addEventListener('input', () => {
    const pick = $('#proxyPick');
    if (pick && pick.value) { pick.value = ''; $('#probeResult').textContent = '已切回手动填写'; }
  });
}
// 设置页数据位置
async function refreshDataDir() {
  const el = $('#dataDirPath');
  if (!el || !window.api.appDataDir) return;
  try { const r = await window.api.appDataDir(); if (r.ok) el.value = r.data; } catch {}
}
refreshDataDir();
if ($('#btnOpenDataDir')) $('#btnOpenDataDir').onclick = async () => {
  const r = await window.api.appOpenDataDir();
  settingsMsg(r.ok ? `已打开：${r.data}` : `打开失败：${r.error}`);
};

// 时区方式切换：自动禁用手动输入
const tzModeSel = document.querySelector('#envForm [name="fpTimezoneMode"]');
if (tzModeSel) tzModeSel.onchange = () => {
  document.querySelector('#envForm [name="fpTimezone"]').disabled = tzModeSel.value === 'auto';
};
