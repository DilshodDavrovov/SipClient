'use strict';

/**
 * Автообзвон по очереди ("Старт/Стоп" в окне оператора).
 *
 * Включается по региону в админке (вкладка "Автообзвон"): у региона флажок,
 * список операторов (внутренние номера), пауза между звонками, лимит попыток,
 * интервал повтора и условия отбора клиентов для 1С.
 *
 * Список клиентов берётся из 1С: POST <bot_api>/get_autodial_clients
 * {"Region": <oblast_1c региона>, "DaysWithoutPurchase", "MonthsHistory"} —
 * клиенты региона, которые покупали за MonthsHistory месяцев, не покупали
 * DaysWithoutPurchase дней и у которых сегодня нет брони/реализации. Список
 * перечитывается каждые refresh_min минут; клиент, забронированный сегодня,
 * выпадает из него при следующем чтении.
 *
 * Очередь ведёт этот модуль, без участия 1С:
 *   - попытки за день хранятся в SQLite (autodial_attempts), переживают
 *     перезапуск сервера;
 *   - клиент, которому сейчас звонит один оператор, другим не выдаётся;
 *   - сначала клиенты без попыток (в порядке 1С — крупные по средней закупке
 *     выше), затем повторы тех, до кого не дозвонились, не раньше чем через
 *     retry_min минут; каждый повтор — на следующий номер клиента;
 *   - дозвонились (клиент ответил) — клиент закрыт на сегодня; если с ним
 *     сегодня уже поговорил кто-то другой (любой звонок, по истории) — тоже;
 *   - после max_attempts попыток клиент выпадает до завтра.
 *
 * Цикл оператора (tick раз в ~1.5 с, пока нажат "Старт"):
 *   линия занята (любой незавершённый звонок этого внутреннего) -> ждём;
 *   разговор окончен -> ждём, пока оператор выберет итог звонка в карточке
 *   (или нажмёт "Дальше"); затем пауза pause_sec -> следующий клиент.
 * Оператор дважды подряд не снял трубку — режим останавливается. Окно
 * оператора опрашивает GET /api/autodial/state каждые 2 с; если опросов нет
 * больше 60 с (окно закрыто), режим тоже останавливается.
 */

// Дополнения (01.12):
//   - на время "Старт" оператор снимается с входящих: его участие во всех
//     очередях АТС ставится на паузу (AMI QueuePause, Reason "autodial");
//     "Стоп"/автоостановка снимает паузу. После перезапуска сервера паузы с
//     причиной "autodial" без активной сессии снимаются автоматически;
//   - "Стоп" требует причину: Обед, Отдых, Ушел домой, Другое (+ комментарий);
//   - каждое нажатие Старт/Стоп (и автоостановка) пишется в autodial_log,
//     журнал виден в админке.

const { normalizePhone } = require('./db');
const { delatinizeUrl } = require('./contacts-sync-1c');

const TICK_MS = 1500;
const HEARTBEAT_TIMEOUT_MS = 60 * 1000;
const ORIGINATE_LOST_MS = 60 * 1000;
const MAX_OPERATOR_MISSES = 2;

const DEFAULTS = {
  enabled: 0,
  extensions: '',
  pause_sec: 10,
  max_attempts: 4,
  retry_min: 30,
  days_without_purchase: 7,
  months_history: 6,
  refresh_min: 1,
};

// Ташкент (UTC+5, без перехода на летнее время): "сегодня" для попыток.
const TZ_OFFSET_MS = 5 * 60 * 60 * 1000;
function dayKey(ts = Date.now()) {
  return new Date(ts + TZ_OFFSET_MS).toISOString().slice(0, 10);
}
function dayStart(ts = Date.now()) {
  return Date.parse(dayKey(ts) + 'T00:00:00Z') - TZ_OFFSET_MS;
}

// Номера из текстовых полей 1С -> массив 9-значных номеров без повторов.
// Те же правила, что ДобавитьНомера в окне оператора 1С: разделители
// , ; / \ перевод строки; "998XXXXXXXXX" -> последние 9; несколько номеров
// через пробел ("90 123 45 67 91 234 56 78") делятся по 9 цифр.
function splitPhones(values) {
  const out = [];
  for (const raw of values || []) {
    for (const part of String(raw || '').split(/[,;/\\\r\n\t]+/)) {
      const digits = part.replace(/\D/g, '');
      if (digits.length < 9) continue;
      let nums;
      if (digits.length === 12 && digits.startsWith('998')) nums = [digits.slice(-9)];
      else if (digits.length % 9 === 0) nums = digits.match(/.{9}/g);
      else nums = [digits.slice(-9)];
      for (const n of nums) if (!out.includes(n)) out.push(n);
    }
  }
  return out;
}

function expandExtensions(spec) {
  const out = new Set();
  for (const part of String(spec || '').split(/[,\s;]+/).filter(Boolean)) {
    const m = part.match(/^(\d+)-(\d+)$/);
    if (m) {
      const a = Number(m[1]);
      const b = Number(m[2]);
      if (b >= a && b - a <= 500) for (let i = a; i <= b; i++) out.add(String(i));
    } else {
      out.add(part);
    }
  }
  return out;
}

function ensureSchema(sqlite) {
  sqlite.exec(`
    CREATE TABLE IF NOT EXISTS autodial_settings (
      region_id INTEGER PRIMARY KEY,
      enabled INTEGER NOT NULL DEFAULT 0,
      extensions TEXT,
      pause_sec INTEGER,
      max_attempts INTEGER,
      retry_min INTEGER,
      days_without_purchase INTEGER,
      months_history INTEGER,
      refresh_min INTEGER,
      updated_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS autodial_log (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      at INTEGER NOT NULL,
      extension TEXT NOT NULL,
      region_id INTEGER,
      action TEXT NOT NULL,
      reason TEXT,
      comment TEXT,
      auto INTEGER NOT NULL DEFAULT 0,
      calls INTEGER,
      answered INTEGER,
      session_sec INTEGER
    );
    CREATE INDEX IF NOT EXISTS idx_autodial_log_at ON autodial_log(at);
    CREATE TABLE IF NOT EXISTS autodial_attempts (
      day TEXT NOT NULL,
      client_code TEXT NOT NULL,
      region_id INTEGER,
      client_name TEXT,
      attempts INTEGER NOT NULL DEFAULT 0,
      last_attempt_at INTEGER,
      last_phone TEXT,
      last_phone_idx INTEGER,
      last_call_id TEXT,
      last_operator TEXT,
      result TEXT,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (day, client_code)
    );
  `);
}

const STOP_REASONS = { lunch: 'Обед', rest: 'Отдых', home: 'Ушел домой', other: 'Другое' };

function initAutodial({ app, db, requireApiKey, callStore, originate, ami = null, isAmiConnected = () => false, url, login = '', password = '', timeoutMs = 30000, onChange = () => {}, log = console }) {
  const sqlite = db.db;
  ensureSchema(sqlite);
  url = delatinizeUrl(url);
  const basicHeader = login ? 'Basic ' + Buffer.from(`${login}:${password}`).toString('base64') : '';

  const q = {
    regions: sqlite.prepare('SELECT id, name, oblast_1c FROM regions ORDER BY name COLLATE NOCASE'),
    region: sqlite.prepare('SELECT id, name, oblast_1c FROM regions WHERE id = ?'),
    settingsAll: sqlite.prepare('SELECT * FROM autodial_settings'),
    settings: sqlite.prepare('SELECT * FROM autodial_settings WHERE region_id = ?'),
    upsertSettings: sqlite.prepare(`
      INSERT INTO autodial_settings (region_id, enabled, extensions, pause_sec, max_attempts, retry_min,
        days_without_purchase, months_history, refresh_min, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(region_id) DO UPDATE SET enabled = excluded.enabled, extensions = excluded.extensions,
        pause_sec = excluded.pause_sec, max_attempts = excluded.max_attempts, retry_min = excluded.retry_min,
        days_without_purchase = excluded.days_without_purchase, months_history = excluded.months_history,
        refresh_min = excluded.refresh_min, updated_at = excluded.updated_at
    `),
    attemptsForDay: sqlite.prepare('SELECT * FROM autodial_attempts WHERE day = ? AND region_id = ?'),
    attempt: sqlite.prepare('SELECT * FROM autodial_attempts WHERE day = ? AND client_code = ?'),
    upsertAttempt: sqlite.prepare(`
      INSERT INTO autodial_attempts (day, client_code, region_id, client_name, attempts, last_attempt_at,
        last_phone, last_phone_idx, last_call_id, last_operator, result, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(day, client_code) DO UPDATE SET region_id = excluded.region_id, client_name = excluded.client_name,
        attempts = excluded.attempts, last_attempt_at = excluded.last_attempt_at, last_phone = excluded.last_phone,
        last_phone_idx = excluded.last_phone_idx, last_call_id = excluded.last_call_id,
        last_operator = excluded.last_operator, result = excluded.result, updated_at = excluded.updated_at
    `),
    // Был ли сегодня отвеченный звонок на один из номеров (кем угодно, в
    // любую сторону) — тогда клиенту уже позвонили, повторно не беспокоим.
    talkedToday: sqlite.prepare(`
      SELECT id FROM calls
      WHERE counterparty_number_norm = ? AND started_at >= ? AND status = 'completed'
      LIMIT 1
    `),
    pruneOld: sqlite.prepare('DELETE FROM autodial_attempts WHERE day < ?'),
    insertLog: sqlite.prepare(`
      INSERT INTO autodial_log (at, extension, region_id, action, reason, comment, auto, calls, answered, session_sec)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `),
    logRange: sqlite.prepare(`
      SELECT l.*, r.name AS region_name FROM autodial_log l LEFT JOIN regions r ON r.id = l.region_id
      WHERE l.at >= ? AND l.at < ? ORDER BY l.at DESC LIMIT 2000
    `),
    // Последнее действие по каждому номеру — найти "Старт" без "Стоп"
    // (сессии теряются при перезапуске сервера).
    lastActions: sqlite.prepare(`
      SELECT l.* FROM autodial_log l
      JOIN (SELECT extension, MAX(id) AS id FROM autodial_log GROUP BY extension) m ON m.id = l.id
    `),
  };

  function settingsRow(regionId) {
    const row = q.settings.get(regionId) || {};
    const s = { region_id: Number(regionId) };
    for (const k of Object.keys(DEFAULTS)) s[k] = row[k] === undefined || row[k] === null ? DEFAULTS[k] : row[k];
    s.enabled = !!s.enabled;
    return s;
  }

  // region_id -> { clients: [...], fetchedAt, error, loading }
  const lists = new Map();
  // extension -> session
  const sessions = new Map();
  // client_code -> extension (кому сейчас звонят)
  const claims = new Map();

  /* ------------------------------------------------------------ */
  /* Список клиентов из 1С                                         */
  /* ------------------------------------------------------------ */

  // Параллельные запросы того же региона ждут уже идущий.
  const inflight = new Map();
  function fetchClients(regionId) {
    if (inflight.has(regionId)) return inflight.get(regionId);
    const p = fetchClientsNow(regionId).finally(() => inflight.delete(regionId));
    inflight.set(regionId, p);
    return p;
  }

  async function fetchClientsNow(regionId) {
    const region = q.region.get(regionId);
    const s = settingsRow(regionId);
    const entry = lists.get(regionId) || { clients: [], fetchedAt: null, error: null, loading: false };
    lists.set(regionId, entry);
    if (!url) { entry.error = 'не настроен адрес 1С (ONEC_URL / ONEC_AUTODIAL_URL)'; return entry; }
    if (!region || !region.oblast_1c) { entry.error = 'у региона не указана область 1С'; return entry; }
    if (entry.loading) return entry;
    entry.loading = true;
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      const headers = { 'Content-Type': 'application/json; charset=utf-8' };
      if (basicHeader) headers.Authorization = basicHeader;
      const res = await fetch(url, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          Region: region.oblast_1c,
          DaysWithoutPurchase: Number(s.days_without_purchase),
          MonthsHistory: Number(s.months_history),
        }),
        signal: ctrl.signal,
      });
      const text = await res.text();
      if (!res.ok) throw new Error('HTTP ' + res.status + (text ? ' — ' + text.slice(0, 300) : ''));
      let data;
      try { data = JSON.parse(text); } catch (e) { throw new Error('ответ 1С не JSON: ' + text.slice(0, 200)); }
      if (!data || data.success !== true || !Array.isArray(data.clients)) {
        throw new Error((data && data.error) || ('неожиданный ответ 1С: ' + text.slice(0, 200)));
      }
      entry.clients = data.clients
        .map((c) => ({
          code: String(c.code || '').trim(),
          name: String(c.name || '').trim(),
          phones: splitPhones(c.phones),
          lastPurchase: c.lastPurchase || null,
          avgAmount: Number(c.avgAmount) || 0,
          purchases: Number(c.purchases) || 0,
        }))
        .filter((c) => c.code);
      entry.fetchedAt = Date.now();
      entry.error = null;
      log.log(`[autodial] region ${region.name}: ${entry.clients.length} client(s) from 1C`);
    } catch (err) {
      entry.error = err.name === 'AbortError' ? 'таймаут запроса к 1С' : err.message;
      log.warn(`[autodial] region ${region ? region.name : regionId}: 1C fetch failed: ${entry.error}`);
    } finally {
      clearTimeout(t);
      entry.loading = false;
    }
    return entry;
  }

  function refreshDueLists() {
    for (const row of q.settingsAll.all()) {
      if (!row.enabled) continue;
      const s = settingsRow(row.region_id);
      const entry = lists.get(row.region_id);
      const due = !entry || !entry.fetchedAt || Date.now() - entry.fetchedAt > Math.max(1, s.refresh_min) * 60000;
      // После ошибки — повтор не чаще раза в минуту.
      const retryAfterError = entry && entry.error && entry.lastTryAt && Date.now() - entry.lastTryAt < 60000;
      if (due && !(entry && entry.loading) && !retryAfterError) {
        const e = lists.get(row.region_id) || { clients: [], fetchedAt: null, error: null, loading: false };
        e.lastTryAt = Date.now();
        lists.set(row.region_id, e);
        fetchClients(row.region_id);
      }
    }
  }

  /* ------------------------------------------------------------ */
  /* Очередь                                                       */
  /* ------------------------------------------------------------ */

  function regionForExtension(ext) {
    for (const row of q.settingsAll.all()) {
      if (row.enabled && expandExtensions(row.extensions).has(String(ext))) return row.region_id;
    }
    return null;
  }

  function attemptsMap(regionId) {
    const map = new Map();
    for (const a of q.attemptsForDay.all(dayKey(), regionId)) map.set(a.client_code, a);
    return map;
  }

  function saveAttempt(a) {
    q.upsertAttempt.run(a.day, a.client_code, a.region_id, a.client_name || null, a.attempts || 0,
      a.last_attempt_at || null, a.last_phone || null, a.last_phone_idx === undefined ? null : a.last_phone_idx,
      a.last_call_id || null, a.last_operator || null, a.result || null, Date.now());
  }

  function talkedTodayToAny(phones) {
    const since = dayStart();
    return phones.some((p) => q.talkedToday.get(normalizePhone(p), since));
  }

  // Кандидаты в порядке очереди, с причиной, почему клиент сейчас недоступен.
  function queueView(regionId) {
    const s = settingsRow(regionId);
    const entry = lists.get(regionId);
    const clients = (entry && entry.clients) || [];
    const att = attemptsMap(regionId);
    const now = Date.now();
    const rows = clients.map((c, index) => {
      const a = att.get(c.code);
      const attempts = a ? a.attempts : 0;
      let blocked = null;
      if (!c.phones.length) blocked = 'нет телефона';
      else if (a && (a.result === 'answered' || a.result === 'talked')) blocked = 'дозвонились';
      else if (attempts >= s.max_attempts) blocked = 'попытки исчерпаны';
      else if (claims.has(c.code)) blocked = 'звонит ' + claims.get(c.code);
      else if (a && a.last_attempt_at && now - a.last_attempt_at < s.retry_min * 60000) blocked = 'повтор позже';
      return { ...c, index, attempts, blocked, attempt: a || null };
    });
    rows.sort((x, y) => (x.attempts - y.attempts) || (x.index - y.index));
    return rows;
  }

  function pickNext(regionId) {
    for (const row of queueView(regionId)) {
      if (row.blocked) continue;
      if (talkedTodayToAny(row.phones)) {
        // С клиентом сегодня уже говорили (входящий, ручной звонок, другой
        // оператор) — закрываем его на сегодня и берём следующего.
        saveAttempt({
          ...(row.attempt || {}),
          day: dayKey(), client_code: row.code, region_id: regionId, client_name: row.name,
          attempts: row.attempts, result: 'talked',
        });
        continue;
      }
      const prevIdx = row.attempt && row.attempt.last_phone_idx !== null && row.attempt.last_phone_idx !== undefined
        ? row.attempt.last_phone_idx : -1;
      const phoneIdx = row.attempts === 0 ? 0 : (prevIdx + 1) % row.phones.length;
      return { client: row, phone: row.phones[phoneIdx], phoneIdx };
    }
    return null;
  }

  /* ------------------------------------------------------------ */
  /* Сессии операторов                                             */
  /* ------------------------------------------------------------ */

  function setState(sess, state, message = '') {
    if (sess.state !== state || sess.message !== message) {
      sess.state = state;
      sess.message = message;
      onChange(sess.ext);
    }
  }

  function writeLog(sess, action, { reason = null, comment = null, auto = false } = {}) {
    try {
      const isStop = action === 'stop';
      q.insertLog.run(Date.now(), sess.ext, sess.regionId || null, action, reason, comment || null, auto ? 1 : 0,
        isStop ? sess.stats.calls - (sess.statsAtStart ? sess.statsAtStart.calls : 0) : null,
        isStop ? sess.stats.answered - (sess.statsAtStart ? sess.statsAtStart.answered : 0) : null,
        isStop && sess.startedAt ? Math.round((Date.now() - sess.startedAt) / 1000) : null);
    } catch (err) {
      log.error('[autodial] log write failed:', err.message);
    }
  }

  /* ------------------------------------------------------------ */
  /* Входящие: пауза оператора во всех очередях на время "Старт"   */
  /* ------------------------------------------------------------ */

  // Участник очереди этого внутреннего номера: FreePBX держит их как
  // "Local/403@from-queue/n" (StateInterface "hint:403@ext-local"); прямые
  // "PJSIP/403" тоже учитываем.
  function memberMatches(m, ext) {
    const re = new RegExp(`^(Local/${ext}@|[A-Za-z0-9_]+/${ext}$|hint:${ext}@)`);
    return re.test(m.Location || m.Interface || '') || re.test(m.StateInterface || '');
  }

  async function setInboundPaused(ext, paused) {
    if (!ami || !isAmiConnected()) return { ok: false, error: 'нет связи с АТС (AMI)' };
    try {
      const members = (await ami.listQueueMembers()).filter((m) => memberMatches(m, ext));
      const interfaces = [...new Set(members.map((m) => m.Location || m.Interface).filter(Boolean))];
      for (const iface of interfaces) {
        const params = { Interface: iface, Paused: paused ? 'true' : 'false' };
        if (paused) params.Reason = 'autodial';
        const ack = await ami.send('QueuePause', params);
        if (ack.Response !== 'Success') log.warn(`[autodial] QueuePause ${iface} ${paused}: ${ack.Message}`);
      }
      const queues = [...new Set(members.map((m) => m.Queue))];
      log.log(`[autodial] ${ext} ${paused ? 'paused' : 'unpaused'} in queue(s): ${queues.join(', ') || '—'}`);
      return { ok: true, queues };
    } catch (err) {
      log.warn(`[autodial] ${ext} queue pause ${paused} failed: ${err.message}`);
      return { ok: false, error: err.message };
    }
  }

  // После перезапуска сервера / переподключения к АТС: паузы "autodial" у
  // операторов без активной сессии снимаем, у активных — восстанавливаем
  // (FreePBX reload сбрасывает паузы статических участников).
  async function reconcileInboundPauses() {
    if (!ami || !isAmiConnected()) return;
    try {
      const members = await ami.listQueueMembers();
      for (const m of members) {
        const loc = m.Location || m.Interface || '';
        const ext = (loc.match(/^Local\/(\d+)@/) || loc.match(/\/(\d+)$/) || [])[1];
        if (!ext) continue;
        const sess = sessions.get(ext);
        const active = !!(sess && sess.active);
        const pausedByUs = m.Paused === '1' && m.PausedReason === 'autodial';
        if (pausedByUs && !active) {
          await ami.send('QueuePause', { Interface: loc, Paused: 'false' });
          log.log(`[autodial] unpaused leftover ${loc} in ${m.Queue}`);
        } else if (active && m.Paused !== '1') {
          await ami.send('QueuePause', { Interface: loc, Paused: 'true', Reason: 'autodial' });
        }
      }
    } catch (err) {
      log.warn('[autodial] reconcile queue pauses failed:', err.message);
    }
  }

  // Сессии теряются при перезапуске: незакрытые "Старт" закрываем в журнале.
  (function closeDanglingStarts() {
    for (const row of q.lastActions.all()) {
      if (row.action !== 'start') continue;
      q.insertLog.run(Date.now(), row.extension, row.region_id, 'stop', 'server_restart', null, 1, null, null,
        Math.round((Date.now() - row.at) / 1000));
    }
  })();

  function stopSession(sess, reason, { reasonCode = null, comment = null, auto = true } = {}) {
    sess.active = false;
    if (sess.current && !sess.current.callId) {
      // Звонок ещё не начался — освобождаем клиента. Идущий звонок
      // дорабатывается в tick (finishCurrent) и после остановки.
      claims.delete(sess.current.clientCode);
      sess.current = null;
    }
    setState(sess, 'stopped', reason || '');
    log.log(`[autodial] ${sess.ext} stopped${reason ? ': ' + reason : ''}`);
    writeLog(sess, 'stop', { reason: reasonCode || (auto ? 'auto' : null), comment: comment || (auto ? reason : null), auto });
    setInboundPaused(sess.ext, false);
  }

  function findRecord(sess) {
    const cur = sess.current;
    if (!cur) return null;
    if (cur.callId) return callStore.get(cur.callId) || db.getCallRow(cur.callId) || null;
    const rec = callStore.findByActionId(cur.actionId);
    if (rec) cur.callId = rec.id;
    return rec || null;
  }

  function liveCallFor(ext) {
    return callStore.list(300).find((r) => r.operatorExtension === String(ext) && !r.endedAt) || null;
  }

  function finishCurrent(sess, rec) {
    const cur = sess.current;
    sess.current = null;
    claims.delete(cur.clientCode);
    const s = settingsRow(sess.regionId);
    const prev = q.attempt.get(dayKey(), cur.clientCode) || {};
    const base = {
      ...prev,
      day: dayKey(), client_code: cur.clientCode, region_id: sess.regionId, client_name: cur.clientName,
      last_operator: sess.ext, last_call_id: rec ? rec.id : null,
    };
    const state = rec ? rec.state : 'lost';

    if (state === 'operator_no_answer') {
      if (!sess.active) return;
      // Клиенту даже не звонили — попытку не считаем.
      sess.operatorMisses += 1;
      if (sess.operatorMisses >= MAX_OPERATOR_MISSES) {
        stopSession(sess, 'Вы не сняли трубку ' + MAX_OPERATOR_MISSES + ' раза подряд — автообзвон остановлен');
        return;
      }
      sess.pauseUntil = Date.now() + s.pause_sec * 1000;
      setState(sess, 'pause', '');
      return;
    }
    sess.operatorMisses = 0;

    const attempts = (prev.attempts || 0) + 1;
    // Ответ клиента — только по реальному событию: при разрыве без него
    // call-store ставит answeredAt = endedAt "на глаз" (см. _onHangup), такой
    // звонок считаем недозвоном, чтобы не закрыть клиента на день по ошибке.
    const answered = !!(rec && rec.answeredAt && rec.endedAt && state === 'ended' && rec.endedAt - rec.answeredAt >= 1000);
    saveAttempt({
      ...base,
      attempts,
      last_attempt_at: cur.placedAt,
      last_phone: cur.phone,
      last_phone_idx: cur.phoneIdx,
      result: answered ? 'answered' : 'no_answer',
    });
    sess.stats.calls += 1;
    if (!sess.active) {
      if (answered) sess.stats.answered += 1;
      return;
    }
    if (answered) {
      sess.stats.answered += 1;
      sess.awaitingOutcome = rec.id;
      setState(sess, 'wrapup', 'Выберите итог звонка (или нажмите «Дальше»)');
    } else {
      sess.pauseUntil = Date.now() + s.pause_sec * 1000;
      setState(sess, 'pause', '');
    }
  }

  function outcomeOf(callId) {
    const rec = callStore.get(callId);
    if (rec && rec.outcome) return rec.outcome;
    const row = db.getCallRow(callId);
    return (row && row.outcome) || null;
  }

  async function placeNext(sess) {
    const pick = pickNext(sess.regionId);
    if (!pick) {
      const entry = lists.get(sess.regionId);
      if (entry && entry.error && !entry.clients.length) setState(sess, 'error', 'Нет списка из 1С: ' + entry.error);
      else if (!entry || !entry.fetchedAt) setState(sess, 'loading', 'Загружаем список клиентов из 1С...');
      else setState(sess, 'empty', 'Сейчас звонить некому — ждём повторов или обновления списка');
      return;
    }
    const { client, phone, phoneIdx } = pick;
    claims.set(client.code, sess.ext);
    sess.current = {
      clientCode: client.code, clientName: client.name, phone, phoneIdx,
      attemptNo: client.attempts + 1, placedAt: Date.now(), actionId: null, callId: null,
    };
    setState(sess, 'dialing', '');
    sess.busy = true;
    try {
      const r = await originate(sess.ext, phone);
      if (!r.ok) throw new Error(r.error || 'вызов не принят АТС');
      if (sess.current) sess.current.actionId = r.actionId;
      log.log(`[autodial] ${sess.ext} -> ${client.code} ${client.name} (${phone}), attempt ${client.attempts + 1}`);
    } catch (err) {
      claims.delete(client.code);
      sess.current = null;
      sess.pauseUntil = Date.now() + 15000;
      setState(sess, 'error', 'Не удалось начать вызов: ' + err.message);
    } finally {
      sess.busy = false;
    }
  }

  function tickSession(sess) {
    if (!sess.active && sess.current && !sess.busy) {
      // Остановлен во время разговора: дописать попытку, когда звонок кончится.
      const rec = findRecord(sess);
      if (rec && rec.endedAt) finishCurrent(sess, rec);
      else if (!rec && Date.now() - sess.current.placedAt > ORIGINATE_LOST_MS) { claims.delete(sess.current.clientCode); sess.current = null; }
      return;
    }
    if (!sess.active || sess.busy) return;
    const now = Date.now();
    if (now - sess.lastSeen > HEARTBEAT_TIMEOUT_MS) {
      stopSession(sess, 'Окно оператора закрыто');
      return;
    }
    if (!sess.regionId || regionForExtension(sess.ext) !== sess.regionId) {
      stopSession(sess, 'Автообзвон для этого номера выключен в админке');
      return;
    }

    if (sess.current) {
      const rec = findRecord(sess);
      if (rec && !rec.endedAt) {
        const st = rec.state === 'answered' ? 'in_call' : rec.state === 'ringing_destination' ? 'ringing' : 'dialing';
        setState(sess, st, '');
        return;
      }
      if (rec && rec.endedAt) { finishCurrent(sess, rec); return; }
      if (sess.current.actionId && now - sess.current.placedAt > ORIGINATE_LOST_MS) { finishCurrent(sess, null); return; }
      setState(sess, 'dialing', '');
      return;
    }

    // Любой другой звонок оператора (входящий, ручной) — ждём его окончания.
    if (liveCallFor(sess.ext)) { setState(sess, 'busy', 'Идёт другой звонок — продолжим после него'); return; }

    if (sess.awaitingOutcome) {
      if (outcomeOf(sess.awaitingOutcome)) {
        sess.awaitingOutcome = null;
        sess.pauseUntil = now + settingsRow(sess.regionId).pause_sec * 1000;
      } else {
        setState(sess, 'wrapup', 'Выберите итог звонка (или нажмите «Дальше»)');
        return;
      }
    }

    if (sess.pauseUntil > now) { setState(sess, 'pause', ''); return; }
    placeNext(sess);
  }

  let lastPruneDay = null;
  let lastReconcileAt = 0;
  function tick() {
    try {
      refreshDueLists();
      if (Date.now() - lastReconcileAt > 60000) {
        lastReconcileAt = Date.now();
        reconcileInboundPauses();
      }
      for (const sess of sessions.values()) tickSession(sess);
      const today = dayKey();
      if (lastPruneDay !== today) {
        lastPruneDay = today;
        q.pruneOld.run(dayKey(Date.now() - 14 * 86400000));
      }
    } catch (err) {
      log.error('[autodial] tick failed:', err);
    }
  }
  setInterval(tick, TICK_MS);

  function sessionJson(ext) {
    const regionId = regionForExtension(ext);
    const sess = sessions.get(String(ext));
    const region = regionId ? q.region.get(regionId) : null;
    const out = {
      available: !!regionId,
      manualCallsBlocked: !!regionId,
      region: region ? region.name : null,
      active: !!(sess && sess.active),
      state: sess ? sess.state : 'stopped',
      message: sess ? sess.message : '',
      current: null,
      pauseLeftSec: 0,
      stats: sess ? sess.stats : { calls: 0, answered: 0 },
      inboundPaused: !!(sess && sess.active && sess.inboundPaused),
      inboundError: sess && sess.active ? sess.inboundError || null : null,
      stopReasons: STOP_REASONS,
      queue: null,
    };
    if (sess && sess.current) {
      out.current = {
        clientCode: sess.current.clientCode, clientName: sess.current.clientName,
        phone: sess.current.phone, attemptNo: sess.current.attemptNo, callId: sess.current.callId,
      };
    }
    if (sess && sess.awaitingOutcome) out.awaitingCallId = sess.awaitingOutcome;
    if (sess && sess.pauseUntil > Date.now()) out.pauseLeftSec = Math.ceil((sess.pauseUntil - Date.now()) / 1000);
    if (regionId) {
      const view = queueView(regionId);
      const entry = lists.get(regionId);
      out.queue = {
        total: view.length,
        ready: view.filter((r) => !r.blocked).length,
        done: view.filter((r) => r.blocked === 'дозвонились').length,
        exhausted: view.filter((r) => r.blocked === 'попытки исчерпаны').length,
        fetchedAt: entry ? entry.fetchedAt : null,
        error: entry ? entry.error : null,
      };
    }
    return out;
  }

  /* ------------------------------------------------------------ */
  /* HTTP API                                                      */
  /* ------------------------------------------------------------ */

  function extParam(req) {
    return String(req.query.extension || (req.body && req.body.extension) || '').trim();
  }

  // Опрос окна оператора: состояние + heartbeat (пока окно открыто).
  app.get('/api/autodial/state', requireApiKey, (req, res) => {
    const ext = extParam(req);
    if (!ext) return res.status(400).json({ error: '"extension" is required' });
    const sess = sessions.get(ext);
    if (sess) sess.lastSeen = Date.now();
    res.json(sessionJson(ext));
  });

  app.post('/api/autodial/start', requireApiKey, (req, res) => {
    const ext = extParam(req);
    if (!ext) return res.status(400).json({ error: '"extension" is required' });
    const regionId = regionForExtension(ext);
    if (!regionId) return res.status(403).json({ error: 'для этого внутреннего номера автообзвон не включён' });
    let sess = sessions.get(ext);
    if (!sess) {
      sess = { ext, stats: { calls: 0, answered: 0 }, state: 'stopped', message: '' };
      sessions.set(ext, sess);
    }
    if (!sess.active) {
      Object.assign(sess, {
        active: true, regionId, lastSeen: Date.now(), startedAt: Date.now(), operatorMisses: 0,
        pauseUntil: 0, awaitingOutcome: null, busy: false, inboundPaused: false, inboundError: null,
        statsAtStart: { ...sess.stats },
      });
      if (!sess.current) sess.current = null;
      setState(sess, 'pause', '');
      log.log(`[autodial] ${ext} started (region ${regionId})`);
      writeLog(sess, 'start');
      // Свежий список из 1С при каждом "Старт" (новые телефоны, брони).
      fetchClients(regionId);
      setInboundPaused(ext, true).then((r) => {
        if (!sess.active) return;
        sess.inboundPaused = r.ok;
        sess.inboundError = r.ok ? null : 'Входящие не отключены: ' + r.error;
        onChange(ext);
      });
    }
    res.json(sessionJson(ext));
  });

  app.post('/api/autodial/stop', requireApiKey, (req, res) => {
    const ext = extParam(req);
    const reason = String((req.body && req.body.reason) || '');
    const comment = String((req.body && req.body.comment) || '').trim().slice(0, 300);
    if (!STOP_REASONS[reason]) return res.status(400).json({ error: 'укажите причину остановки' });
    if (reason === 'other' && !comment) return res.status(400).json({ error: 'для «Другое» напишите причину' });
    const sess = sessions.get(ext);
    if (sess && sess.active) {
      stopSession(sess, STOP_REASONS[reason] + (comment ? ': ' + comment : ''), { reasonCode: reason, comment, auto: false });
    }
    res.json(sessionJson(ext));
  });

  // Админка: журнал нажатий Старт/Стоп за период (по умолчанию — сегодня).
  app.get('/api/autodial/log', requireApiKey, (req, res) => {
    const from = Number(req.query.from) || dayStart();
    const to = Number(req.query.to) || (from + 86400000);
    const rows = q.logRange.all(from, to).map((r) => ({
      at: r.at, extension: r.extension, region: r.region_name || null, action: r.action,
      reason: r.reason, reasonLabel: STOP_REASONS[r.reason] || (r.reason === 'server_restart' ? 'перезапуск сервера' : r.reason === 'auto' ? 'автоматически' : null),
      comment: r.comment, auto: !!r.auto, calls: r.calls, answered: r.answered, sessionSec: r.session_sec,
    }));
    if (req.query.extension) {
      const ext = String(req.query.extension);
      return res.json({ from, to, rows: rows.filter((r) => r.extension === ext) });
    }
    res.json({ from, to, rows });
  });

  // "Дальше": не ждать выбора итога звонка / пропустить паузу.
  app.post('/api/autodial/next', requireApiKey, (req, res) => {
    const ext = extParam(req);
    const sess = sessions.get(ext);
    if (sess && sess.active) {
      sess.awaitingOutcome = null;
      sess.pauseUntil = 0;
    }
    res.json(sessionJson(ext));
  });

  // Админка: настройки по регионам + состояние списков и операторов.
  app.get('/api/autodial/settings', requireApiKey, (req, res) => {
    const regions = q.regions.all().map((r) => {
      const s = settingsRow(r.id);
      const entry = lists.get(r.id);
      return {
        regionId: r.id, regionName: r.name, oblast1c: r.oblast_1c || '',
        ...s,
        list: entry ? { count: entry.clients.length, fetchedAt: entry.fetchedAt, error: entry.error, loading: entry.loading } : null,
      };
    });
    const operators = [...sessions.values()].map((sess) => ({
      extension: sess.ext, regionId: sess.regionId, active: sess.active, state: sess.state, message: sess.message,
      stats: sess.stats, current: sess.current ? { clientName: sess.current.clientName, phone: sess.current.phone } : null,
    }));
    res.json({ regions, operators, defaults: DEFAULTS });
  });

  app.put('/api/autodial/settings/:regionId', requireApiKey, (req, res) => {
    const regionId = Number(req.params.regionId);
    if (!q.region.get(regionId)) return res.status(404).json({ error: 'region not found' });
    const b = req.body || {};
    const num = (v, def, min, max) => {
      const n = Math.round(Number(v));
      return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : def;
    };
    const cur = settingsRow(regionId);
    const s = {
      enabled: b.enabled === undefined ? cur.enabled : !!b.enabled,
      extensions: b.extensions === undefined ? cur.extensions : String(b.extensions || '').trim(),
      pause_sec: num(b.pause_sec, cur.pause_sec, 0, 600),
      max_attempts: num(b.max_attempts, cur.max_attempts, 1, 20),
      retry_min: num(b.retry_min, cur.retry_min, 0, 600),
      days_without_purchase: num(b.days_without_purchase, cur.days_without_purchase, 0, 365),
      months_history: num(b.months_history, cur.months_history, 1, 36),
      refresh_min: num(b.refresh_min, cur.refresh_min, 1, 120),
    };
    // Один внутренний номер — только в одном регионе с автообзвоном.
    if (s.enabled) {
      const mine = expandExtensions(s.extensions);
      for (const row of q.settingsAll.all()) {
        if (row.region_id === regionId || !row.enabled) continue;
        const clash = [...expandExtensions(row.extensions)].filter((e) => mine.has(e));
        if (clash.length) {
          const other = q.region.get(row.region_id);
          return res.status(409).json({ error: `номер(а) ${clash.slice(0, 5).join(', ')} уже в автообзвоне региона ${other ? other.name : row.region_id}` });
        }
      }
    }
    const filterChanged = s.days_without_purchase !== cur.days_without_purchase || s.months_history !== cur.months_history;
    q.upsertSettings.run(regionId, s.enabled ? 1 : 0, s.extensions, s.pause_sec, s.max_attempts, s.retry_min,
      s.days_without_purchase, s.months_history, s.refresh_min, Date.now());
    if (s.enabled && (filterChanged || !lists.get(regionId))) fetchClients(regionId);
    res.json(settingsRow(regionId));
  });

  // Админка: очередь региона (порядок, попытки, кто заблокирован и почему).
  app.get('/api/autodial/queue/:regionId', requireApiKey, (req, res) => {
    const regionId = Number(req.params.regionId);
    const entry = lists.get(regionId);
    res.json({
      fetchedAt: entry ? entry.fetchedAt : null,
      error: entry ? entry.error : null,
      rows: queueView(regionId).map((r) => ({
        code: r.code, name: r.name, phones: r.phones, lastPurchase: r.lastPurchase, avgAmount: r.avgAmount,
        attempts: r.attempts, blocked: r.blocked,
        lastResult: r.attempt ? r.attempt.result : null,
        lastAttemptAt: r.attempt ? r.attempt.last_attempt_at : null,
        lastOperator: r.attempt ? r.attempt.last_operator : null,
      })),
    });
  });

  // Окно оператора: очередь его региона по порядку (вкладка «Очередь»
  // вместо журнала звонков у операторов автообзвона).
  app.get('/api/autodial/myqueue', requireApiKey, (req, res) => {
    const ext = extParam(req);
    const regionId = regionForExtension(ext);
    if (!regionId) return res.json({ available: false, rows: [] });
    const sess = sessions.get(ext);
    const currentCode = sess && sess.current ? sess.current.clientCode : null;
    const entry = lists.get(regionId);
    const limit = Math.min(Number(req.query.limit) || 300, 1000);
    const view = queueView(regionId);
    res.json({
      available: true,
      fetchedAt: entry ? entry.fetchedAt : null,
      error: entry ? entry.error : null,
      total: view.length,
      rows: view.slice(0, limit).map((r) => ({
        code: r.code, name: r.name, phones: r.phones, lastPurchase: r.lastPurchase, avgAmount: r.avgAmount,
        attempts: r.attempts, blocked: r.blocked, mine: r.code === currentCode,
        lastResult: r.attempt ? r.attempt.result : null,
        lastAttemptAt: r.attempt ? r.attempt.last_attempt_at : null,
      })),
    });
  });

  // Окно оператора: «Обновить список» — перечитать клиентов региона из 1С
  // сейчас (новые телефоны, брони). Не чаще раза в 10 с на регион.
  app.post('/api/autodial/myqueue/refresh', requireApiKey, async (req, res) => {
    const ext = extParam(req);
    const regionId = regionForExtension(ext);
    if (!regionId) return res.status(403).json({ error: 'для этого внутреннего номера автообзвон не включён' });
    const entry = lists.get(regionId);
    if (!(entry && entry.fetchedAt && Date.now() - entry.fetchedAt < 10000)) await fetchClients(regionId);
    const e = lists.get(regionId);
    if (e && e.error) return res.status(502).json({ error: e.error });
    res.json({ count: e ? e.clients.length : 0, fetchedAt: e ? e.fetchedAt : null });
  });

  app.post('/api/autodial/refresh/:regionId', requireApiKey, async (req, res) => {
    const entry = await fetchClients(Number(req.params.regionId));
    res.json({ count: entry.clients.length, fetchedAt: entry.fetchedAt, error: entry.error });
  });

  // Оператор закреплён за автообзвоном (регион включён в админке) —
  // ручные звонки ему запрещены (см. POST /api/call в index.js).
  function isAutodialExtension(ext) {
    return !!regionForExtension(ext);
  }

  return { sessionJson, fetchClients, isAutodialExtension, reconcileInboundPauses };
}

// Адрес метода: ONEC_AUTODIAL_URL, иначе рядом с методом синхронизации
// контактов: ".../hs/bot_api/get_counterparties" -> ".../get_autodial_clients".
function resolveAutodialUrl(explicitUrl, contactsUrl) {
  if (explicitUrl) return explicitUrl;
  if (!contactsUrl) return '';
  return String(contactsUrl).replace(/\/[^/]*$/, '/get_autodial_clients');
}

module.exports = { initAutodial, resolveAutodialUrl, splitPhones, expandExtensions, dayKey };
