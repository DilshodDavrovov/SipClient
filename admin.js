'use strict';

/* ------------------------------------------------------------------ */
/* Connection settings — shared with the operator app (index.html) so  */
/* a machine already configured there connects with no re-entry.       */
/* ------------------------------------------------------------------ */
const ADMIN_KEY = 'sipOperator.admin.v1';
const OPERATOR_KEY = 'sipOperator.config.v1';

function loadCfg() {
  let cfg = {};
  try { cfg = JSON.parse(localStorage.getItem(ADMIN_KEY)) || {}; } catch (e) {}
  if (!cfg.backendUrl || !cfg.apiKey) {
    try {
      const op = JSON.parse(localStorage.getItem(OPERATOR_KEY)) || {};
      if (!cfg.backendUrl && op.backendUrl) cfg.backendUrl = op.backendUrl;
      if (!cfg.apiKey && op.backendToken) cfg.apiKey = op.backendToken;
    } catch (e) {}
  }
  return cfg;
}
function saveCfg(cfg) { localStorage.setItem(ADMIN_KEY, JSON.stringify(cfg)); }

const $ = (id) => document.getElementById(id);
let cfg = loadCfg();
$('backendUrl').value = cfg.backendUrl || 'http://localhost:3001';
$('apiKey').value = cfg.apiKey || '';

function base() { return ($('backendUrl').value || '').replace(/\/+$/, ''); }
function headers() { return { 'Content-Type': 'application/json', 'X-Api-Key': $('apiKey').value }; }

async function api(path, opts = {}) {
  const res = await fetch(base() + path, { ...opts, headers: { ...headers(), ...(opts.headers || {}) } });
  const txt = await res.text();
  let data = null;
  try { data = txt ? JSON.parse(txt) : null; } catch (e) { data = { raw: txt }; }
  if (!res.ok) throw new Error((data && data.error) || ('HTTP ' + res.status));
  return data;
}

function setStatus(state) {
  const dot = $('statusDot');
  dot.className = 'dot' + (state === 'ok' ? ' ok' : state === 'err' ? ' err' : '');
}

async function connect() {
  saveCfg({ backendUrl: base(), apiKey: $('apiKey').value });
  try {
    await api('/api/status');
    setStatus('ok');
    await refreshRegions();
  } catch (e) {
    setStatus('err');
    alert('Не удалось подключиться: ' + e.message);
  }
}
$('connectBtn').onclick = connect;

/* ------------------------------------------------------------------ */
/* Tabs                                                                 */
/* ------------------------------------------------------------------ */
document.querySelectorAll('.tabs button').forEach((b) => {
  b.onclick = () => {
    document.querySelectorAll('.tabs button').forEach((x) => x.classList.remove('active'));
    document.querySelectorAll('.panel').forEach((x) => x.classList.remove('active'));
    b.classList.add('active');
    $('panel-' + b.dataset.tab).classList.add('active');
    if (b.dataset.tab === 'sync') refreshSyncStatus();
    if (b.dataset.tab === 'autodial') { refreshAutodial(); showAutodialLog(); }
  };
});

/* ------------------------------------------------------------------ */
/* Regions                                                              */
/* ------------------------------------------------------------------ */
let regionsCache = [];

function esc(s) { return String(s == null ? '' : s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c])); }

async function refreshRegions() {
  const { regions } = await api('/api/regions');
  regionsCache = regions;
  renderRegionsTable();
  fillRegionSelects();
}

function renderRegionsTable() {
  if (!regionsCache.length) {
    $('regionsTableWrap').innerHTML = '<p class="muted">Регионы ещё не заданы. Нажмите «+ Добавить регион».</p>';
    return;
  }
  const rows = regionsCache.map((r) => `
    <tr>
      <td><b>${esc(r.name)}</b></td>
      <td>${esc(r.trunkDid) || '<span class="muted">—</span>'}</td>
      <td>${r.outboundPrefix ? '<span class="pill">' + esc(r.outboundPrefix) + '</span>' : '<span class="muted">нет</span>'}</td>
      <td>${esc(r.queue) || '<span class="muted">—</span>'}</td>
      <td>${r.inboundDid ? esc(r.inboundDid) : '<span class="muted">—</span>'}${r.inboundTarget ? ' <span class="muted">→</span> <span class="pill">' + esc(r.inboundTarget) + '</span>' : ''}</td>
      <td>${r.oblast1c ? '<span class="pill">' + esc(r.oblast1c) + '</span>' : '<span class="muted">нет</span>'}</td>
      <td>${esc(r.agentExtensions) || '<span class="muted">—</span>'}<br><span class="muted">${r.agentCount} доб.</span></td>
      <td>${r.contactCount}</td>
      <td style="white-space:nowrap">
        <button class="btn small ghost" data-edit="${r.id}">Изм.</button>
        <button class="btn small danger" data-del="${r.id}">Удл.</button>
      </td>
    </tr>`).join('');
  $('regionsTableWrap').innerHTML = `
    <table>
      <thead><tr><th>Регион</th><th>Транк / DID</th><th>Префикс</th><th>Очередь</th><th>Входящий (DID → назн.)</th><th>Область (1C)</th><th>Агенты</th><th>Контактов</th><th></th></tr></thead>
      <tbody>${rows}</tbody>
    </table>`;
  $('regionsTableWrap').querySelectorAll('[data-edit]').forEach((b) => b.onclick = () => openRegionModal(b.dataset.edit));
  $('regionsTableWrap').querySelectorAll('[data-del]').forEach((b) => b.onclick = () => deleteRegion(b.dataset.del));
}

// 1C "Область" reference — the exact names the 1C service expects in the
// {"Region": "..."} request body. A region's oblast_1c must be one of these.
const OBLAST_LIST = [
  'АНДИЖАН', 'БУХАРА', 'ДЖИЗАК', 'КАРАКАЛПАКСТАН', 'КАШКАДАРЬЯ', 'НАВОИЙ',
  'НАМАНГАН', 'САМАРКАНД', 'СУРХАНДАРЬЯ', 'СЫРДАРЯ', 'ТАШКЕНТ',
  'ТОШКЕНТ ВИЛОЯТИ', 'ФЕРГАНА', 'ХОРЕЗМ',
];

function fillRegionSelects() {
  const opts = regionsCache.map((r) => `<option value="${r.id}">${esc(r.name)}</option>`).join('');
  const ph = '<option value="">— выберите регион —</option>';
  $('contactsRegion').innerHTML = ph + opts;
}

function fillOblastSelect(selected) {
  const opts = OBLAST_LIST.map((o) => `<option value="${esc(o)}"${o === selected ? ' selected' : ''}>${esc(o)}</option>`).join('');
  $('rOblast1c').innerHTML = '<option value="">— не синхронизировать —</option>' + opts;
}

function openRegionModal(id) {
  const r = id ? regionsCache.find((x) => String(x.id) === String(id)) : null;
  $('regionModalTitle').textContent = r ? 'Регион: ' + r.name : 'Новый регион';
  $('regionId').value = r ? r.id : '';
  $('rName').value = r ? r.name : '';
  $('rTrunk').value = r ? r.trunkDid : '';
  $('rPrefix').value = r ? r.outboundPrefix : '';
  $('rQueue').value = r ? r.queue : '';
  $('rAgents').value = r ? r.agentExtensions : '';
  $('rInbound').value = r ? r.inboundDid : '';
  $('rInboundTarget').value = r ? r.inboundTarget : '';
  $('rInboundIvr').value = r ? r.inboundIvr : '';
  fillOblastSelect(r ? r.oblast1c : '');
  $('regionMsg').className = 'msg';
  $('regionModal').classList.add('show');
}
$('addRegionBtn').onclick = () => openRegionModal(null);
$('regionCancel').onclick = () => $('regionModal').classList.remove('show');

$('regionSave').onclick = async () => {
  const id = $('regionId').value;
  const body = {
    name: $('rName').value.trim(),
    trunkDid: $('rTrunk').value.trim(),
    outboundPrefix: $('rPrefix').value.trim(),
    queue: $('rQueue').value.trim(),
    agentExtensions: $('rAgents').value.trim(),
    inboundDid: $('rInbound').value.trim(),
    inboundTarget: $('rInboundTarget').value.trim(),
    inboundIvr: $('rInboundIvr').value.trim(),
    oblast1c: $('rOblast1c').value,
  };
  if (!body.name) { showMsg('regionMsg', 'err', 'Укажите название региона'); return; }
  try {
    await api(id ? '/api/regions/' + id : '/api/regions', {
      method: id ? 'PUT' : 'POST', body: JSON.stringify(body),
    });
    $('regionModal').classList.remove('show');
    await refreshRegions();
  } catch (e) { showMsg('regionMsg', 'err', e.message); }
};

async function deleteRegion(id) {
  const r = regionsCache.find((x) => String(x.id) === String(id));
  if (!confirm(`Удалить регион «${r ? r.name : id}»? Контакты останутся, но потеряют привязку к региону.`)) return;
  await api('/api/regions/' + id, { method: 'DELETE' });
  await refreshRegions();
}

function showMsg(el, kind, text) { const n = $(el); n.className = 'msg ' + kind; n.textContent = text; }

/* ------------------------------------------------------------------ */
/* 1C sync — status table + manual "sync now"                           */
/* ------------------------------------------------------------------ */
function fmtTime(ts) {
  if (!ts) return '—';
  try { return new Date(ts).toLocaleString('ru-RU'); } catch (e) { return String(ts); }
}

async function refreshSyncStatus() {
  let st;
  try { st = await api('/api/sync/status'); }
  catch (e) { showMsg('syncSummary', 'err', e.message); return; }
  const per = st.perRegion || {};
  const names = Object.keys(per);
  const summary = st.running
    ? 'Идёт синхронизация…'
    : `Последний запуск: ${fmtTime(st.lastRunAt)} · ` +
      (st.lastError ? ('ошибка: ' + esc(st.lastError)) : ('успешно ' + fmtTime(st.lastOkAt))) +
      ` · интервал ${Math.round((st.intervalMs || 60000) / 1000)} с`;
  const sm = $('syncSummary'); sm.className = 'msg ' + (st.lastError ? 'err' : 'ok'); sm.style.display = 'block'; sm.innerHTML = summary;

  if (!names.length) {
    $('syncTableWrap').innerHTML = '<p class="muted">Ещё не было ни одной синхронизации, либо ни у одного региона не задана «Область (1C)».</p>';
    return;
  }
  const rows = names.map((n) => {
    const r = per[n];
    return `<tr>
      <td><b>${esc(n)}</b></td>
      <td>${r.fetched}</td>
      <td>${r.upserted}</td>
      <td>${r.deleted ? '<span style="color:var(--danger)">' + r.deleted + '</span>' : 0}</td>
      <td>${r.error ? '<span style="color:var(--danger)">' + esc(r.error) + '</span>' : '<span class="muted">—</span>'}</td>
      <td class="muted">${fmtTime(r.at)}</td>
    </tr>`;
  }).join('');
  $('syncTableWrap').innerHTML = `
    <table>
      <thead><tr><th>Регион</th><th>Получено из 1C</th><th>Обновлено</th><th>Удалено</th><th>Ошибка</th><th>Время</th></tr></thead>
      <tbody>${rows}</tbody>
    </table>`;
}

$('refreshSyncBtn').onclick = refreshSyncStatus;
$('runSyncBtn').onclick = async () => {
  const btn = $('runSyncBtn'); btn.disabled = true; btn.textContent = 'Синхронизация…';
  try {
    await api('/api/sync/run', { method: 'POST' });
    await refreshSyncStatus();
  } catch (e) { showMsg('syncSummary', 'err', e.message); }
  finally { btn.disabled = false; btn.textContent = 'Синхронизировать сейчас'; }
};

/* ------------------------------------------------------------------ */
/* Region contacts                                                      */
/* ------------------------------------------------------------------ */
$('loadContactsBtn').onclick = async () => {
  const id = Number($('contactsRegion').value);
  if (!id) { $('contactsTableWrap').innerHTML = '<p class="muted">Выберите регион.</p>'; return; }
  const { total, rows } = await api(`/api/regions/${id}/contacts?limit=1000`);
  if (!rows.length) { $('contactsTableWrap').innerHTML = '<p class="muted">В этом регионе пока нет контактов.</p>'; return; }
  const body = rows.map((r) => `
    <tr>
      <td>${esc(r.companyName) || '<span class="muted">—</span>'}</td>
      <td>${r.phones.map((p) => '<span class="pill">' + esc(p) + '</span>').join(' ') || '<span class="muted">—</span>'}</td>
      <td>${esc(r.code) || '<span class="muted">—</span>'}</td>
      <td>${esc(r.operatorExtension) || '<span class="muted">—</span>'}</td>
    </tr>`).join('');
  $('contactsTableWrap').innerHTML = `
    <p class="note">Всего в регионе: <b>${total}</b>${total > 1000 ? ' (показаны первые 1000)' : ''}</p>
    <table>
      <thead><tr><th>Контрагент</th><th>Телефоны</th><th>Код</th><th>Оператор</th></tr></thead>
      <tbody>${body}</tbody>
    </table>`;
};

/* ------------------------------------------------------------------ */
/* Inbound routing test                                                 */
/* ------------------------------------------------------------------ */
$('testRouteBtn').onclick = async () => {
  const number = $('testNumber').value.trim();
  const did = $('testDid').value.trim();
  if (!number) { showMsg('testMsg', 'err', 'Введите номер звонящего'); return; }
  try {
    const q = new URLSearchParams({ number, did }).toString();
    const r = await api('/api/route?' + q);
    if (r.found && r.target) {
      showMsg('testMsg', 'ok', `Регион «${r.region.name}» → назначение ${r.target}` +
        (r.region.agentExtensions ? ` (агенты ${r.region.agentExtensions})` : ''));
    } else if (r.found) {
      showMsg('testMsg', 'err', `Регион «${r.region.name}» найден, но «Вх. назначение» не задано — звонок уйдёт в fallback.`);
    } else {
      showMsg('testMsg', 'err', 'Номер не привязан ни к одному региону — звонок уйдёт в fallback дайлплана.');
    }
  } catch (e) { showMsg('testMsg', 'err', e.message); }
};

/* ------------------------------------------------------------------ */
/* Boot                                                                 */
/* ------------------------------------------------------------------ */
if (cfg.backendUrl && cfg.apiKey) connect();

/* ------------------------------------------------------------------ */
/* Автообзвон — настройки по регионам, операторы, очередь               */
/* (server/src/autodial.js)                                            */
/* ------------------------------------------------------------------ */
const AUTODIAL_STATE = {
  dialing: 'набор', ringing: 'вызов клиента', in_call: 'разговор', wrapup: 'итог звонка', pause: 'пауза', busy: 'другой звонок',
  empty: 'некому звонить', loading: 'загрузка списка', error: 'ошибка', stopped: 'остановлен',
};

async function refreshAutodial() {
  let data;
  try { data = await api('/api/autodial/settings'); }
  catch (e) { showMsg('autodialMsg', 'err', e.message); return; }
  const num = (r, k, w) => `<input class="f" style="width:${w || 64}px" data-k="${k}" data-r="${r.regionId}" value="${esc(r[k])}" />`;
  const rows = data.regions.map((r) => {
    const list = r.list
      ? (r.list.loading ? 'загрузка…' : r.list.error ? '<span style="color:var(--danger)">' + esc(r.list.error) + '</span>'
        : r.list.count + ' кл.<br><span class="muted">' + fmtTime(r.list.fetchedAt) + '</span>')
      : '<span class="muted">—</span>';
    const noOblast = r.oblast1c ? '' : ' disabled title="у региона не указана область 1С"';
    return `<tr>
      <td><label><input type="checkbox" data-k="enabled" data-r="${r.regionId}"${r.enabled ? ' checked' : ''}${noOblast} /> <b>${esc(r.regionName)}</b></label>
        <br><span class="muted">${esc(r.oblast1c) || 'нет области 1С'}</span></td>
      <td>${num(r, 'extensions', 150)}</td>
      <td>${num(r, 'pause_sec')}</td>
      <td>${num(r, 'max_attempts')}</td>
      <td>${num(r, 'retry_min')}</td>
      <td>${num(r, 'days_without_purchase')}</td>
      <td>${num(r, 'months_history')}</td>
      <td>${num(r, 'refresh_min')}</td>
      <td>${list}</td>
      <td><button class="btn small" data-save="${r.regionId}">Сохранить</button></td>
    </tr>`;
  }).join('');
  $('autodialTableWrap').innerHTML = `<table>
    <thead><tr><th>Регион</th><th>Операторы</th><th>Пауза, с</th><th>Попыток в день</th><th>Повтор через, мин</th>
      <th>Дней без закупки</th><th>Месяцев истории</th><th>Обновлять список, мин</th><th>Список 1С</th><th></th></tr></thead>
    <tbody>${rows}</tbody></table>`;
  $('autodialTableWrap').querySelectorAll('[data-save]').forEach((b) => { b.onclick = () => saveAutodial(b.dataset.save); });

  const regionName = (id) => { const r = data.regions.find((x) => x.regionId === id); return r ? r.regionName : id; };
  const opRow = (o) => {
    const state = esc(AUTODIAL_STATE[o.state] || o.state) + (o.message ? ' — ' + esc(o.message) : '');
    return `<tr>
      <td><b>${esc(o.extension)}</b></td><td>${esc(regionName(o.regionId))}</td>
      <td>${o.active ? state : '<span class="muted">' + state + '</span>'}</td>
      <td>${o.current ? esc(o.current.clientName) + ' <span class="muted">' + esc(o.current.phone) + '</span>' : ''}</td>
      <td>${o.stats.calls} / ${o.stats.answered}</td></tr>`;
  };
  $('autodialOpsWrap').innerHTML = data.operators.length
    ? `<table><thead><tr><th>Внутр.</th><th>Регион</th><th>Состояние</th><th>Сейчас</th><th>Звонков / ответили</th></tr></thead>
       <tbody>${data.operators.map(opRow).join('')}</tbody></table>`
    : '<p class="muted">Никто ещё не нажимал «Старт».</p>';

  const sel = $('autodialQueueRegion');
  const prev = sel.value;
  sel.innerHTML = data.regions.filter((r) => r.enabled)
    .map((r) => `<option value="${r.regionId}">${esc(r.regionName)}</option>`).join('')
    || '<option value="">— нет включённых регионов —</option>';
  if (prev && [...sel.options].some((o) => o.value === prev)) sel.value = prev;
}

async function saveAutodial(regionId) {
  const body = {};
  $('autodialTableWrap').querySelectorAll(`[data-r="${regionId}"]`).forEach((inp) => {
    body[inp.dataset.k] = inp.type === 'checkbox' ? inp.checked : inp.value;
  });
  if (body.enabled && !String(body.extensions || '').trim()) {
    showMsg('autodialMsg', 'err', 'Укажите операторов (внутренние номера) для автообзвона');
    return;
  }
  try {
    await api('/api/autodial/settings/' + regionId, { method: 'PUT', body: JSON.stringify(body) });
    showMsg('autodialMsg', 'ok', 'Сохранено');
    await refreshAutodial();
  } catch (e) { showMsg('autodialMsg', 'err', e.message); }
}

const AUTODIAL_RESULT = { answered: 'дозвонились', talked: 'уже говорили сегодня', no_answer: 'не ответил' };

async function showAutodialQueue() {
  const id = $('autodialQueueRegion').value;
  if (!id) return;
  let data;
  try { data = await api('/api/autodial/queue/' + id); }
  catch (e) { $('autodialQueueWrap').innerHTML = '<p class="msg err">' + esc(e.message) + '</p>'; return; }
  const err = data.error ? ' · <span style="color:var(--danger)">' + esc(data.error) + '</span>' : '';
  const head = `<p class="note">Список из 1С: ${fmtTime(data.fetchedAt)}${err} · клиентов ${data.rows.length}</p>`;
  if (!data.rows.length) { $('autodialQueueWrap').innerHTML = head; return; }
  const rows = data.rows.slice(0, 500).map((r, i) => {
    let status = r.blocked ? '<span class="muted">' + esc(r.blocked) + '</span>' : 'в очереди';
    if (r.lastResult) {
      status += '<br><span class="muted">' + esc(AUTODIAL_RESULT[r.lastResult] || r.lastResult)
        + (r.lastOperator ? ' · ' + esc(r.lastOperator) : '')
        + (r.lastAttemptAt ? ' · ' + fmtTime(r.lastAttemptAt) : '') + '</span>';
    }
    return `<tr>
      <td>${i + 1}</td><td>${esc(r.code)}</td><td>${esc(r.name)}</td>
      <td>${esc(r.phones.join(', ')) || '<span class="muted">—</span>'}</td>
      <td>${esc(r.lastPurchase || '')}</td><td>${Math.round(r.avgAmount).toLocaleString('ru-RU')}</td>
      <td>${r.attempts}</td><td>${status}</td></tr>`;
  }).join('');
  $('autodialQueueWrap').innerHTML = head + `<div class="preview-wrap" style="max-height:520px"><table>
    <thead><tr><th>#</th><th>Код</th><th>Клиент</th><th>Телефоны</th><th>Посл. закупка</th><th>Ср. закупка</th><th>Попыток</th><th>Статус</th></tr></thead>
    <tbody>${rows}</tbody></table></div>`;
}

$('refreshAutodialBtn').onclick = refreshAutodial;
$('autodialQueueBtn').onclick = showAutodialQueue;
$('autodialReloadBtn').onclick = async () => {
  const id = $('autodialQueueRegion').value;
  if (!id) return;
  $('autodialQueueWrap').innerHTML = '<p class="muted">Запрос к 1С…</p>';
  try { await api('/api/autodial/refresh/' + id, { method: 'POST' }); } catch (e) { /* ошибка покажется в таблице */ }
  await showAutodialQueue();
  await refreshAutodial();
};

/* Журнал нажатий Старт/Стоп (autodial_log). */
function fmtDur(sec) {
  if (sec == null) return '';
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  return h ? `${h} ч ${m} мин` : `${m} мин`;
}

async function showAutodialLog() {
  const dateStr = $('autodialLogDate').value;
  // Дата — по Ташкенту (UTC+5).
  const from = dateStr ? Date.parse(dateStr + 'T00:00:00+05:00') : '';
  const ext = $('autodialLogExt').value.trim();
  let data;
  try {
    data = await api('/api/autodial/log?' + (from ? 'from=' + from + '&' : '') + (ext ? 'extension=' + encodeURIComponent(ext) : ''));
  } catch (e) { $('autodialLogWrap').innerHTML = '<p class="msg err">' + esc(e.message) + '</p>'; return; }
  if (!data.rows.length) { $('autodialLogWrap').innerHTML = '<p class="muted">Записей нет.</p>'; return; }
  const rows = data.rows.map((r) => `<tr>
    <td>${fmtTime(r.at)}</td><td><b>${esc(r.extension)}</b></td><td>${esc(r.region || '')}</td>
    <td>${r.action === 'start' ? '<span style="color:var(--accent-d)">Старт</span>' : '<span style="color:var(--danger)">Стоп</span>'}</td>
    <td>${esc(r.reasonLabel || '')}${r.comment ? ' <span class="muted">— ' + esc(r.comment) + '</span>' : ''}</td>
    <td>${r.action === 'stop' ? fmtDur(r.sessionSec) : ''}</td>
    <td>${r.action === 'stop' && r.calls != null ? r.calls + ' / ' + r.answered : ''}</td>
  </tr>`).join('');
  $('autodialLogWrap').innerHTML = `<div class="preview-wrap" style="max-height:420px"><table>
    <thead><tr><th>Время</th><th>Внутр.</th><th>Регион</th><th>Действие</th><th>Причина</th><th>Работал</th><th>Звонков / ответили</th></tr></thead>
    <tbody>${rows}</tbody></table></div>`;
}
(function initAutodialLogDate() {
  const d = new Date(Date.now() + 5 * 3600000);
  $('autodialLogDate').value = d.toISOString().slice(0, 10);
})();
$('autodialLogBtn').onclick = showAutodialLog;
