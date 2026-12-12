'use strict';

/**
 * HardeningTelegramT5Engine.test.js — Telegram gateway contract, batch T5 (local part)
 *
 * The REAL booking engine (Router, BookingService, SlotRepository, SlotSelection,
 * CalendarRepository, ConversationRepository, StateMachine, Validators ...) is
 * driven end to end through BOTH channels, over an in-memory Sheets/Calendar:
 *
 *   WhatsApp  : doPost(parser stub) -> claim -> Router -> MessagingPolicyService
 *   Telegram  : doPost(?channel=telegram) -> TelegramWebhook -> identity -> Router
 *               -> MessagingPolicyService -> Worker (contract double)
 *
 *   P — parity: the same human script yields the same engine transcript and the
 *       same Sheets/Calendar state on both channels ("no second booking logic").
 *   C — competition: two patients, one slot; expiry; late confirmation.
 *   D — duplicates: re-delivery and repeated presses never double-book.
 *   X — cross-channel: one phone, one conversation, two channels.
 *   F — failures: Worker, Calendar, Sheets; parity and safety under the same faults.
 *   V — privacy: one chat can never act on another phone's booking.
 *
 * Out of scope here by design (still needs a real staging run, see T5 runbook):
 * Apps Script concurrency under real parallel executions, real Telegram delivery.
 */

const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.resolve(__dirname, '..');

const GATEWAY_SECRET = 'tg-gateway-secret';
const OUTBOUND_SECRET = 'hub-send-secret';
const WORKER_URL = 'https://telegram-worker.example/hub_send';
const BOT_ID = '8962342427';
const CLINIC = 'clinic1';
const START_ISO = '2026-09-05T10:00:00.000Z';
const START_MS = Date.parse(START_ISO);

const CHAT_1 = '1222367779';
const CHAT_2 = '1222367780';
const PHONE_1 = '9647857209784';
const PHONE_2 = '9647001111112';
const NAME_1 = 'حازم حزام محزم';
const NAME_2 = 'علي حسن حسين';

function hmacHex(data, key) {
  return crypto.createHmac('sha256', key).update(data, 'utf8').digest('hex');
}

function formatInTimeZone(date, timeZone, fmt) {
  const instant = new Date(date.getTime());
  const parts = function(opts, locale) {
    return new Intl.DateTimeFormat(locale, Object.assign({ timeZone: timeZone }, opts)).formatToParts(instant)
      .reduce(function(acc, p) { acc[p.type] = p.value; return acc; }, {});
  };
  if (fmt === 'HH:mm') {
    const p = parts({ hour12: false, hour: '2-digit', minute: '2-digit' }, 'en-GB');
    return p.hour + ':' + p.minute;
  }
  if (fmt === 'yyyy-MM-dd') {
    const p = parts({ year: 'numeric', month: '2-digit', day: '2-digit' }, 'en-CA');
    return p.year + '-' + p.month + '-' + p.day;
  }
  return instant.toISOString();
}

// ═══════════════════════════════════════════════════════════════
// Hub / Worker outbound transport contract double
// ═══════════════════════════════════════════════════════════════

function createWorker(env) {
  const worker = { mode: 'ok', sent: [], calls: [], owned: [CHAT_1, CHAT_2] };
  function resp(status, text) {
    return { getResponseCode: function() { return status; }, getContentText: function() { return text; } };
  }
  function markupOk(m) {
    if (m === undefined || m === null) return true;
    const allowed = ['inline_keyboard', 'keyboard', 'remove_keyboard', 'resize_keyboard', 'one_time_keyboard'];
    if (Object.keys(m).some(function(k) { return allowed.indexOf(k) === -1; })) return false;
    for (const row of (m.inline_keyboard || [])) for (const b of row) {
      const cd = String(b.callback_data || '');
      if (cd.indexOf('/hz ') !== 0 || cd.length > 64 || b.url) return false;
    }
    for (const row of (m.keyboard || [])) for (const b of row) {
      if (typeof b.text !== 'string' || (b.request_contact !== undefined && b.request_contact !== true)) return false;
    }
    return true;
  }
  worker.fetch = function(url, options) {
    worker.calls.push({ url: url, body: options.payload, options: options });
    if (worker.mode === 'down') throw new Error('network down');
    const body = JSON.parse(options.payload);
    if (url !== WORKER_URL) return resp(404, JSON.stringify({ ok: false, error: 'NOT_FOUND' }));
    if (!options.headers || options.headers['X-Hub-Signature'] !== hmacHex(options.payload, OUTBOUND_SECRET)) {
      return resp(401, JSON.stringify({ ok: false, error: 'INVALID_OUTBOUND_SIGNATURE' }));
    }
    if (worker.owned.indexOf(body.chatId) === -1) return resp(502, JSON.stringify({ ok: false, error: 'TELEGRAM_API_REJECTED' }));
    if (body.clinic !== CLINIC || body.op !== 'sendMessage' || !body.text || !body.requestId || body.requestId.length > 80 || !markupOk(body.replyMarkup)) {
      return resp(400, JSON.stringify({ ok: false, error: 'INVALID_OUTBOUND_REQUEST' }));
    }
    if (worker.mode === 'blocked') return resp(403, JSON.stringify({ ok: false, error: 'bot_blocked' }));
    if (worker.mode === 'send_failed') return resp(502, JSON.stringify({ ok: false, error: 'TELEGRAM_API_REJECTED' }));
    worker.sent.push({ chatId: body.chatId, text: body.text, markup: body.replyMarkup, requestId: body.requestId });
    return resp(200, JSON.stringify({ ok: true, duplicate: false, telegramMessageId: 1000 + worker.sent.length }));
  };
  return worker;
}

// ═══════════════════════════════════════════════════════════════
// The engine environment
// ═══════════════════════════════════════════════════════════════

const SLOTS = [
  ['SLT_1600', '202609061600', '2026-09-06T13:00:00.000Z'],
  ['SLT_1615', '202609061615', '2026-09-06T13:15:00.000Z'],
  ['SLT_1630', '202609061630', '2026-09-06T13:30:00.000Z']
];

function createEngine() {
  const env = {
    nowMs: START_MS,
    props: {
      TELEGRAM_ENABLED: 'true',
      TELEGRAM_GATEWAY_SECRET: GATEWAY_SECRET,
      TELEGRAM_EXPECTED_BOT_ID: BOT_ID,
      TELEGRAM_HUB_SEND_URL: WORKER_URL,
      TELEGRAM_HUB_SEND_SECRET: OUTBOUND_SECRET,
      TELEGRAM_CLINIC_SLUG: CLINIC,
    },
    sheets: Object.create(null),
    calendarEvents: [],
    calendarFail: false,
    sheetUpdateFail: false,
    conversationUpdateFail: false,
    bindingAppendFail: false,
    lockHeld: false,
    waParsed: null,
    logs: [],
    transcript: [],
    wa: { text: [], buttons: [], templates: [], lists: [] },
    seq: 1000
  };
  env.worker = createWorker(env);

  const sandbox = vm.createContext({ console: console, Intl: Intl });
  env.sandbox = sandbox;
  const settings = { work_start: '16:00', 'Slot Duration (min)': '15' };

  sandbox.Session = { getScriptTimeZone: function() { return 'Asia/Baghdad'; } };
  sandbox.Utilities = {
    formatDate: formatInTimeZone,
    Charset: { UTF_8: 'UTF-8' },
    computeHmacSha256Signature: function(data, key) {
      return Array.from(crypto.createHmac('sha256', key).update(data, 'utf8').digest()).map(function(b) { return b > 127 ? b - 256 : b; });
    }
  };
  sandbox.PropertiesService = { getScriptProperties: function() { return {
    getProperty: function(k) { return Object.prototype.hasOwnProperty.call(env.props, k) ? env.props[k] : null; },
    setProperty: function(k, v) { env.props[k] = String(v); },
    deleteProperty: function(k) { delete env.props[k]; },
    getProperties: function() { return Object.assign({}, env.props); }
  }; } };
  sandbox.LockService = { getScriptLock: function() { return {
    waitLock: function() { if (env.lockHeld) throw new Error('LOCK_ALREADY_HELD'); env.lockHeld = true; },
    releaseLock: function() { env.lockHeld = false; }
  }; } };
  sandbox.UrlFetchApp = { fetch: function(url, opts) { return env.worker.fetch(url, opts); } };
  sandbox.ContentService = { createTextOutput: function(v) { return { value: v }; } };

  function sheet(name) {
    if (!env.sheets[name]) env.sheets[name] = { headers: [], rows: [] };
    return env.sheets[name];
  }
  sandbox.GoogleSheets = {
    getAllRows: function(name) {
      if (name === sandbox.Config.VOCABULARY.SHEETS.SETTINGS) return [Object.assign({}, settings)];
      return sheet(name).rows.map(function(row, index) {
        var copy = Object.assign({}, row);
        if (name === sandbox.Config.VOCABULARY.SHEETS.AVAILABILITY) copy._rowNumber = index + 2;
        return copy;
      });
    },
    queryRows: function(name, predicate) { return sandbox.GoogleSheets.getAllRows(name).filter(predicate); },
    getHeaders: function(name) { return sheet(name).headers.slice(); },
    findRowByColumn: function(name, column, value) {
      const row = sheet(name).rows.find(function(c) { return String(c[column]) === String(value); });
      return row ? Object.assign({}, row) : null;
    },
    appendRow: function(name, rowObject) {
      if (name === 'ChannelBindings' && env.bindingAppendFail) throw new Error('SHEETS_APPEND_FAILED');
      const target = sheet(name);
      if (!target.headers.length) target.headers = Object.keys(rowObject);
      const row = {};
      target.headers.forEach(function(h) { row[h] = Object.prototype.hasOwnProperty.call(rowObject, h) ? rowObject[h] : ''; });
      target.rows.push(row);
      return true;
    },
    updateRowsFieldsByRowNumbers: function(name, rowNumbers, fields) {
      if (env.sheetUpdateFail && name === 'Availability') throw new Error('SHEETS_UPDATE_FAILED');
      rowNumbers.forEach(function(rowNumber) {
        Object.assign(sheet(name).rows[rowNumber - 2], fields);
      });
      return { updated: rowNumbers.length, writes: 1 };
    },
    updateRowByColumn: function(name, column, value, fields) {
      if (env.sheetUpdateFail && name === 'Availability') throw new Error('SHEETS_UPDATE_FAILED');
      if (env.conversationUpdateFail && name === 'Conversations') throw new Error('CONVERSATION_UPDATE_FAILED');
      const row = sheet(name).rows.find(function(c) { return String(c[column]) === String(value); });
      if (!row) return false;
      Object.keys(fields).forEach(function(k) { row[k] = fields[k]; });
      return true;
    }
  };
  sandbox.GoogleCalendar = {
    createEvent: function(params) {
      if (env.calendarFail) throw new Error('CALENDAR_DOWN');
      env.calendarEvents.push(params);
      return 'EVT_' + env.calendarEvents.length;
    },
    deleteEvent: function() { return true; }
  };
  sandbox.AppointmentRepository = {
    getB6LifecycleOwnershipWithinScriptLock: function() { return sandbox.Result.ok(null); },
    getChangeClaimWithinScriptLock: function() { return sandbox.Result.ok(null); },
    getActiveAppointmentsByPhone: function(phone) {
      var today = sandbox.DateUtils.formatClinicDate(sandbox.Clock.now());
      return sandbox.SlotRepository.queryResult(function(slot) {
        if (slot.phone !== phone ||
            (slot.status !== sandbox.Config.VOCABULARY.STATUS.RESERVED &&
             slot.status !== sandbox.Config.VOCABULARY.STATUS.CONFIRMED)) return false;
        if (slot.status === sandbox.Config.VOCABULARY.STATUS.RESERVED) return true;
        var date = sandbox.DateUtils.normalizeDate(slot.date);
        return !date || date >= today;
      });
    },
    getActiveConfirmedAppointments: function(phone) {
      var active = this.getActiveAppointmentsByPhone(phone);
      if (!active.ok) return active;
      return sandbox.Result.ok(active.data.filter(function(slot) {
        return slot.status === sandbox.Config.VOCABULARY.STATUS.CONFIRMED;
      }));
    }
  };
  sandbox.B6LifecycleRepository = {
    queryResult: function() { return sandbox.Result.ok([]); }
  };

  function load(rel, name) {
    vm.runInContext(fs.readFileSync(path.join(ROOT, rel), 'utf8') + '\nthis.' + name + ' = ' + name + ';', sandbox, { filename: rel });
  }
  [
    ['Result.js', 'Result'], ['Config.js', 'Config'], ['Clock.js', 'Clock'], ['Utils/ULID.js', 'ULID'],
    ['Utils/IdGenerator.js', 'IdGenerator'], ['Utils/DateUtils.js', 'DateUtils'],
    ['Utils/LegacySlotTimeParser.js', 'LegacySlotTimeParser'], ['Utils/PhoneUtils.js', 'PhoneUtils'],
    ['SettingsRepository.js', 'SettingsRepository'], ['StateMachine.js', 'StateMachine'],
    ['Domain/Validators.js', 'Validators'], ['Infrastructure/Lock.js', 'Lock'],
    ['Repositories/SlotRepository.js', 'SlotRepository'], ['Repositories/CalendarRepository.js', 'CalendarRepository'],
    ['ConversationRepository.js', 'ConversationRepository'], ['LogRepository.js', 'LogRepository'],
    ['Application/CommandExecutor.js', 'CommandExecutor'], ['BusNumberCalculator.js', 'BusNumberCalculator'],
    ['Slotselection.js', 'SlotSelection'], ['Changeservice.js', 'ChangeService'],
    ['Application/BookingService.js', 'BookingService'], ['Application/PatientRescheduleService.js', 'PatientRescheduleService'],
    ['Application/PatientBookingRecoveryService.js', 'PatientBookingRecoveryService'], ['Core/Router.js', 'Router'],
    ['ProcessedMessagesRepository.js', 'ProcessedMessagesRepository'], ['ProcessedMessagesService.js', 'ProcessedMessagesService'],
    ['Application/MessagingPolicyService.js', 'MessagingPolicyService'],
    ['Repositories/ChannelBindingRepository.js', 'ChannelBindingRepository'],
    ['Domain/PatientInteractiveIntentMap.js', 'PatientInteractiveIntentMap'],
    ['Infrastructure/TelegramAdapter.js', 'TelegramAdapter'], ['Application/ChannelIdentityService.js', 'ChannelIdentityService'],
    ['TelegramWebhook.js', 'TelegramWebhook']
  ].forEach(function(pair) { load(pair[0], pair[1]); });
  vm.runInContext(fs.readFileSync(path.join(ROOT, 'Webhook.js'), 'utf8'), sandbox, { filename: 'Webhook.js' });

  sandbox.Clock.now = function() { return new Date(env.nowMs); };
  sandbox.LogRepository.write = function(row) { env.logs.push(row); return true; };

  // Observe (never alter) what the engine receives and answers.
  const realDispatch = sandbox.Router.dispatch.bind(sandbox.Router);
  sandbox.Router.dispatch = function(context) {
    const result = realDispatch(context);
    env.transcript.push({
      phone: context.phone, message: context.message, channel: context.channel,
      ok: result.ok,
      reply: result.ok ? result.data.reply : null,
      state: result.ok ? result.data.conversationState : null,
      buttons: result.ok ? optionIds(result.data.deliveryOptions) : null,
      error: result.ok ? null : result.error.code
    });
    return result;
  };

  // WhatsApp side: a parser stub and sending spies (the transport is not under test).
  sandbox.WhatsAppAdapter = {
    parseIncomingPayload: function() { return env.waParsed; },
    sendText: function(p, t) { env.wa.text.push({ phone: p, text: t }); return sandbox.Result.ok({}); },
    sendTemplate: function(p, n, l, params, btns) { env.wa.templates.push({ phone: p, name: n, buttons: btns }); return sandbox.Result.ok({}); },
    sendInteractiveButtons: function(p, t, b) { env.wa.buttons.push({ phone: p, text: t, buttons: b }); return sandbox.Result.ok({}); },
    sendInteractiveList: function(p, t) { env.wa.lists.push({ phone: p, text: t }); return sandbox.Result.ok({}); }
  };
  sandbox.WhatsAppTemplateRepository = {
    getTemplate: function(kind, opts) {
      return sandbox.Result.ok({ name: 'tpl_' + kind, language: 'ar', parameters: (opts && opts.templateParameters) || [], buttonPayloads: (opts && opts.buttonPayloads) || [] });
    }
  };

  env.sheets.Availability = {
    headers: ['slot_id', 'date', 'time', 'sort_key', 'status', 'is_available', 'patient_name', 'phone', 'calendar_event_id', 'reserved_until', 'reserved_until_unix'],
    rows: SLOTS.map(function(s) {
      return { slot_id: s[0], date: new Date('2026-09-05T21:00:00.000Z'), time: new Date(s[2]), sort_key: s[1], status: 'FREE', is_available: true, patient_name: '', phone: '', calendar_event_id: '', reserved_until: '', reserved_until_unix: '' };
    })
  };
  env.sheets.Conversations = {
    headers: ['conversation_id', 'phone', 'state', 'temp_name', 'slot_id', 'updated_at', 'last_inbound_at_ms', 'last_inbound_message_id'],
    rows: []
  };
  env.sheets.ChannelBindings = { headers: ['bindingId', 'phone', 'channel', 'external_id', 'status', 'bound_at', 'revoked_at'], rows: [] };

  return env;
}

function optionIds(options) {
  if (!options) return [];
  if (Array.isArray(options.interactiveButtons)) return options.interactiveButtons.map(function(b) { return b.id; });
  if (Array.isArray(options.buttonPayloads)) return options.buttonPayloads.slice();
  return [];
}

// ── drivers ──────────────────────────────────────────────────

function waSay(env, phone, text) {
  env.seq += 1;
  env.waParsed = { eventType: 'MESSAGE', messageType: 'TEXT', channel: 'WHATSAPP', phone: phone, message: text, messageId: 'wamid.' + env.seq, timestampMs: env.nowMs };
  return env.sandbox.doPost({ postData: { contents: '{}' } });
}
function waButton(env, phone, id) {
  env.seq += 1;
  env.waParsed = {
    eventType: 'MESSAGE', messageType: 'INTERACTIVE_BUTTON', channel: 'WHATSAPP',
    phone: phone, buttonPayload: id,
    message: env.sandbox.PatientInteractiveIntentMap[id],
    messageId: 'wamid.' + env.seq, timestampMs: env.nowMs
  };
  return env.sandbox.doPost({ postData: { contents: '{}' } });
}

function tgEnvelope(env, event) {
  return {
    gatewayVersion: 'v1',
    gatewayTimestampMs: env.nowMs,
    signature: hmacHex(JSON.stringify(event), GATEWAY_SECRET),
    event: event
  };
}
function tgSend(env, event) {
  return env.sandbox.doPost({ parameter: { channel: 'telegram' }, postData: { contents: JSON.stringify(tgEnvelope(env, event)) } });
}
function tgBase(env, chat, extra) {
  env.seq += 1;
  const event = {
    channel: 'TELEGRAM', provider: 'TELEGRAM_BOT', botId: BOT_ID, eventType: 'MESSAGE',
    messageId: 'tg_' + chat + '_' + env.seq, externalId: chat, fromId: chat,
    timestampMs: env.nowMs
  };
  Object.keys(extra).forEach(function(k) { event[k] = extra[k]; });
  return event;
}
function tgText(env, chat, text) { return tgSend(env, tgBase(env, chat, { messageType: 'TEXT', text: text })); }
function tgButton(env, chat, id) {
  env.seq += 1;
  return tgSend(env, Object.assign(tgBase(env, chat, { messageType: 'BUTTON', buttonPayload: id }), { messageId: 'tg_cb_' + env.seq }));
}
function tgContact(env, chat, phone, userId) {
  return tgSend(env, tgBase(env, chat, { messageType: 'CONTACT', contact: { phone: phone, userId: userId === undefined ? chat : userId } }));
}

// Human-level actions, identical on both channels.
const CHANNEL_DRIVERS = {
  wa: {
    first: function(env, ctx) { waSay(env, ctx.phone, 'مرحبا'); },
    start: function(env, ctx) { waSay(env, ctx.phone, 'START_BOOKING'); },
    name: function(env, ctx, name) { waSay(env, ctx.phone, name); },
    confirm: function(env, ctx) { waSay(env, ctx.phone, '1'); },
    option: function(env, ctx, digit) { waSay(env, ctx.phone, digit); },
    recover: function(env, ctx) { waButton(env, ctx.phone, 'HAMZAWE_RECOVER_BOOKING'); }
  },
  tg: {
    first: function(env, ctx) { tgContact(env, ctx.chat, ctx.phone); },
    start: function(env, ctx) { tgButton(env, ctx.chat, 'HAMZAWE_START_BOOKING'); },
    name: function(env, ctx, name) { tgText(env, ctx.chat, name); },
    confirm: function(env, ctx) { tgButton(env, ctx.chat, 'HAMZAWE_CONFIRM'); },
    option: function(env, ctx, digit) { tgText(env, ctx.chat, digit); },
    recover: function(env, ctx) { tgButton(env, ctx.chat, 'HAMZAWE_RECOVER_BOOKING'); }
  }
};

function snapshotState(env) {
  const strip = function(rows, drop) {
    return rows.map(function(row) {
      const copy = {};
      Object.keys(row).forEach(function(k) { if (drop.indexOf(k) === -1) copy[k] = row[k] instanceof Date ? row[k].toISOString() : row[k]; });
      return copy;
    });
  };
  return JSON.stringify({
    availability: strip(env.sheets.Availability.rows, []),
    conversations: strip(env.sheets.Conversations.rows, ['conversation_id', 'last_inbound_at_ms', 'last_inbound_message_id']),
    calendar: env.calendarEvents.map(function(e) { return JSON.parse(JSON.stringify(e)); })
  });
}
function engineTranscript(env, dropFirst) {
  return JSON.stringify(env.transcript.slice(dropFirst ? 1 : 0).map(function(t) {
    return { reply: t.reply, state: t.state, buttons: t.buttons, error: t.error };
  }));
}
function conversationOf(env, phone) {
  return env.sheets.Conversations.rows.filter(function(r) { return String(r.phone) === phone; });
}
function slot(env, id) { return env.sheets.Availability.rows.filter(function(r) { return r.slot_id === id; })[0]; }
function confirmedRows(env) { return env.sheets.Availability.rows.filter(function(r) { return r.status === 'CONFIRMED'; }); }

// ═══════════════════════════════════════════════════════════════
// Runner
// ═══════════════════════════════════════════════════════════════

const tests = [];
function test(name, fn) { tests.push({ name: name, fn: fn }); }

function runScript(channel, env, ctx, steps) {
  const d = CHANNEL_DRIVERS[channel];
  steps.forEach(function(step) { d[step[0]](env, ctx, step[1]); });
}
const WA_CTX = { phone: PHONE_1 };
const TG_CTX = { phone: PHONE_1, chat: CHAT_1 };

// ─────────────────────────────────────────────────────────────
// P — parity
// ─────────────────────────────────────────────────────────────

test('T5-P1 — a complete booking is the SAME on both channels: engine transcript, Sheets and Calendar', function() {
  const steps = [['first'], ['start'], ['name', NAME_1], ['confirm'], ['option', '1']];
  const wa = createEngine();
  runScript('wa', wa, WA_CTX, steps);
  const tg = createEngine();
  runScript('tg', tg, TG_CTX, steps);

  assert.strictEqual(wa.transcript.length, 5);
  assert.strictEqual(tg.transcript.length, 5);
  assert.strictEqual(engineTranscript(tg), engineTranscript(wa), 'the engine answered identically');
  assert.strictEqual(snapshotState(tg), snapshotState(wa), 'identical Availability / Conversations / Calendar');

  const last = tg.transcript[tg.transcript.length - 1];
  assert.strictEqual(last.state, 'BOOKED');
  assert.strictEqual(confirmedRows(tg).length, 1);
  assert.strictEqual(confirmedRows(tg)[0].patient_name, NAME_1);
  assert.strictEqual(confirmedRows(tg)[0].phone, PHONE_1);
  assert.strictEqual(tg.calendarEvents.length, 1);
});

test('T5-P2 — what the Telegram patient SEES: one reply per step, in the right chat, with working buttons, nothing on WhatsApp', function() {
  const tg = createEngine();
  runScript('tg', tg, TG_CTX, [['first'], ['start'], ['name', NAME_1], ['confirm'], ['option', '1']]);
  assert.strictEqual(tg.worker.sent.length, 5);
  tg.worker.sent.forEach(function(s) { assert.strictEqual(s.chatId, CHAT_1); });
  const oneTapNote = 'ملاحظة: يرجى الضغط على الزر مرة واحدة فقط.';
  const visibleTexts = tg.worker.sent.map(function(s) {
    return s.text.replace(/\n\nملاحظة: يرجى الضغط على الزر مرة واحدة فقط\.$/, '');
  });
  assert.deepStrictEqual(visibleTexts, tg.transcript.map(function(t) { return t.reply; }));
  tg.worker.sent.forEach(function(s) {
    const hasKeyboard = !!(s.markup && (
      (Array.isArray(s.markup.inline_keyboard) && s.markup.inline_keyboard.length > 0) ||
      (Array.isArray(s.markup.keyboard) && s.markup.keyboard.length > 0)
    ));
    assert.strictEqual(s.text.endsWith(oneTapNote), hasKeyboard, 'one-tap hint appears exactly on keyboard messages');
  });
  const keyboardIds = tg.worker.sent.map(function(s) {
    return s.markup && s.markup.inline_keyboard ? s.markup.inline_keyboard.map(function(r) { return r[0].callback_data.replace('/hz ', ''); }) : [];
  });
  assert.deepStrictEqual(keyboardIds, [['HAMZAWE_START_BOOKING'], [], ['HAMZAWE_CONFIRM', 'HAMZAWE_CHANGE'], [], ['HAMZAWE_CHANGE', 'HAMZAWE_CANCEL']]);
  assert.strictEqual(tg.wa.text.length + tg.wa.buttons.length + tg.wa.templates.length + tg.wa.lists.length, 0);
});

test('T5-P3 — the buttons a patient presses mean the same thing as typing the digit', function() {
  const viaButtons = createEngine();
  runScript('tg', viaButtons, TG_CTX, [['first'], ['start'], ['name', NAME_1], ['confirm']]);
  const viaDigits = createEngine();
  tgContact(viaDigits, CHAT_1, PHONE_1);
  tgButton(viaDigits, CHAT_1, 'HAMZAWE_START_BOOKING');
  tgText(viaDigits, CHAT_1, NAME_1);
  tgText(viaDigits, CHAT_1, '1');
  assert.strictEqual(snapshotState(viaButtons), snapshotState(viaDigits));
  assert.strictEqual(engineTranscript(viaButtons), engineTranscript(viaDigits));
});

test('T5-P4 — invalid input is handled identically (bad name, bad option), on both channels', function() {
  const steps = [['first'], ['start'], ['name', 'اسم'], ['name', NAME_1], ['option', '9'], ['confirm']];
  const wa = createEngine();
  runScript('wa', wa, WA_CTX, steps);
  const tg = createEngine();
  runScript('tg', tg, TG_CTX, steps);
  assert.strictEqual(engineTranscript(tg), engineTranscript(wa));
  assert.strictEqual(snapshotState(tg), snapshotState(wa));
  assert.ok(wa.transcript.some(function(t) { return t.state === 'WAITING_NAME'; }), 'the invalid name was actually rejected');
});

test('T5-P5 — change before confirmation ("2") behaves identically on both channels', function() {
  const steps = [['first'], ['start'], ['name', NAME_1], ['option', '2'], ['confirm']];
  const wa = createEngine();
  runScript('wa', wa, WA_CTX, steps);
  const tg = createEngine();
  runScript('tg', tg, TG_CTX, steps);
  assert.strictEqual(engineTranscript(tg), engineTranscript(wa));
  assert.strictEqual(snapshotState(tg), snapshotState(wa));
});

// ─────────────────────────────────────────────────────────────
// C — competition and expiry
// ─────────────────────────────────────────────────────────────

test('T5-C1 — two patients, one earliest slot: each gets a DIFFERENT slot, both confirm, nobody is double-booked (Telegram + Telegram)', function() {
  const env = createEngine();
  const c1 = TG_CTX;
  const c2 = { phone: PHONE_2, chat: CHAT_2 };
  const d = CHANNEL_DRIVERS.tg;
  d.first(env, c1); d.start(env, c1); d.first(env, c2); d.start(env, c2);
  d.name(env, c1, NAME_1);
  d.name(env, c2, NAME_2);
  assert.strictEqual(slot(env, 'SLT_1600').phone, PHONE_1);
  assert.strictEqual(slot(env, 'SLT_1615').phone, PHONE_2);
  d.confirm(env, c2);
  d.confirm(env, c1);
  const confirmed = confirmedRows(env);
  assert.strictEqual(confirmed.length, 2);
  assert.notStrictEqual(confirmed[0].slot_id, confirmed[1].slot_id);
  assert.notStrictEqual(confirmed[0].phone, confirmed[1].phone);
  assert.strictEqual(env.calendarEvents.length, 2);
  assert.strictEqual(new Set(confirmed.map(function(r) { return r.calendar_event_id; })).size, 2);
});

test('T5-C2 — the same competition across channels (WhatsApp patient + Telegram patient) ends the same way', function() {
  const env = createEngine();
  const d = CHANNEL_DRIVERS;
  d.wa.first(env, WA_CTX); d.wa.start(env, WA_CTX);
  const c2 = { phone: PHONE_2, chat: CHAT_2 };
  d.tg.first(env, c2); d.tg.start(env, c2);
  d.wa.name(env, WA_CTX, NAME_1);
  d.tg.name(env, c2, NAME_2);
  d.tg.confirm(env, c2);
  d.wa.confirm(env, WA_CTX);
  const confirmed = confirmedRows(env);
  assert.deepStrictEqual(confirmed.map(function(r) { return r.phone; }).sort(), [PHONE_1, PHONE_2].sort());
  assert.strictEqual(env.worker.sent.length > 0 && env.wa.text.length + env.wa.templates.length + env.wa.buttons.length > 0, true, 'each patient was answered on their own channel');
  env.worker.sent.forEach(function(s) { assert.strictEqual(s.chatId, CHAT_2); });
  env.wa.text.concat(env.wa.templates, env.wa.buttons).forEach(function(m) { assert.strictEqual(m.phone, PHONE_1); });
});

test('T5-C3 — reservation expiry: a LATE confirmation can never take a slot that was released and given to someone else', function() {
  const env = createEngine();
  const d = CHANNEL_DRIVERS.tg;
  const c2 = { phone: PHONE_2, chat: CHAT_2 };
  d.first(env, TG_CTX); d.start(env, TG_CTX); d.name(env, TG_CTX, NAME_1);
  assert.strictEqual(slot(env, 'SLT_1600').status, 'RESERVED');

  env.nowMs += 6 * 60 * 1000;                       // past RESERVATION_TIMEOUT_MINUTES (5)
  const released = env.sandbox.SlotRepository.cleanupExpiredReservation('SLT_1600', env.nowMs);
  assert.strictEqual(released.ok, true);
  assert.strictEqual(slot(env, 'SLT_1600').status, 'FREE');

  d.first(env, c2); d.start(env, c2); d.name(env, c2, NAME_2);
  assert.strictEqual(slot(env, 'SLT_1600').phone, PHONE_2, 'the released slot went to the second patient');

  d.confirm(env, TG_CTX);                            // the first patient answers late
  assert.strictEqual(slot(env, 'SLT_1600').phone, PHONE_2, 'the late confirmation must not steal the slot');
  assert.ok(slot(env, 'SLT_1600').status !== 'CONFIRMED' || slot(env, 'SLT_1600').phone === PHONE_2);
  assert.ok(confirmedRows(env).every(function(r) { return r.phone !== PHONE_1 || r.slot_id !== 'SLT_1600'; }));

  d.confirm(env, c2);
  assert.strictEqual(slot(env, 'SLT_1600').status, 'CONFIRMED');
  assert.strictEqual(slot(env, 'SLT_1600').phone, PHONE_2);
});

test('T5-C4 — a late confirmation gets the same engine answer on both channels (and a reply, never silence)', function() {
  function lateScenario(channel) {
    const env = createEngine();
    const d = CHANNEL_DRIVERS[channel];
    const ctx = channel === 'tg' ? TG_CTX : WA_CTX;
    d.first(env, ctx); d.start(env, ctx); d.name(env, ctx, NAME_1);
    env.nowMs += 6 * 60 * 1000;
    env.sandbox.SlotRepository.cleanupExpiredReservation('SLT_1600', env.nowMs);
    d.confirm(env, ctx);
    return env;
  }
  const wa = lateScenario('wa');
  const tg = lateScenario('tg');
  assert.strictEqual(engineTranscript(tg), engineTranscript(wa));
  assert.strictEqual(snapshotState(tg), snapshotState(wa));
  const lastTg = tg.transcript[tg.transcript.length - 1];
  assert.ok(lastTg.reply && lastTg.reply.length > 0, 'the patient is told what happened');
  const sentText = tg.worker.sent[tg.worker.sent.length - 1].text;
  assert.ok(sentText.indexOf(lastTg.reply) === 0,
    'Telegram preserves the same patient reply while the recovery-only suffix is suppressed');
  if (lastTg.buttons.indexOf('HAMZAWE_RECOVER_BOOKING') !== -1) {
    assert.strictEqual(sentText.indexOf('ملاحظة: يرجى الضغط على الزر مرة واحدة فقط.'), -1,
      'patient recovery buttons suppress only the redundant one-tap suffix');
  }
});

test('T5-C5 — expired reservation is self-recoverable through the SAME application operation on WhatsApp and Telegram', function() {
  function scenario(channel) {
    const env = createEngine();
    const ctx = channel === 'tg' ? TG_CTX : WA_CTX;
    const d = CHANNEL_DRIVERS[channel];
    d.first(env, ctx); d.start(env, ctx); d.name(env, ctx, NAME_1);
    env.nowMs += 6 * 60 * 1000;
    env.sandbox.SlotRepository.cleanupExpiredReservation('SLT_1600', env.nowMs);
    d.confirm(env, ctx);
    const failure = env.transcript[env.transcript.length - 1];
    assert.strictEqual(failure.reply, 'تعذّر تأكيد الحجز حاليًا. الرجاء المحاولة مرة أخرى.');
    assert.ok(failure.buttons.indexOf('HAMZAWE_RECOVER_BOOKING') !== -1,
      'recoverable stale-slot failure exposes the shared recovery button');
    d.option(env, ctx, '2');
    const noReservation = env.transcript[env.transcript.length - 1];
    assert.strictEqual(noReservation.reply, 'لا يوجد لديك حجز غير مؤكَّد حاليًا لتغييره.');
    assert.ok(noReservation.buttons.indexOf('HAMZAWE_RECOVER_BOOKING') !== -1,
      'the no-unconfirmed-reservation response exposes the same recovery action');
    d.recover(env, ctx);
    d.recover(env, ctx); // repeated press is idempotent
    assert.strictEqual(conversationOf(env, PHONE_1)[0].state, 'MENU_MAIN');
    assert.strictEqual(slot(env, 'SLT_1600').status, 'FREE');
    d.start(env, ctx); d.name(env, ctx, NAME_1);
    assert.strictEqual(conversationOf(env, PHONE_1)[0].state, 'WAITING_CONFIRMATION',
      'the patient can start a new booking without deleting Conversations');
    assert.strictEqual(slot(env, 'SLT_1600').status, 'RESERVED');
    return env;
  }
  const wa = scenario('wa');
  const tg = scenario('tg');
  assert.strictEqual(engineTranscript(tg), engineTranscript(wa),
    'both channels invoke the same recovery operation and produce the same engine result');
  assert.strictEqual(snapshotState(tg), snapshotState(wa));
});

test('T5-C6 — replayed recovery on a CONFIRMED booking restores BOOKED but never frees or duplicates it', function() {
  function scenario(channel) {
    const env = createEngine();
    const ctx = channel === 'tg' ? TG_CTX : WA_CTX;
    const d = CHANNEL_DRIVERS[channel];
    d.first(env, ctx); d.start(env, ctx); d.name(env, ctx, NAME_1); d.confirm(env, ctx);
    const beforeEvents = env.calendarEvents.length;
    d.recover(env, ctx); // a stale button must not cancel a confirmed booking
    assert.strictEqual(slot(env, 'SLT_1600').status, 'CONFIRMED');
    assert.strictEqual(slot(env, 'SLT_1600').phone, PHONE_1);
    assert.strictEqual(env.calendarEvents.length, beforeEvents);
    assert.strictEqual(conversationOf(env, PHONE_1)[0].state, 'BOOKED');
    return env;
  }
  const wa = scenario('wa');
  const tg = scenario('tg');
  assert.strictEqual(engineTranscript(tg), engineTranscript(wa));
  assert.strictEqual(snapshotState(tg), snapshotState(wa));
});

// ─────────────────────────────────────────────────────────────
// D — duplicates
// ─────────────────────────────────────────────────────────────

test('T5-D1 — a Telegram update delivered three times is processed once (one booking, one reply)', function() {
  const env = createEngine();
  const d = CHANNEL_DRIVERS.tg;
  d.first(env, TG_CTX); d.start(env, TG_CTX); d.name(env, TG_CTX, NAME_1);
  const press = Object.assign(tgBase(env, CHAT_1, { messageType: 'BUTTON', buttonPayload: 'HAMZAWE_CONFIRM' }), { messageId: 'tg_cb_424242' });
  const before = { transcript: env.transcript.length, sent: env.worker.sent.length };
  tgSend(env, press); tgSend(env, press); tgSend(env, press);
  assert.strictEqual(env.transcript.length, before.transcript + 1);
  assert.strictEqual(env.worker.sent.length, before.sent + 1);
  assert.strictEqual(confirmedRows(env).length, 1);
  assert.strictEqual(env.calendarEvents.length, 1);
});

test('T5-D2 — repeated DISTINCT presses of "confirm" never create a second booking or a second calendar event', function() {
  const env = createEngine();
  const d = CHANNEL_DRIVERS.tg;
  d.first(env, TG_CTX); d.start(env, TG_CTX); d.name(env, TG_CTX, NAME_1);
  for (let i = 0; i < 6; i++) d.confirm(env, TG_CTX);
  assert.strictEqual(confirmedRows(env).length, 1);
  assert.strictEqual(env.calendarEvents.length, 1);
  assert.strictEqual(conversationOf(env, PHONE_1).length, 1);
  assert.strictEqual(conversationOf(env, PHONE_1)[0].state, 'BOOKED');
  assert.strictEqual(env.transcript[env.transcript.length - 1].state, 'BOOKED');
  assert.strictEqual(env.worker.sent.length, env.transcript.length, 'every press got exactly one answer');
});

test('T5-D3 — one patient cannot hold two slots by starting twice (Telegram)', function() {
  const env = createEngine();
  const d = CHANNEL_DRIVERS.tg;
  d.first(env, TG_CTX); d.start(env, TG_CTX); d.name(env, TG_CTX, NAME_1); d.confirm(env, TG_CTX);
  d.start(env, TG_CTX);
  d.name(env, TG_CTX, NAME_1);
  const mine = env.sheets.Availability.rows.filter(function(r) { return r.phone === PHONE_1 && (r.status === 'CONFIRMED' || r.status === 'RESERVED'); });
  assert.strictEqual(mine.length, 1, 'at most one active slot per phone');
});

// ─────────────────────────────────────────────────────────────
// X — cross-channel
// ─────────────────────────────────────────────────────────────

test('T5-X1 — start on WhatsApp, finish on Telegram: one conversation, one booking, answers on the channel each message came from', function() {
  const env = createEngine();
  CHANNEL_DRIVERS.wa.first(env, WA_CTX);
  CHANNEL_DRIVERS.wa.start(env, WA_CTX);
  CHANNEL_DRIVERS.wa.name(env, WA_CTX, NAME_1);
  assert.strictEqual(conversationOf(env, PHONE_1)[0].state, 'WAITING_CONFIRMATION');

  const waBefore = env.wa.text.length + env.wa.templates.length + env.wa.buttons.length;
  tgContact(env, CHAT_1, PHONE_1);                   // binds the same phone: no new identity
  tgButton(env, CHAT_1, 'HAMZAWE_CONFIRM');

  assert.strictEqual(conversationOf(env, PHONE_1).length, 1, 'still ONE conversation row per phone');
  assert.strictEqual(conversationOf(env, PHONE_1)[0].state, 'BOOKED');
  assert.strictEqual(confirmedRows(env).length, 1);
  assert.strictEqual(env.wa.text.length + env.wa.templates.length + env.wa.buttons.length, waBefore, 'Telegram messages are never answered on WhatsApp');
  assert.strictEqual(env.worker.sent.length, 2, 'the contact message and the press were each answered once, on Telegram');
});

test('T5-X2 — last_inbound_at_ms (the WhatsApp 24h window) is written by WhatsApp messages ONLY', function() {
  const env = createEngine();
  CHANNEL_DRIVERS.wa.first(env, WA_CTX);
  env.nowMs += 60 * 1000;
  const afterWa = String(conversationOf(env, PHONE_1)[0].last_inbound_at_ms);
  assert.ok(afterWa !== '' && Number(afterWa) > 0, 'WhatsApp recorded its inbound time');

  env.nowMs += 60 * 60 * 1000;
  tgContact(env, CHAT_1, PHONE_1);
  CHANNEL_DRIVERS.tg.start(env, TG_CTX);
  CHANNEL_DRIVERS.tg.name(env, TG_CTX, NAME_1);
  assert.strictEqual(String(conversationOf(env, PHONE_1)[0].last_inbound_at_ms), afterWa, 'Telegram never touched the window');

  env.nowMs += 60 * 1000;
  CHANNEL_DRIVERS.wa.option(env, WA_CTX, '1');
  assert.ok(Number(conversationOf(env, PHONE_1)[0].last_inbound_at_ms) > Number(afterWa), 'a later WhatsApp message advances it');
});

test('T5-X3 — ambiguous Telegram-only proactive failure suppresses cross-channel WhatsApp fallback', function() {
  const env = createEngine();
  runScript('tg', env, TG_CTX, [['first'], ['start'], ['name', NAME_1], ['confirm']]);
  env.worker.sent.length = 0;
  env.worker.mode = 'down';
  const r = env.sandbox.MessagingPolicyService.sendProactive(PHONE_1, 'تذكير بموعدك', { kind: 'REMINDER', templateParameters: ['d', 'b', 't'], buttonPayloads: ['HAMZAWE_CHANGE', 'HAMZAWE_CANCEL'] });
  assert.strictEqual(r.ok, false);
  assert.strictEqual(r.error.code, 'TELEGRAM_PROACTIVE_OUTCOME_UNKNOWN');
  assert.strictEqual(env.wa.templates.length, 0);
  assert.strictEqual(env.wa.text.length, 0);
  assert.ok(env.logs.some(function(l) { return l.command === 'TELEGRAM_PROACTIVE_FAILED'; }));
  assert.ok(env.logs.some(function(l) { return l.command === 'TELEGRAM_PROACTIVE_OUTCOME_UNKNOWN'; }));
});

test('T5-X4 — a reminder to a bound patient goes to Telegram first, with working inline buttons', function() {
  const env = createEngine();
  runScript('tg', env, TG_CTX, [['first'], ['start'], ['name', NAME_1], ['confirm']]);
  env.worker.sent.length = 0;
  const r = env.sandbox.MessagingPolicyService.sendProactive(PHONE_1, 'تذكير بموعدك', { kind: 'REMINDER', templateParameters: [], buttonPayloads: ['HAMZAWE_CHANGE', 'HAMZAWE_CANCEL'] });
  assert.strictEqual(r.ok, true);
  assert.strictEqual(env.worker.sent.length, 1);
  assert.strictEqual(env.worker.sent[0].chatId, CHAT_1);
  assert.deepStrictEqual(env.worker.sent[0].markup.inline_keyboard.map(function(row) { return row[0].callback_data; }), ['/hz HAMZAWE_CHANGE', '/hz HAMZAWE_CANCEL']);
  assert.strictEqual(env.wa.templates.length + env.wa.text.length, 0);
});

// ─────────────────────────────────────────────────────────────
// F — failures
// ─────────────────────────────────────────────────────────────

test('T5-F1 — Worker down for the whole conversation: the booking still completes engine-side, failures are logged, nothing is duplicated', function() {
  const env = createEngine();
  env.worker.mode = 'down';
  runScript('tg', env, TG_CTX, [['first'], ['start'], ['name', NAME_1], ['confirm'], ['option', '1']]);
  assert.strictEqual(confirmedRows(env).length, 1);
  assert.strictEqual(env.calendarEvents.length, 1);
  assert.strictEqual(env.transcript[env.transcript.length - 1].state, 'BOOKED');
  assert.strictEqual(env.worker.sent.length, 0);
  const failures = env.logs.filter(function(l) { return l.command === 'TELEGRAM_SEND_FAILED'; });
  assert.strictEqual(failures.length, 5, 'every undelivered reply is on record');
  assert.strictEqual(env.wa.text.length + env.wa.templates.length + env.wa.buttons.length, 0, 'a Telegram reply is never re-routed to WhatsApp');
});

test('T5-F2 — Hub transport comes back: the patient simply continues from the saved state', function() {
  const env = createEngine();
  env.worker.mode = 'down';
  runScript('tg', env, TG_CTX, [['first'], ['start'], ['name', NAME_1]]);
  env.worker.mode = 'ok';
  CHANNEL_DRIVERS.tg.confirm(env, TG_CTX);
  assert.strictEqual(confirmedRows(env).length, 1);
  assert.strictEqual(env.worker.sent.length, 1);
  assert.ok(/تم تأكيد حجزك/.test(env.worker.sent[0].text));
});

test('T5-C7 — reservation survives a Conversation persistence failure and patient can release it through recovery on both channels', function() {
  function scenario(channel) {
    const env = createEngine();
    const ctx = channel === 'tg' ? TG_CTX : WA_CTX;
    const d = CHANNEL_DRIVERS[channel];
    d.first(env, ctx); d.start(env, ctx);
    env.conversationUpdateFail = true;
    d.name(env, ctx, NAME_1);
    env.conversationUpdateFail = false;
    assert.strictEqual(slot(env, 'SLT_1600').status, 'RESERVED');
    assert.strictEqual(conversationOf(env, PHONE_1)[0].state, 'WAITING_NAME');
    assert.ok(env.transcript[env.transcript.length - 1].buttons.indexOf('HAMZAWE_RECOVER_BOOKING') !== -1);
    const partialLog = env.logs.filter(function(row) { return row.command === 'PATIENT_BOOKING_SESSION_PARTIAL'; });
    assert.strictEqual(partialLog.length, 1);
    assert.strictEqual(partialLog[0].phone, '', 'partial-state diagnostics must not contain patient identifiers');
    assert.strictEqual(partialLog[0].slotId, '', 'partial-state diagnostics must not contain slot identifiers');
    d.recover(env, ctx);
    assert.strictEqual(slot(env, 'SLT_1600').status, 'FREE');
    assert.strictEqual(conversationOf(env, PHONE_1)[0].state, 'MENU_MAIN');
    return env;
  }
  const wa = scenario('wa');
  const tg = scenario('tg');
  assert.strictEqual(engineTranscript(tg), engineTranscript(wa));
  assert.strictEqual(snapshotState(tg), snapshotState(wa));
});

test('T5-C8 — confirmed Calendar event survives a Conversation sync failure and recovery restores BOOKED on both channels', function() {
  function scenario(channel) {
    const env = createEngine();
    const ctx = channel === 'tg' ? TG_CTX : WA_CTX;
    const d = CHANNEL_DRIVERS[channel];
    d.first(env, ctx); d.start(env, ctx); d.name(env, ctx, NAME_1);
    env.conversationUpdateFail = true;
    d.confirm(env, ctx);
    env.conversationUpdateFail = false;
    assert.strictEqual(slot(env, 'SLT_1600').status, 'CONFIRMED');
    assert.ok(slot(env, 'SLT_1600').calendar_event_id);
    assert.strictEqual(conversationOf(env, PHONE_1)[0].state, 'WAITING_CONFIRMATION');
    assert.ok(env.transcript[env.transcript.length - 1].buttons.indexOf('HAMZAWE_RECOVER_BOOKING') !== -1);
    const partialLog = env.logs.filter(function(row) { return row.command === 'PATIENT_BOOKING_SESSION_PARTIAL'; });
    assert.strictEqual(partialLog.length, 1);
    assert.strictEqual(partialLog[0].phone, '');
    assert.strictEqual(partialLog[0].slotId, '');
    d.confirm(env, ctx); // retry after a lost response still exposes recovery, not a duplicate Calendar event
    assert.ok(env.transcript[env.transcript.length - 1].buttons.indexOf('HAMZAWE_RECOVER_BOOKING') !== -1);
    d.recover(env, ctx);
    assert.strictEqual(slot(env, 'SLT_1600').status, 'CONFIRMED');
    assert.strictEqual(conversationOf(env, PHONE_1)[0].state, 'BOOKED');
    assert.strictEqual(env.calendarEvents.length, 1, 'recovery must not create a second Calendar event');
    return env;
  }
  const wa = scenario('wa');
  const tg = scenario('tg');
  assert.strictEqual(engineTranscript(tg), engineTranscript(wa));
  assert.strictEqual(snapshotState(tg), snapshotState(wa));
});

test('T5-F3 — Calendar failure at confirmation (ADR-006 partial failure): identical outcome on both channels, and the patient is ALWAYS answered', function() {
  function scenario(channel) {
    const env = createEngine();
    const ctx = channel === 'tg' ? TG_CTX : WA_CTX;
    runScript(channel, env, ctx, [['first'], ['start'], ['name', NAME_1]]);
    env.calendarFail = true;
    CHANNEL_DRIVERS[channel].confirm(env, ctx);
    env.calendarFail = false;
    CHANNEL_DRIVERS[channel].confirm(env, ctx);   // the patient retries once the Calendar is back
    CHANNEL_DRIVERS[channel].option(env, ctx, '2'); // no unconfirmed reservation must not offer restart for a partial CONFIRMED booking
    return env;
  }
  const wa = scenario('wa');
  const tg = scenario('tg');
  assert.strictEqual(engineTranscript(tg), engineTranscript(wa), 'the engine behaves the same whatever the channel');
  assert.strictEqual(snapshotState(tg), snapshotState(wa));
  const last = tg.transcript[tg.transcript.length - 1];
  assert.ok(last.reply && last.reply.length > 0);
  assert.ok(last.reply.indexOf('حجز مؤكد قيد استكمال التحقق') !== -1 &&
    last.reply.indexOf('لا تحاول إنشاء حجز آخر') !== -1,
    'the no-unconfirmed-reservation path identifies the partial CONFIRMED booking and refuses restart');
  assert.strictEqual(last.buttons.indexOf('HAMZAWE_RECOVER_BOOKING'), -1,
    'partial Calendar failure must not expose a restart action');
  assert.strictEqual(tg.worker.sent.length, tg.transcript.length, 'every step, failures included, got an answer on Telegram');
  assert.strictEqual(tg.worker.sent[tg.worker.sent.length - 1].text, last.reply);
  // Pre-existing, channel-agnostic engine policy (ADR-006, documented in PROJECT_CONTEXT):
  // the slot transition is not rolled back when the Calendar event cannot be created.
  // This test records it; it is NOT something Telegram introduced (see parity above).
  assert.strictEqual(tg.calendarEvents.length, 0);
});

test('T5-F4 — a Sheets write failure during booking: identical outcome on both channels, the engine reports a failure rather than a false success', function() {
  function scenario(channel) {
    const env = createEngine();
    const ctx = channel === 'tg' ? TG_CTX : WA_CTX;
    runScript(channel, env, ctx, [['first'], ['start']]);
    env.sheetUpdateFail = true;
    CHANNEL_DRIVERS[channel].name(env, ctx, NAME_1);
    env.sheetUpdateFail = false;
    return env;
  }
  const wa = scenario('wa');
  const tg = scenario('tg');
  assert.strictEqual(engineTranscript(tg), engineTranscript(wa));
  assert.strictEqual(snapshotState(tg), snapshotState(wa));
  assert.strictEqual(confirmedRows(tg).length, 0);
});

test('T5-F5 — a failed binding write is safe: nothing is routed, no half identity, and a retry after the fault succeeds', function() {
  const env = createEngine();
  env.bindingAppendFail = true;
  tgContact(env, CHAT_1, PHONE_1);
  assert.strictEqual(env.transcript.length, 0, 'the engine was never reached');
  assert.strictEqual(env.sheets.ChannelBindings.rows.length, 0);
  assert.strictEqual(conversationOf(env, PHONE_1).length, 0);
  assert.ok(env.logs.some(function(l) { return l.command === 'TELEGRAM_IDENTITY_FAILED'; }));
  env.bindingAppendFail = false;
  tgContact(env, CHAT_1, PHONE_1);
  assert.strictEqual(env.sheets.ChannelBindings.rows.length, 1);
  assert.strictEqual(env.transcript.length, 1);
  assert.strictEqual(env.worker.sent.length, 1);
});

test('T5-F6 — a router-side failure on one event does not poison the next one', function() {
  const env = createEngine();
  runScript('tg', env, TG_CTX, [['first'], ['start']]);
  env.sheetUpdateFail = true;
  CHANNEL_DRIVERS.tg.name(env, TG_CTX, NAME_1);
  env.sheetUpdateFail = false;
  CHANNEL_DRIVERS.tg.name(env, TG_CTX, NAME_1);
  CHANNEL_DRIVERS.tg.confirm(env, TG_CTX);
  assert.strictEqual(confirmedRows(env).length, 1);
  assert.strictEqual(conversationOf(env, PHONE_1)[0].state, 'BOOKED');
});

test('T5-C9 — replaying the SAME recovery callback event is processed once on both channels', function() {
  function scenario(channel) {
    const env = createEngine();
    const ctx = channel === 'tg' ? TG_CTX : WA_CTX;
    const d = CHANNEL_DRIVERS[channel];
    d.first(env, ctx); d.start(env, ctx); d.name(env, ctx, NAME_1);
    env.nowMs += 6 * 60 * 1000;
    env.sandbox.SlotRepository.cleanupExpiredReservation('SLT_1600', env.nowMs);
    d.confirm(env, ctx);
    const beforeTranscript = env.transcript.length;
    const beforeReplies = channel === 'tg' ? env.worker.sent.length :
      env.wa.text.length + env.wa.buttons.length + env.wa.templates.length;
    if (channel === 'tg') {
      const press = Object.assign(
        tgBase(env, ctx.chat, { messageType: 'BUTTON', buttonPayload: 'HAMZAWE_RECOVER_BOOKING' }),
        { messageId: 'tg_cb_recovery_replay_017' }
      );
      tgSend(env, press); tgSend(env, press); tgSend(env, press);
      assert.strictEqual(env.worker.sent.length, beforeReplies + 1);
    } else {
      env.seq += 1;
      env.waParsed = {
        eventType: 'MESSAGE', messageType: 'INTERACTIVE_BUTTON', channel: 'WHATSAPP',
        phone: ctx.phone, buttonPayload: 'HAMZAWE_RECOVER_BOOKING',
        message: 'PATIENT_RECOVER_BOOKING',
        messageId: 'wamid.recovery.replay.017', timestampMs: env.nowMs
      };
      env.sandbox.doPost({ postData: { contents: '{}' } });
      env.sandbox.doPost({ postData: { contents: '{}' } });
      env.sandbox.doPost({ postData: { contents: '{}' } });
      const afterReplies = env.wa.text.length + env.wa.buttons.length + env.wa.templates.length;
      assert.strictEqual(afterReplies, beforeReplies + 1);
    }
    assert.strictEqual(env.transcript.length, beforeTranscript + 1);
    assert.strictEqual(slot(env, 'SLT_1600').status, 'FREE');
    assert.strictEqual(conversationOf(env, ctx.phone)[0].state, 'MENU_MAIN');
    return env;
  }
  const wa = scenario('wa');
  const tg = scenario('tg');
  assert.strictEqual(engineTranscript(tg), engineTranscript(wa));
  assert.strictEqual(snapshotState(tg), snapshotState(wa));
});

// ─────────────────────────────────────────────────────────────
// V — privacy
// ─────────────────────────────────────────────────────────────

test('T5-V1 — a chat can only ever act as the phone it proved: it cannot reach or change another phone\'s booking', function() {
  const env = createEngine();
  runScript('tg', env, TG_CTX, [['first'], ['start'], ['name', NAME_1], ['confirm']]);   // phone 1 is BOOKED
  const c2 = { phone: PHONE_2, chat: CHAT_2 };
  CHANNEL_DRIVERS.tg.first(env, c2);

  // Chat 2 tries to claim phone 1 by sending phone 1's contact card (userId is chat 1's, not its own).
  const before = env.transcript.length;
  tgContact(env, CHAT_2, PHONE_1, CHAT_1);
  assert.strictEqual(env.transcript.length, before, 'the engine must not be reached for a stolen contact');
  assert.ok(/لا يخص حسابك/.test(env.worker.sent[env.worker.sent.length - 1].text));

  // Chat 2 keeps acting: every engine call is for ITS OWN phone only.
  CHANNEL_DRIVERS.tg.option(env, c2, '3');
  CHANNEL_DRIVERS.tg.option(env, c2, '1');
  env.transcript.filter(function(t) { return t.channel === 'TELEGRAM'; }).slice(before).forEach(function(t) {
    assert.strictEqual(t.phone, PHONE_2);
  });
  assert.strictEqual(slot(env, 'SLT_1600').status, 'CONFIRMED');
  assert.strictEqual(slot(env, 'SLT_1600').phone, PHONE_1, 'phone 1\'s booking is untouched');
  assert.strictEqual(conversationOf(env, PHONE_1)[0].state, 'BOOKED');
});

test('T5-V2 — a patient\'s data never appears in another chat\'s messages', function() {
  const env = createEngine();
  runScript('tg', env, TG_CTX, [['first'], ['start'], ['name', NAME_1], ['confirm']]);
  const c2 = { phone: PHONE_2, chat: CHAT_2 };
  runScript('tg', env, c2, [['first'], ['start'], ['name', NAME_2]]);
  env.worker.sent.forEach(function(s) {
    if (s.chatId === CHAT_2) {
      assert.strictEqual(s.text.indexOf(NAME_1), -1);
      assert.strictEqual(s.text.indexOf(PHONE_1), -1);
    }
    if (s.chatId === CHAT_1) assert.strictEqual(s.text.indexOf(NAME_2), -1);
  });
  assert.strictEqual(JSON.stringify(env.logs).indexOf(NAME_1), -1, 'names are not logged');
});

test('T5-V3 — an UNBOUND chat never reaches the real engine: it only receives the contact prompt, and no conversation or slot is touched', function() {
  const env = createEngine();
  const before = snapshotState(env);
  tgText(env, CHAT_1, 'حجز');
  tgButton(env, CHAT_1, 'HAMZAWE_CONFIRM');
  tgText(env, CHAT_1, '1');
  assert.strictEqual(env.transcript.length, 0, 'the engine was never called');
  assert.strictEqual(snapshotState(env), before);
  assert.strictEqual(env.worker.sent.length, 3);
  env.worker.sent.forEach(function(sent) {
    assert.ok(sent.markup && sent.markup.keyboard && sent.markup.keyboard[0][0].request_contact === true);
  });
});

// ═══════════════════════════════════════════════════════════════

let failures = 0;
tests.forEach(function(entry) {
  try {
    entry.fn();
    console.log('PASS:', entry.name);
  } catch (error) {
    failures += 1;
    console.error('FAIL:', entry.name);
    console.error(error.stack || error.message);
  }
});

if (failures > 0) process.exit(1);
console.log('\n' + tests.length + '/' + tests.length + ' tests passed');
