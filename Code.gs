/**
 * BL9D 💬 — бэкенд для Google Apps Script.
 * Фронтенд (index.html) лежит на GitHub Pages и вызывает этот скрипт.
 *
 * НАСТРОЙКА (редактор Apps Script → «Параметры проекта» → Script Properties):
 *   WEBHOOK_1      — URL Discord-вебхука канала 1 (объявления)
 *   WEBHOOK_2      — URL Discord-вебхука канала 2 (события)
 *   PAGE_PASSWORD  — пароль входа (если пусто — вход не требуется, все авторизованы)
 *   BOT_NAME       — имя бота в Discord (необязательно, по умолчанию BL9D BOT)
 *
 * После настройки один раз запустите функцию setup() из редактора —
 * она создаст поминутный триггер планировщика.
 */

var COOLDOWN = 15; // секунд паузы между отправками одного и того же
var SESSION_TTL = 365 * 24 * 3600 * 1000; // год

// Тексты кнопок живут здесь — менять их нужно только тут
var BUTTON_TEXTS = {
  excavations: '@everyone ⛏️ Раскопки',
  ambush:      '@everyone 🏹 Засада',
  siege:       '@everyone 🏰 Осада',
  pandora_a:   '@everyone 📦 Пандора А',
  pandora_b:   '@everyone 📦 Пандора Б'
};

// Какой вебхук использует каждая кнопка: 1 или 2
var BUTTON_WEBHOOKS = {
  excavations: 1,
  ambush: 2,
  siege: 2,
  pandora_a: 2,
  pandora_b: 2
};

/* ══════════════════ данные ══════════════════ */

var STATE_KEY = 'BL9D_DATA';

function getStore() {
  var raw = PropertiesService.getScriptProperties().getProperty(STATE_KEY);
  var store;
  try { store = raw ? JSON.parse(raw) : null; } catch (err) { store = null; }
  if (!store || typeof store !== 'object') store = {};
  if (!store.pending || typeof store.pending !== 'object') store.pending = {};
  if (!store.last_sent || typeof store.last_sent !== 'object') store.last_sent = {};
  if (!store.tokens || typeof store.tokens !== 'object') store.tokens = {};
  if (!store.fails || typeof store.fails !== 'object') store.fails = { count: 0, until: 0 };
  return store;
}

function saveStore(store) {
  PropertiesService.getScriptProperties().setProperty(STATE_KEY, JSON.stringify(store));
}

function getCfg() {
  var p = PropertiesService.getScriptProperties();
  return {
    WEBHOOK_1: p.getProperty('WEBHOOK_1') || '',
    WEBHOOK_2: p.getProperty('WEBHOOK_2') || '',
    PAGE_PASSWORD: p.getProperty('PAGE_PASSWORD') || '',
    BOT_NAME: p.getProperty('BOT_NAME') || 'BL9D BOT'
  };
}

function webhookUrl(num) {
  var cfg = getCfg();
  return num === 1 ? cfg.WEBHOOK_1 : cfg.WEBHOOK_2;
}

/* ══════════════════ авторизация ══════════════════ */

function isAuthorized(token, store, cfg) {
  if (!cfg.PAGE_PASSWORD) return true;
  if (!token || !store.tokens[token]) return false;
  return store.tokens[token] > Date.now();
}

function makeToken() {
  return Utilities.getUuid().replace(/-/g, '') + Utilities.getUuid().replace(/-/g, '');
}

function login_(password) {
  var cfg = getCfg();
  if (!cfg.PAGE_PASSWORD) return { status: 200, ok: true };
  var store = getStore();
  var now = Date.now();
  // примитивная защита от перебора: 10 неверных попыток за 10 минут — пауза 2 минуты
  if (store.fails.until > now) {
    return { status: 429, error: 'Слишком много попыток — подождите немного' };
  }
  if (password === cfg.PAGE_PASSWORD) {
    var token = makeToken();
    store.tokens[token] = now + SESSION_TTL;
    store.fails = { count: 0, until: 0 };
    saveStore(store);
    return { status: 200, ok: true, token: token };
  }
  store.fails.count++;
  if (store.fails.count >= 10) store.fails.until = now + 120 * 1000;
  saveStore(store);
  return { status: 401, error: 'неверный пароль' };
}

function logout_(token) {
  var store = getStore();
  if (token && store.tokens[token]) {
    delete store.tokens[token];
    saveStore(store);
  }
  return { status: 200, ok: true };
}

/* ══════════════════ отправка в Discord (с повторами) ══════════════════ */

function sendToDiscord(text, num) {
  var url = webhookUrl(num);
  if (!url) throw new Error('вебхук ' + num + ' не настроен на сервере');
  var payload = JSON.stringify({ content: text, username: getCfg().BOT_NAME });
  var lastErr = '';
  for (var attempt = 0; attempt < 3; attempt++) {
    if (attempt > 0) Utilities.sleep(1200 * attempt);
    try {
      var resp = UrlFetchApp.fetch(url, {
        method: 'post',
        contentType: 'application/json',
        payload: payload,
        muteHttpExceptions: true
      });
      var code = resp.getResponseCode();
      if (code === 204 || code === 200) return; // успех
      if (code === 429) {
        var info = {};
        try { info = JSON.parse(resp.getContentText()); } catch (e) {}
        Utilities.sleep(Math.min((info.retry_after || 1) * 1000, 5000));
        lastErr = 'лимит Discord';
        continue;
      }
      if (code >= 500) { lastErr = 'ошибка сервера Discord ' + code; continue; }
      throw new Error('Discord ответил ' + code);
    } catch (err) {
      lastErr = String(err && err.message ? err.message : err);
      if (lastErr.indexOf('Discord ответил') !== -1) throw err;
    }
  }
  throw new Error(lastErr || 'не удалось отправить');
}

/* ══════════════════ отправка / расписание ══════════════════ */

function send_(body) {
  var cfg = getCfg();
  var store = getStore();
  var lock = LockService.getScriptLock();
  lock.waitLock(10000);
  try {
    var authed = isAuthorized(body.token, store, cfg);
    var button = body.button || '';
    var text = '';
    var webhookNum = null;
    var key = null;

    if (button === 'custom') {
      if (!authed) return { status: 401, error: 'нужен вход' };
      text = String(body.text || '').trim();
      if (!text) return { status: 400, error: 'пустое сообщение' };
      if (text.length > 1800) return { status: 400, error: 'слишком длинное сообщение' };
      webhookNum = body.channel === 1 ? 1 : 2;
      key = 'custom:' + text;
    } else if (BUTTON_TEXTS[button]) {
      // Гостям доступна только «Раскопки»
      if (!authed && button !== 'excavations') return { status: 401, error: 'нужен вход' };
      text = BUTTON_TEXTS[button];
      webhookNum = BUTTON_WEBHOOKS[button];
      key = button;
    } else {
      return { status: 400, error: 'неизвестная кнопка' };
    }

    var now = Date.now();

    // Отложенная отправка — доступна для любой кнопки.
    // Время приходит с местным смещением фронта, например 2026-12-24T15:00:00+03:00
    var schedRaw = String(body.scheduled || '').trim();
    var sendAt = null;
    var whenStr = '';
    if (schedRaw) {
      var dt = new Date(schedRaw);
      if (isNaN(dt.getTime())) return { status: 400, error: 'неправильная дата' };
      // чистим ISO до вида YYYY-MM-DDTHH:MM:SS±HH:MM — чтобы взять время как его выбрал пользователь
      var m = schedRaw.match(/^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})/);
      if (!m) return { status: 400, error: 'неправильная дата' };
      whenStr = m[3] + '.' + m[2] + ' ' + m[4] + ':' + m[5];
      sendAt = dt.getTime();
      if (sendAt <= now + 5000) return { status: 400, error: 'время уже прошло' };
    }

    if (sendAt !== null) {
      if (store.pending[key]) {
        return { status: 409, error: 'такое сообщение уже запланировано на ' + store.pending[key].when_str };
      }
      if (!webhookUrl(webhookNum)) return { status: 500, error: 'вебхук не настроен на сервере' };
      store.pending[key] = { text: text, webhook: webhookNum, send_at: sendAt, when_str: whenStr, button: button };
      saveStore(store);
      return { status: 200, ok: true, scheduled: whenStr };
    }

    // Антиспам (гонка исключена: всё внутри блокировки)
    var last = store.last_sent[key] || 0;
    var waitMs = COOLDOWN * 1000 - (now - last);
    if (waitMs > 0) {
      return { status: 429, error: 'слишком часто', wait: Math.ceil(waitMs / 1000) + 1 };
    }
    try {
      sendToDiscord(text, webhookNum);
    } catch (err) {
      return { status: 502, error: 'не удалось отправить: ' + (err && err.message ? err.message : err) };
    }
    store.last_sent[key] = now;
    saveStore(store);
    return { status: 200, ok: true, wait: COOLDOWN };
  } finally {
    lock.releaseLock();
  }
}

function cancel_(body) {
  var cfg = getCfg();
  var store = getStore();
  var lock = LockService.getScriptLock();
  lock.waitLock(10000);
  try {
    if (!isAuthorized(body.token, store, cfg)) return { status: 401, error: 'нужен вход' };
    var key = body.key || '';
    if (store.pending[key]) {
      delete store.pending[key];
      saveStore(store);
      return { status: 200, ok: true };
    }
    return { status: 404, error: 'такой отправки уже нет' };
  } finally {
    lock.releaseLock();
  }
}

/* ══════════════════ состояние для фронта ══════════════════ */

function state_(token) {
  var cfg = getCfg();
  var store = getStore();
  var now = Date.now();
  var plist = [];
  var keys = Object.keys(store.pending);
  keys.sort(function(a, b) { return store.pending[a].send_at - store.pending[b].send_at; });
  keys.forEach(function(key) {
    var item = store.pending[key];
    plist.push({
      key: key,
      text: item.text,
      when_str: item.when_str,
      send_at: Math.round(item.send_at / 1000),
      channel: item.webhook
    });
  });
  var cooldowns = {};
  Object.keys(store.last_sent).forEach(function(key) {
    var waitMs = COOLDOWN * 1000 - (now - store.last_sent[key]);
    if (waitMs > 0) cooldowns[key] = Math.ceil(waitMs / 1000);
  });
  return {
    status: 200,
    authed: isAuthorized(token, store, cfg),
    guest_mode: !!cfg.PAGE_PASSWORD,
    pending: plist,
    cooldowns: cooldowns
  };
}

/* ══════════════════ планировщик ══════════════════ */

function checkPending() {
  var lock = LockService.getScriptLock();
  lock.waitLock(30000);
  var due = [];
  try {
    var store = getStore();
    var now = Date.now();
    var pruned = false;
    // чистим старые записи антиспама (старше суток)
    Object.keys(store.last_sent).forEach(function(key) {
      if (now - store.last_sent[key] > 24 * 3600 * 1000) {
        delete store.last_sent[key];
        pruned = true;
      }
    });
    // чистим просроченные токены
    Object.keys(store.tokens).forEach(function(tok) {
      if (store.tokens[tok] < now) { delete store.tokens[tok]; pruned = true; }
    });
    Object.keys(store.pending).forEach(function(key) {
      if (store.pending[key].send_at <= now) {
        due.push({ key: key, item: store.pending[key] });
        delete store.pending[key];
        pruned = true;
      }
    });
    if (pruned) saveStore(store);
  } finally {
    lock.releaseLock();
  }
  due.forEach(function(entry) {
    try {
      sendToDiscord(entry.item.text, entry.item.webhook);
    } catch (err) {
      console.error('scheduled send failed:', entry.key, err);
    }
    var lock2 = LockService.getScriptLock();
    lock2.waitLock(10000);
    try {
      var store = getStore();
      store.last_sent[entry.key] = Date.now(); // антиспам действует и после таймера
      saveStore(store);
    } finally {
      lock2.releaseLock();
    }
  });
}

/* ══════════════════ точка входа ══════════════════ */

function json(obj) {
  return ContentService
    .createTextOutput(JSON.stringify(obj))
    .setMimeType(ContentService.MimeType.JSON);
}

function doGet(e) {
  try {
    var action = e && e.parameter && e.parameter.action ? e.parameter.action : '';
    if (action === 'state') return json(state_(e.parameter.token || ''));
    return json({ status: 404, error: 'не найдено' });
  } catch (err) {
    return json({ status: 500, error: String(err && err.message ? err.message : err) });
  }
}

function doPost(e) {
  var body = {};
  try { body = JSON.parse(e.postData.contents); } catch (err) { body = {}; }
  try {
    if (body.action === 'login') return json(login_(String(body.password || '')));
    if (body.action === 'logout') return json(logout_(String(body.token || '')));
    if (body.action === 'send') return json(send_(body));
    if (body.action === 'cancel') return json(cancel_(body));
    return json({ status: 404, error: 'не найдено' });
  } catch (err) {
    return json({ status: 500, error: String(err && err.message ? err.message : err) });
  }
}

/* ══════════════════ установка (запустить один раз из редактора) ══════════════════ */

function setup() {
  var trig = ScriptApp.getProjectTriggers();
  for (var i = 0; i < trig.length; i++) {
    if (trig[i].getHandlerFunction() === 'checkPending') {
      ScriptApp.deleteTrigger(trig[i]);
    }
  }
  ScriptApp.newTrigger('checkPending').timeBased().everyMinutes(1).create();
  Logger.log('Триггер планировщика создан: checkPending каждую минуту');
}
