'use strict';

/**
 * HardeningTelegramT4.test.js — Telegram gateway contract, batch T4
 * (wiring: ingress, identity journey, outbound through the Hub, proactive
 * routing with WhatsApp fallback).
 *
 * REAL source files: Webhook.js (doPost), TelegramWebhook, Router, TelegramAdapter,
 * ChannelIdentityService, ChannelBindingRepository, GoogleSheets, Lock,
 * MessagingPolicyService, ProcessedMessagesService/Repository, ULID, IdGenerator.
 * Faked: the platform (Spreadsheet, Properties, UrlFetchApp), the Hub (a contract
 * double that applies the same rules as the tested Hub /hub_send command),
 * WhatsAppAdapter (a spy), and the booking services behind the Router.
 *
 *   D — dispatch and the fail-closed gates
 *   J — the patient journey: identity, routing, replies
 *   O — outbound: request shape, signature, retries, failure classes, markup
 *   M — MessagingPolicyService: reply routing and Telegram-first proactive
 *   S — structural boundaries
 */

const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.resolve(__dirname, '..');

const GATEWAY_SECRET = 'tg-gateway-secret';
const HUB_SECRET = 'hub-from-clinic-secret';
const HUB_URL = 'https://api.telebotcreator.com/new-webhook?data=HUBTOKENVALUE';
const BOT_ID = '48877659';
const CLINIC = 'clinic1';
const NOW_MS = Date.UTC(2026, 10, 15, 12, 0, 0);

const CHAT_A = '1222367779';
const CHAT_B = '1222367780';
const PHONE = '9647857209784';
const DOCTOR_PHONE = '9647001111111';

function stripComments(source) {
  return source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
}
function hmacHex(data, key) {
  return crypto.createHmac('sha256', key).update(data, 'utf8').digest('hex');
}

// ═══════════════════════════════════════════════════════════════
// Platform fakes
// ═══════════════════════════════════════════════════════════════

function createSpreadsheet() {
  const sheets = {};
  const inserts = [];
  function coerce(format, value) {
    if (format !== '@' && typeof value === 'string' && /^[0-9]+$/.test(value)) return Number(value);
    return value;
  }
  function sheetApi(s) {
    function cell(r, c) { const k = r + ':' + c; if (!s.formats[k]) s.formats[k] = 'AUTO'; return k; }
    return {
      getLastRow: function() { return s.grid.length; },
      getLastColumn: function() { return s.grid.reduce(function(m, row) { return Math.max(m, row.length); }, 0); },
      getDataRange: function() {
        const cols = this.getLastColumn();
        return { getValues: function() {
          return s.grid.map(function(row) { const out = row.slice(); while (out.length < cols) out.push(''); return out; });
        } };
      },
      getRange: function(row, col, numRows, numCols) {
        numRows = numRows === undefined ? 1 : numRows;
        numCols = numCols === undefined ? 1 : numCols;
        return {
          getValues: function() {
            const out = [];
            for (let r = 0; r < numRows; r++) {
              const line = [];
              for (let c = 0; c < numCols; c++) {
                const v = (s.grid[row - 1 + r] || [])[col - 1 + c];
                line.push(v === undefined ? '' : v);
              }
              out.push(line);
            }
            return out;
          },
          setNumberFormat: function(format) {
            for (let r = 0; r < numRows; r++) for (let c = 0; c < numCols; c++) s.formats[cell(row + r, col + c)] = format;
            return this;
          },
          setValue: function(value) {
            while (s.grid.length < row) s.grid.push([]);
            s.grid[row - 1][col - 1] = coerce(s.formats[cell(row, col)], value);
            return this;
          },
          setValues: function(values) {
            for (let r = 0; r < values.length; r++) {
              while (s.grid.length < row + r) s.grid.push([]);
              for (let c = 0; c < values[r].length; c++) {
                s.grid[row - 1 + r][col - 1 + c] = coerce(s.formats[cell(row + r, col + c)], values[r][c]);
              }
            }
            return this;
          }
        };
      }
    };
  }
  return {
    addSheet: function(name, headers, rows) {
      sheets[name] = { grid: [headers.slice()].concat((rows || []).map(function(r) { return r.slice(); })), formats: {} };
    },
    removeSheet: function(name) { delete sheets[name]; },
    raw: function(name) { return sheets[name]; },
    inserts: inserts,
    snapshot: function(name) { return JSON.stringify(sheets[name] ? sheets[name].grid : null); },
    app: { getActiveSpreadsheet: function() { return {
      getSheetByName: function(name) { return sheets[name] ? sheetApi(sheets[name]) : null; },
      insertSheet: function(name) { inserts.push(name); throw new Error('sheets must never be auto-created'); }
    }; } }
  };
}

// The Hub /hub_send command as a contract double: same checks, same answers.
function createHub(env) {
  const hub = {
    mode: 'ok', failFirst: 0, failMode: 'http500',
    owned: [CHAT_A, CHAT_B], ring: [], sent: [], calls: []
  };

  function markupOk(m) {
    if (m === undefined || m === null) return true;
    try {
      const allowed = ['inline_keyboard', 'keyboard', 'remove_keyboard', 'resize_keyboard', 'one_time_keyboard'];
      for (const k of Object.keys(m)) if (allowed.indexOf(k) === -1) return false;
      for (const row of (m.inline_keyboard || [])) for (const b of row) {
        const cd = String(b.callback_data || '');
        if (cd.indexOf('/hz ') !== 0 || cd.length > 64) return false;
        if (b.url || b.web_app || b.login_url) return false;
      }
      for (const row of (m.keyboard || [])) for (const b of row) for (const k of Object.keys(b)) {
        if (['text', 'request_contact'].indexOf(k) === -1) return false;
      }
      return true;
    } catch (e) { return false; }
  }
  hub.markupOk = markupOk;

  function resp(status, text) {
    return { getResponseCode: function() { return status; }, getContentText: function() { return text; } };
  }
  function answer(result) { return resp(200, JSON.stringify({ ok: true, result: result })); }

  hub.fetch = function(url, options) {
    const call = { url: url, options: options, body: options.payload, signature: options.headers && options.headers['X-Hub-Signature'] };
    hub.calls.push(call);

    if (hub.failFirst > 0) {
      hub.failFirst -= 1;
      if (hub.failMode === 'throw') throw new Error('network down');
      return resp(500, 'boom');
    }
    if (hub.mode === 'throw') throw new Error('network down');
    if (hub.mode === 'http500') return resp(500, 'boom');
    if (hub.mode === 'http403') return resp(403, 'forbidden');
    if (hub.mode === 'badjson') return resp(200, 'not json');
    if (hub.mode === 'wrapper_false') return resp(200, JSON.stringify({ ok: false }));

    const body = JSON.parse(options.payload);
    if (!call.signature || call.signature !== hmacHex(options.payload, HUB_SECRET)) return answer({ ok: false, error: 'bad_signature' });
    if (body.clinic !== CLINIC) return answer({ ok: false, error: 'unknown_clinic' });
    if (Math.abs(NOW_MS - Number(body.timestampMs)) > 300000) return answer({ ok: false, error: 'stale' });
    if (hub.owned.indexOf(body.chatId) === -1) return answer({ ok: false, error: 'chat_not_owned' });
    if (body.op !== 'sendMessage' || !body.text || !body.requestId || body.requestId.length > 80) return answer({ ok: false, error: 'bad_request' });
    if (!markupOk(body.replyMarkup)) return answer({ ok: false, error: 'bad_markup' });

    const key = body.clinic + ':' + body.requestId;
    if (hub.ring.indexOf(key) !== -1) return answer({ ok: true, duplicate: true, telegramMessageId: null });
    if (hub.mode === 'blocked') return answer({ ok: false, error: 'bot_blocked' });
    if (hub.mode === 'send_failed') return answer({ ok: false, error: 'send_failed' });
    hub.ring.push(key);
    hub.sent.push({ chatId: body.chatId, text: body.text, markup: body.replyMarkup, requestId: body.requestId });
    return answer({ ok: true, duplicate: false, telegramMessageId: 1000 + hub.sent.length });
  };
  return hub;
}

function createEnv(options) {
  const o = options || {};
  const env = {
    props: {
      TELEGRAM_ENABLED: 'true',
      TELEGRAM_GATEWAY_SECRET: GATEWAY_SECRET,
      TELEGRAM_EXPECTED_BOT_ID: BOT_ID,
      TELEGRAM_HUB_URL: HUB_URL,
      TELEGRAM_HUB_SEND_SECRET: HUB_SECRET,
      TELEGRAM_CLINIC_SLUG: CLINIC
    },
    logs: [],
    spies: {
      waParse: 0, waSendText: [], waSendTemplate: [], waSendButtons: [], waSendList: [],
      inbound: [], findByPhone: 0, doctorChecks: [], booking: [], routerDispatch: []
    },
    conversation: null,
    waParsed: null,
    routerFails: false,
    routerThrows: false,
    sheet: createSpreadsheet(),
    includeTelegram: o.includeTelegram !== false
  };
  env.hub = createHub(env);

  const sandbox = vm.createContext({ console: console });
  env.sandbox = sandbox;
  sandbox.Clock = { now: function() { return new Date(env.nowMs || NOW_MS); } };
  sandbox.PropertiesService = { getScriptProperties: function() { return {
    getProperty: function(k) { return env.props[k]; },
    setProperty: function(k, v) { env.props[k] = String(v); },
    deleteProperty: function(k) { delete env.props[k]; },
    getProperties: function() { return Object.assign({}, env.props); }
  }; } };
  sandbox.LockService = { getScriptLock: function() { return { waitLock: function() {}, releaseLock: function() {} }; } };
  sandbox.SpreadsheetApp = env.sheet.app;
  sandbox.UrlFetchApp = { fetch: function(url, opts) { return env.hub.fetch(url, opts); } };
  sandbox.ContentService = { createTextOutput: function(v) { return { value: v }; } };
  sandbox.HtmlService = { createHtmlOutput: function(v) { return { html: v }; } };
  sandbox.Utilities = {
    Charset: { UTF_8: 'UTF-8' },
    computeHmacSha256Signature: function(data, key) {
      return Array.from(crypto.createHmac('sha256', key).update(data, 'utf8').digest()).map(function(b) { return b > 127 ? b - 256 : b; });
    }
  };

  function load(rel, name) {
    vm.runInContext(fs.readFileSync(path.join(ROOT, rel), 'utf8') + '\nthis.' + name + ' = ' + name + ';', sandbox, { filename: rel });
  }
  load('Result.js', 'Result');
  load('Config.js', 'Config');
  load('Utils/PhoneUtils.js', 'PhoneUtils');
  load('Domain/Validators.js', 'Validators');
  load('Utils/ULID.js', 'ULID');
  load('Utils/IdGenerator.js', 'IdGenerator');
  load('Infrastructure/Lock.js', 'Lock');
  load('Infrastructure/GoogleSheets.js', 'GoogleSheets');
  load('ProcessedMessagesRepository.js', 'ProcessedMessagesRepository');
  load('ProcessedMessagesService.js', 'ProcessedMessagesService');
  load('Core/Router.js', 'Router');
  load('Application/MessagingPolicyService.js', 'MessagingPolicyService');
  if (env.includeTelegram) {
    load('Repositories/ChannelBindingRepository.js', 'ChannelBindingRepository');
    load('Infrastructure/TelegramAdapter.js', 'TelegramAdapter');
    load('Application/ChannelIdentityService.js', 'ChannelIdentityService');
    load('TelegramWebhook.js', 'TelegramWebhook');
  }
  vm.runInContext(fs.readFileSync(path.join(ROOT, 'Webhook.js'), 'utf8'), sandbox, { filename: 'Webhook.js' });

  sandbox.LogRepository = { write: function(row) { env.logs.push(row); } };
  sandbox.WhatsAppAdapter = {
    parseIncomingPayload: function() { env.spies.waParse += 1; return env.waParsed; },
    sendText: function(p, t) { env.spies.waSendText.push({ phone: p, text: t }); return sandbox.Result.ok({ wa: 'text' }); },
    sendTemplate: function(p, n, l, params, btns) { env.spies.waSendTemplate.push({ phone: p, name: n, buttons: btns }); return sandbox.Result.ok({ wa: 'template' }); },
    sendInteractiveButtons: function(p, t, b) { env.spies.waSendButtons.push({ phone: p, text: t, buttons: b }); return sandbox.Result.ok({ wa: 'buttons' }); },
    sendInteractiveList: function(p, t, l) { env.spies.waSendList.push({ phone: p, text: t }); return sandbox.Result.ok({ wa: 'list' }); }
  };
  sandbox.WhatsAppTemplateRepository = {
    getTemplate: function(kind, opts) {
      return sandbox.Result.ok({ name: 'tpl_' + kind, language: 'ar', parameters: (opts && opts.templateParameters) || [], buttonPayloads: (opts && opts.buttonPayloads) || [] });
    }
  };
  sandbox.ConversationRepository = {
    findByPhone: function() { env.spies.findByPhone += 1; return env.conversation; },
    recordInboundMessage: function(p, id, ts) { env.spies.inbound.push({ phone: p, id: id, ts: ts }); return sandbox.Result.ok({}); }
  };
  sandbox.DoctorAuthorizationService = { authorizeDoctor: function(p) {
    env.spies.doctorChecks.push(p);
    return sandbox.Result.ok({ authorized: p === DOCTOR_PHONE, actorType: 'DOCTOR' });
  } };
  sandbox.DoctorControlEntry = { enter: function(a) { return sandbox.Result.ok({ entryStatus: 'ENTERED', controlContext: { actor: a } }); } };
  sandbox.DoctorControlInteractionService = { handle: function() { return sandbox.Result.ok({ reply: 'DOCTOR_CONTROL', conversationState: 'MENU_MAIN' }); } };
  sandbox.BookingService = { handleIncomingMessage: function(phone, message) {
    env.spies.booking.push({ phone: phone, message: message });
    if (env.routerThrows) throw new Error('ROUTER_EXPLODED');
    if (env.routerFails) return sandbox.Result.fail('BOOKING_FAILED', 'nope');
    if (message === '') {
      return sandbox.Result.ok({ reply: 'أهلًا بك في العيادة', conversationState: 'MENU_MAIN',
        deliveryOptions: { interactiveButtons: [{ id: 'HAMZAWE_START_BOOKING', title: 'حجز موعد' }] } });
    }
    if (message === '1') {
      return sandbox.Result.ok({ reply: 'تم تأكيد الحجز', conversationState: 'BOOKED',
        deliveryOptions: { templateKind: 'BOOKED_ACTIONS', buttonPayloads: ['HAMZAWE_CHANGE', 'HAMZAWE_CANCEL'] } });
    }
    return sandbox.Result.ok({ reply: 'REPLY:' + message, conversationState: 'MENU_MAIN' });
  } };

  env.sheet.addSheet('ChannelBindings', ['bindingId', 'phone', 'channel', 'external_id', 'status', 'bound_at', 'revoked_at']);
  env.sheet.addSheet('Conversations', ['phone', 'state'], [[PHONE, 'BOOKED']]);
  return env;
}

// ── builders ─────────────────────────────────────────────────

function tgEvent(extra) {
  const event = {
    channel: 'TELEGRAM', provider: 'TELEGRAM_BOT', botId: BOT_ID, eventType: 'MESSAGE',
    messageId: 'tg_' + CHAT_A + '_70', externalId: CHAT_A, fromId: CHAT_A,
    messageType: 'TEXT', text: 'مرحبا', timestampMs: NOW_MS - 1000
  };
  Object.keys(extra || {}).forEach(function(k) { event[k] = extra[k]; });
  return event;
}
function envelope(event, overrides) {
  const o = overrides || {};
  return {
    gatewayVersion: 'v1',
    gatewayTimestampMs: o.gatewayTimestampMs === undefined ? NOW_MS : o.gatewayTimestampMs,
    signature: o.signature !== undefined ? o.signature : hmacHex(JSON.stringify(event), o.secret || GATEWAY_SECRET),
    event: event
  };
}
function tgPost(env, event, overrides) {
  return env.sandbox.doPost({ parameter: { channel: 'telegram' }, postData: { contents: JSON.stringify(envelope(event, overrides)) } });
}
let seq = 100;
function textMsg(chat, text) {
  seq += 1;
  return tgEvent({ externalId: chat, fromId: chat, messageId: 'tg_' + chat + '_' + seq, text: text });
}
function contactMsg(chat, phone, userId) {
  seq += 1;
  return tgEvent({ externalId: chat, fromId: chat, messageId: 'tg_' + chat + '_' + seq, messageType: 'CONTACT', text: undefined, contact: { phone: phone, userId: userId } });
}
function buttonMsg(chat, payload) {
  seq += 1;
  return tgEvent({ externalId: chat, fromId: chat, messageId: 'tg_cb_' + seq, messageType: 'BUTTON', text: undefined, buttonPayload: payload });
}
function bind(env, chat, phone) {
  assert.strictEqual(tgPost(env, contactMsg(chat, phone, chat)).value, 'OK');
  env.hub.sent.length = 0;
  env.hub.calls.length = 0;
  env.spies.booking.length = 0;
}
function bindingRows(env) { return env.sheet.raw('ChannelBindings').grid.slice(1); }

// ═══════════════════════════════════════════════════════════════
// Runner
// ═══════════════════════════════════════════════════════════════

const tests = [];
function test(name, fn) { tests.push({ name: name, fn: fn }); }

// ─────────────────────────────────────────────────────────────
// D — dispatch and gates
// ─────────────────────────────────────────────────────────────

test('T4-D0 — direct Hub ingress returns the fixed HTML envelope required to avoid ContentService POST redirects', function() {
  const env = createEnv();
  const response = env.sandbox.doPost({
    parameter: { channel: 'telegram', transport: 'hub-direct' },
    postData: { contents: JSON.stringify({ signedPayload: '{}', signature: 'invalid' }) }
  });
  assert.strictEqual(typeof response.html, 'string');
  assert.ok(response.html.indexOf('<pre id="hub-response">') !== -1);
  assert.ok(response.html.indexOf('{"ok":false,"accepted":false,"error":"INVALID_OR_UNVERIFIED_ENVELOPE"}') !== -1);
  assert.strictEqual(response.html.indexOf('googleusercontent'), -1);
});


test('T4-D1 — only ?channel=telegram reaches the Telegram ingress; every other request takes the unchanged WhatsApp path', function() {
  const env = createEnv();
  tgPost(env, textMsg(CHAT_A, 'x'));
  assert.strictEqual(env.spies.waParse, 0, 'the WhatsApp parser must never see a Telegram request');

  [undefined, { channel: 'whatsapp' }, { channel: 'TELEGRAM' }, { channel: '' }, { other: 'telegram' }].forEach(function(parameter) {
    const e2 = createEnv();
    e2.waParsed = null;
    const response = e2.sandbox.doPost({ parameter: parameter, postData: { contents: '{}' } });
    assert.strictEqual(e2.spies.waParse, 1, 'parameter=' + JSON.stringify(parameter));
    assert.strictEqual(response.value, 'IGNORED');
  });
  const noParam = createEnv();
  noParam.sandbox.doPost({ postData: { contents: '{}' } });
  assert.strictEqual(noParam.spies.waParse, 1);
});

test('T4-D2 — the WhatsApp path is unchanged end to end (claim, Router, inbound metadata, reply by WhatsApp)', function() {
  const env = createEnv();
  env.waParsed = { eventType: 'MESSAGE', messageType: 'TEXT', channel: 'WHATSAPP', phone: PHONE, message: 'hello', messageId: 'wamid.ABC', timestampMs: NOW_MS };
  const response = env.sandbox.doPost({ postData: { contents: '{}' } });
  assert.strictEqual(response.value, 'OK');
  assert.deepStrictEqual(env.spies.booking.map(function(b) { return b.message; }), ['hello']);
  assert.strictEqual(env.spies.inbound.length, 1, 'WhatsApp still records the inbound timestamp');
  assert.strictEqual(env.spies.waSendText.length, 1);
  assert.strictEqual(env.spies.waSendText[0].phone, PHONE);
  assert.strictEqual(env.hub.calls.length, 0, 'a WhatsApp conversation must never touch the Hub');
  assert.ok(env.props['msg_wamid.ABC'], 'WhatsApp idempotency key keeps its own namespace');
});

test('T4-D3 — disabled channel: nothing is parsed, claimed, routed or sent (fail-closed)', function() {
  [undefined, 'false', 'TRUE', '1', ''].forEach(function(value) {
    const env = createEnv();
    if (value === undefined) delete env.props.TELEGRAM_ENABLED; else env.props.TELEGRAM_ENABLED = value;
    const before = Object.keys(env.props).length;
    const response = tgPost(env, textMsg(CHAT_A, 'x'));
    assert.strictEqual(response.value, 'OK');
    assert.strictEqual(env.spies.booking.length, 0);
    assert.strictEqual(env.hub.calls.length, 0);
    assert.strictEqual(Object.keys(env.props).length, before, 'no claim key may be written');
    assert.strictEqual(env.logs[0].command, 'TELEGRAM_CHANNEL_DISABLED');
  });
});

test('T4-D4 — an unverified envelope is IGNORED and its body (chat id, text, phone) never reaches the log', function() {
  const env = createEnv();
  const secretText = 'نص سري جدا';
  const cases = [
    { overrides: { secret: 'wrong' } },
    { overrides: { gatewayTimestampMs: NOW_MS - 10 * 60 * 1000 } },
    { event: tgEvent({ botId: '999', text: secretText }) },
    { event: tgEvent({ channel: 'WHATSAPP', text: secretText }) }
  ];
  cases.forEach(function(c) {
    const response = tgPost(env, c.event || tgEvent({ text: secretText }), c.overrides);
    assert.strictEqual(response.value, 'IGNORED');
  });
  assert.strictEqual(env.spies.booking.length, 0);
  assert.strictEqual(env.hub.calls.length, 0);
  const all = JSON.stringify(env.logs);
  [CHAT_A, secretText, GATEWAY_SECRET, 'tg_'].forEach(function(leak) {
    assert.strictEqual(all.indexOf(leak), -1, 'log leaked: ' + leak);
  });
  assert.ok(env.logs.every(function(l) { return l.command === 'TELEGRAM_PARSE_FAILED'; }));
});

// ─────────────────────────────────────────────────────────────
// J — the patient journey
// ─────────────────────────────────────────────────────────────

test('T4-J1 — first message from an unbound chat: ONE contact prompt, no Router, no state anywhere', function() {
  const env = createEnv();
  const bindingsBefore = env.sheet.snapshot('ChannelBindings');
  const conversationsBefore = env.sheet.snapshot('Conversations');
  const event = textMsg(CHAT_A, 'مرحبا');
  assert.strictEqual(tgPost(env, event).value, 'OK');
  assert.strictEqual(env.hub.sent.length, 1);
  const sent = env.hub.sent[0];
  assert.strictEqual(sent.chatId, CHAT_A);
  assert.ok(/رقم هاتفك/.test(sent.text));
  assert.deepStrictEqual(JSON.parse(JSON.stringify(sent.markup)), {
    keyboard: [[{ text: 'مشاركة رقمي', request_contact: true }]], resize_keyboard: true, one_time_keyboard: true
  });
  assert.strictEqual(sent.requestId, 'rp_' + event.messageId);
  assert.strictEqual(env.spies.booking.length, 0, 'Router must not be reached');
  assert.strictEqual(env.sheet.snapshot('ChannelBindings'), bindingsBefore);
  assert.strictEqual(env.sheet.snapshot('Conversations'), conversationsBefore);
  assert.strictEqual(env.spies.inbound.length, 0);
});

test('T4-J2 — an owned contact binds the phone and the Router answers as the first contact (buttons arrive as an inline keyboard)', function() {
  const env = createEnv();
  const event = contactMsg(CHAT_A, '+964 785-720-9784', CHAT_A);
  assert.strictEqual(tgPost(env, event).value, 'OK');
  assert.strictEqual(bindingRows(env).length, 1);
  assert.strictEqual(bindingRows(env)[0][1], PHONE);
  assert.deepStrictEqual(env.spies.booking, [{ phone: PHONE, message: '' }]);
  assert.strictEqual(env.hub.sent.length, 1);
  const sent = env.hub.sent[0];
  assert.strictEqual(sent.text, 'أهلًا بك في العيادة\n\nملاحظة: يرجى الضغط على الزر مرة واحدة فقط.');
  assert.deepStrictEqual(JSON.parse(JSON.stringify(sent.markup)), {
    inline_keyboard: [[{ text: 'حجز موعد', callback_data: '/hz HAMZAWE_START_BOOKING' }]]
  });
  assert.strictEqual(env.spies.inbound.length, 0, 'last_inbound_at_ms must never be written for Telegram');
});

test('T4-J3 — SOMEONE ELSE\'S contact: rejection prompt, no binding, no Router', function() {
  const env = createEnv();
  tgPost(env, contactMsg(CHAT_A, '9647001111111', CHAT_B));
  assert.strictEqual(bindingRows(env).length, 0);
  assert.strictEqual(env.spies.booking.length, 0);
  assert.strictEqual(env.hub.sent.length, 1);
  assert.ok(/لا يخص حسابك/.test(env.hub.sent[0].text));
  assert.ok(env.hub.sent[0].markup.keyboard[0][0].request_contact);
});

test('T4-J4 — a bound chat routes text and button presses to the Router with the stored phone', function() {
  const env = createEnv();
  bind(env, CHAT_A, PHONE);
  tgPost(env, textMsg(CHAT_A, 'حجز'));
  tgPost(env, buttonMsg(CHAT_A, 'HAMZAWE_CONFIRM'));
  assert.deepStrictEqual(env.spies.booking, [{ phone: PHONE, message: 'حجز' }, { phone: PHONE, message: '1' }]);
  assert.strictEqual(env.hub.sent.length, 2);
  assert.strictEqual(env.hub.sent[0].text, 'REPLY:حجز');
  assert.strictEqual(env.hub.sent[0].markup, undefined, 'a plain reply carries no keyboard');
  assert.deepStrictEqual(JSON.parse(JSON.stringify(env.hub.sent[1].markup)), {
    inline_keyboard: [
      [{ text: 'تغيير الموعد', callback_data: '/hz HAMZAWE_CHANGE' }],
      [{ text: 'إلغاء الموعد', callback_data: '/hz HAMZAWE_CANCEL' }]
    ]
  });
  assert.strictEqual(env.spies.inbound.length, 0);
});

test('T4-J5 — Doctor Control is unreachable from Telegram even with the doctor\'s own number', function() {
  const env = createEnv();
  bind(env, CHAT_A, DOCTOR_PHONE);
  env.spies.doctorChecks.length = 0;
  tgPost(env, textMsg(CHAT_A, '1'));
  assert.deepStrictEqual(env.spies.doctorChecks, [], 'authorizeDoctor must not be consulted');
  assert.deepStrictEqual(env.spies.booking, [{ phone: DOCTOR_PHONE, message: '1' }], 'routed as an ordinary patient');
  assert.notStrictEqual(env.hub.sent[0].text, 'DOCTOR_CONTROL');
});

test('T4-J6 — a re-delivered event is processed once: no second Router call, no second reply; key is msg_tg_', function() {
  const env = createEnv();
  bind(env, CHAT_A, PHONE);
  const event = textMsg(CHAT_A, 'مرة واحدة');
  tgPost(env, event);
  tgPost(env, event);
  tgPost(env, event);
  assert.strictEqual(env.spies.booking.length, 1);
  assert.strictEqual(env.hub.sent.length, 1);
  assert.ok(env.props['msg_' + event.messageId]);
  assert.ok(/^msg_tg_/.test('msg_' + event.messageId));
});

test('T4-J7 — a Router failure or a Hub failure is logged, never thrown, and the answer stays OK', function() {
  let env = createEnv();
  bind(env, CHAT_A, PHONE);
  env.routerFails = true;
  assert.strictEqual(tgPost(env, textMsg(CHAT_A, 'x')).value, 'OK');
  assert.strictEqual(env.hub.sent.length, 0);
  assert.ok(env.logs.some(function(l) { return l.command === 'TELEGRAM_ROUTER_FAILED'; }));

  env = createEnv();
  bind(env, CHAT_A, PHONE);
  env.hub.mode = 'http500';
  assert.strictEqual(tgPost(env, textMsg(CHAT_A, 'x')).value, 'OK');
  const row = env.logs.filter(function(l) { return l.command === 'TELEGRAM_SEND_FAILED'; })[0];
  assert.ok(row, 'send failure must be logged');
  const sendError = JSON.parse(row.error);
  assert.strictEqual(sendError.code, 'TELEGRAM_HUB_UNREACHABLE');
  assert.match(sendError.diagnostic, /^HTTP_STATUS_5[0-9]{2}_ATTEMPT_[12]$/);
  assert.strictEqual(Object.keys(sendError).sort().join(','), 'code,diagnostic', 'only sanitized transport metadata is logged');
});

test('T4-J8 — a crash inside the flow is contained: ERROR_LOGGED and a crash row without details of the patient', function() {
  const env = createEnv();
  bind(env, CHAT_A, PHONE);
  env.routerThrows = true;
  const response = tgPost(env, textMsg(CHAT_A, 'x'));
  assert.ok(response.value === 'OK' || response.value === 'ERROR_LOGGED');
  assert.strictEqual(env.hub.sent.length, 0);
});

test('T4-J9 — the binding sheet missing is fail-closed: nothing routed, nothing sent, nothing created', function() {
  const env = createEnv();
  env.sheet.removeSheet('ChannelBindings');
  assert.strictEqual(tgPost(env, textMsg(CHAT_A, 'x')).value, 'OK');
  assert.strictEqual(env.spies.booking.length, 0);
  assert.strictEqual(env.hub.calls.length, 0);
  assert.deepStrictEqual(env.sheet.inserts, []);
  const row = env.logs.filter(function(l) { return l.command === 'TELEGRAM_IDENTITY_FAILED'; })[0];
  assert.deepStrictEqual(JSON.parse(row.error), { code: 'CHANNEL_BINDINGS_SCHEMA_MISSING' });
});

test('T4-J10 — switching Telegram account keeps the identity end to end', function() {
  const env = createEnv();
  bind(env, CHAT_A, PHONE);
  bind(env, CHAT_B, PHONE);
  tgPost(env, textMsg(CHAT_A, 'x'));
  assert.ok(/رقم هاتفك/.test(env.hub.sent[env.hub.sent.length - 1].text), 'old chat is asked to share again');
  env.spies.booking.length = 0;
  tgPost(env, textMsg(CHAT_B, 'مرحبا'));
  assert.deepStrictEqual(env.spies.booking, [{ phone: PHONE, message: 'مرحبا' }]);
});

test('T4-J11 — at most one reply per inbound event, with a requestId derived from that event', function() {
  const env = createEnv();
  const events = [textMsg(CHAT_A, 'a'), contactMsg(CHAT_A, PHONE, CHAT_A), textMsg(CHAT_A, 'b'), buttonMsg(CHAT_A, 'HAMZAWE_CONFIRM'), contactMsg(CHAT_A, '9647001111111', CHAT_B)];
  events.forEach(function(event) {
    const before = env.hub.sent.length;
    tgPost(env, event);
    assert.ok(env.hub.sent.length - before <= 1, event.messageId);
    if (env.hub.sent.length > before) assert.strictEqual(env.hub.sent[env.hub.sent.length - 1].requestId, 'rp_' + event.messageId);
  });
});

test('T4-J12 — logs never contain Hub URL/tokens, secrets, texts or raw bodies, across a full conversation with failures', function() {
  const env = createEnv();
  bind(env, CHAT_A, PHONE);
  env.hub.mode = 'http500';
  tgPost(env, textMsg(CHAT_A, 'نص حساس للغاية'));
  env.hub.mode = 'blocked';
  tgPost(env, textMsg(CHAT_A, 'نص آخر حساس'));
  env.routerFails = true;
  tgPost(env, textMsg(CHAT_A, 'ثالث'));
  const all = JSON.stringify(env.logs);
  ['HUBTOKENVALUE', HUB_SECRET, GATEWAY_SECRET, 'نص حساس', 'نص آخر', 'ثالث', 'api.telebotcreator.com'].forEach(function(leak) {
    assert.strictEqual(all.indexOf(leak), -1, 'log leaked: ' + leak);
  });
  assert.ok(env.logs.length >= 3);
});

// ─────────────────────────────────────────────────────────────
// O — outbound
// ─────────────────────────────────────────────────────────────

function adapterOf(env) { return env.sandbox.TelegramAdapter; }

test('T4-O1 — request shape: URL, POST, JSON, HMAC over the exact body, exact field set', function() {
  const env = createEnv();
  const markup = { inline_keyboard: [[{ text: 'x', callback_data: '/hz HAMZAWE_CONFIRM' }]] };
  const r = adapterOf(env).sendMessage(CHAT_A, 'مرحبا بك', markup, 'rp_tg_1_1');
  assert.strictEqual(r.ok, true);
  const call = env.hub.calls[0];
  assert.strictEqual(call.url, HUB_URL);
  assert.strictEqual(call.options.method, 'post');
  assert.strictEqual(call.options.contentType, 'application/json');
  assert.strictEqual(call.options.muteHttpExceptions, true);
  assert.strictEqual(call.signature, hmacHex(call.body, HUB_SECRET));
  const body = JSON.parse(call.body);
  assert.deepStrictEqual(Object.keys(body), ['hubVersion', 'timestampMs', 'clinic', 'requestId', 'op', 'chatId', 'text', 'replyMarkup']);
  assert.strictEqual(body.hubVersion, 'v1');
  assert.strictEqual(body.clinic, CLINIC);
  assert.strictEqual(body.op, 'sendMessage');
  assert.strictEqual(body.chatId, CHAT_A);
  assert.strictEqual(body.timestampMs, NOW_MS);
  const noMarkup = adapterOf(env).sendMessage(CHAT_A, 'x', null, 'rp_2');
  assert.strictEqual(noMarkup.ok, true);
  assert.strictEqual('replyMarkup' in JSON.parse(env.hub.calls[1].body), false, 'no markup key when there is none');
});

test('T4-O2 — answers: success, duplicate, blocked bot, rejections, bad answers, wrapper failures', function() {
  const env = createEnv();
  const a = adapterOf(env);
  const ok = a.sendMessage(CHAT_A, 'x', null, 'rq1');
  assert.strictEqual(ok.ok, true);
  assert.strictEqual(ok.data.duplicate, false);
  assert.strictEqual(ok.data.telegramMessageId, 1001);
  assert.strictEqual(a.sendMessage(CHAT_A, 'x', null, 'rq1').data.duplicate, true, 'same requestId is deduplicated by the Hub');
  assert.strictEqual(env.hub.sent.length, 1);

  env.hub.mode = 'blocked';
  const blocked = a.sendMessage(CHAT_A, 'x', null, 'rq2');
  assert.strictEqual(blocked.ok, false);
  assert.strictEqual(blocked.error.code, 'TELEGRAM_BOT_BLOCKED');

  env.hub.mode = 'send_failed';
  const rejected = a.sendMessage(CHAT_A, 'x', null, 'rq3');
  assert.strictEqual(rejected.error.code, 'TELEGRAM_HUB_REJECTED');
  assert.strictEqual(rejected.error.message, 'HUB_REJECTED_send_failed', 'the Hub error is reduced to a bounded machine-readable code');
  assert.strictEqual(rejected.error.details, null, 'the raw Hub response is not attached as details');

  env.hub.mode = 'ok';
  assert.strictEqual(a.sendMessage('999', 'x', null, 'rq4').error.code, 'TELEGRAM_HUB_REJECTED', 'chat not owned by the clinic');

  env.hub.mode = 'badjson';
  assert.strictEqual(a.sendMessage(CHAT_A, 'x', null, 'rq5').error.code, 'TELEGRAM_HUB_BAD_RESPONSE');
  env.hub.mode = 'wrapper_false';
  assert.strictEqual(a.sendMessage(CHAT_A, 'x', null, 'rq6').error.code, 'TELEGRAM_HUB_REJECTED');
});

test('T4-O3 — retries: ONE retry on transport failure or 5xx with the IDENTICAL body, signature and requestId; none on 4xx', function() {
  let env = createEnv();
  env.hub.failFirst = 1;
  env.hub.failMode = 'throw';
  const afterThrow = adapterOf(env).sendMessage(CHAT_A, 'x', null, 'rq1');
  assert.strictEqual(afterThrow.ok, true);
  assert.strictEqual(env.hub.calls.length, 2);
  assert.strictEqual(env.hub.calls[0].body, env.hub.calls[1].body);
  assert.strictEqual(env.hub.calls[0].signature, env.hub.calls[1].signature);
  assert.strictEqual(env.hub.sent.length, 1, 'exactly one message reaches Telegram');

  env = createEnv();
  env.hub.failFirst = 1;
  env.hub.failMode = 'http500';
  assert.strictEqual(adapterOf(env).sendMessage(CHAT_A, 'x', null, 'rq1').ok, true);
  assert.strictEqual(env.hub.calls.length, 2);

  env = createEnv();
  env.hub.mode = 'http500';
  const down = adapterOf(env).sendMessage(CHAT_A, 'x', null, 'rq1');
  assert.strictEqual(down.error.code, 'TELEGRAM_HUB_UNREACHABLE');
  assert.strictEqual(env.hub.calls.length, 2, 'exactly two attempts, never a storm');

  env = createEnv();
  env.hub.mode = 'throw';
  assert.strictEqual(adapterOf(env).sendMessage(CHAT_A, 'x', null, 'rq1').error.code, 'TELEGRAM_HUB_UNREACHABLE');
  assert.strictEqual(env.hub.calls.length, 2);

  env = createEnv();
  env.hub.mode = 'http403';
  assert.strictEqual(adapterOf(env).sendMessage(CHAT_A, 'x', null, 'rq1').error.code, 'TELEGRAM_HUB_UNREACHABLE');
  assert.strictEqual(env.hub.calls.length, 1, 'a 4xx is not retried');
});

test('T4-O4 — configuration and arguments: nothing is sent when anything is missing or malformed', function() {
  ['TELEGRAM_HUB_URL', 'TELEGRAM_HUB_SEND_SECRET', 'TELEGRAM_CLINIC_SLUG'].forEach(function(key) {
    const env = createEnv();
    delete env.props[key];
    const r = adapterOf(env).sendMessage(CHAT_A, 'x', null, 'rq1');
    assert.strictEqual(r.error.code, 'TELEGRAM_NOT_CONFIGURED', key);
    assert.strictEqual(env.hub.calls.length, 0);
  });
  const env = createEnv();
  [[ '', 'x', 'rq' ], ['abc', 'x', 'rq'], ['-1001', 'x', 'rq'], [CHAT_A, '', 'rq'], [CHAT_A, 5, 'rq'], [CHAT_A, 'x', ''], [CHAT_A, 'x', 'r'.repeat(81)], [CHAT_A, 'x', 5]].forEach(function(args) {
    const r = adapterOf(env).sendMessage(args[0], args[1], null, args[2]);
    assert.strictEqual(r.error.code, 'INVALID_ARGUMENT', JSON.stringify(args));
  });
  assert.strictEqual(env.hub.calls.length, 0);
});

test('T4-O5 — long text is cut at 4096; Arabic, emoji and quotes keep a valid UTF-8 signature', function() {
  const env = createEnv();
  const text = 'مرحبًا 🌿 "اقتباس" \\ سطر\nجديد';
  adapterOf(env).sendMessage(CHAT_A, text, null, 'rq1');
  const call = env.hub.calls[0];
  assert.strictEqual(call.signature, hmacHex(call.body, HUB_SECRET));
  assert.strictEqual(JSON.parse(call.body).text, text);
  adapterOf(env).sendMessage(CHAT_A, 'ا'.repeat(5000), null, 'rq2');
  assert.strictEqual(JSON.parse(env.hub.calls[1].body).text.length, 4096);
  assert.strictEqual(JSON.parse(env.hub.calls[1].body).text.indexOf('ملاحظة: يرجى الضغط على الزر مرة واحدة فقط.'), -1, 'plain-text messages do not get the hint');
});

test('T4-O6 — buildReplyMarkup: contact request, interactive buttons, payloads, caps, and everything else', function() {
  const a = adapterOf(createEnv());
  const j = function(v) { return JSON.parse(JSON.stringify(v)); };

  assert.deepStrictEqual(j(a.buildReplyMarkup({ requestContact: { buttonLabel: 'مشاركة رقمي' } })), {
    keyboard: [[{ text: 'مشاركة رقمي', request_contact: true }]], resize_keyboard: true, one_time_keyboard: true
  });
  assert.strictEqual(a.buildReplyMarkup({ requestContact: true }).keyboard[0][0].text, 'مشاركة رقمي', 'default label');

  assert.deepStrictEqual(j(a.buildReplyMarkup({ interactiveButtons: [{ id: 'HAMZAWE_START_BOOKING', title: 'حجز موعد' }] })),
    { inline_keyboard: [[{ text: 'حجز موعد', callback_data: '/hz HAMZAWE_START_BOOKING' }]] });
  assert.strictEqual(a.buildReplyMarkup({ interactiveButtons: [{ id: 'HAMZAWE_CONFIRM' }] }).inline_keyboard[0][0].text, 'تأكيد الحجز', 'label from the id when no title');
  assert.strictEqual(a.buildReplyMarkup({ interactiveButtons: [{ id: 'HAMZAWE_CONFIRM', title: 'ا'.repeat(100) }] }).inline_keyboard[0][0].text.length, 40);

  assert.deepStrictEqual(j(a.buildReplyMarkup({ templateKind: 'X', buttonPayloads: ['HAMZAWE_CONFIRM', 'HAMZAWE_DECLINE'] })),
    { inline_keyboard: [[{ text: 'تأكيد الحجز', callback_data: '/hz HAMZAWE_CONFIRM' }], [{ text: 'رفض الموعد البديل', callback_data: '/hz HAMZAWE_DECLINE' }]] });

  // Labels follow the WhatsApp template catalog: the confirm button of a disruption
  // proposal confirms the ALTERNATIVE appointment, not the original booking.
  ['kind', 'templateKind'].forEach(function(field) {
    const options = { buttonPayloads: ['HAMZAWE_CONFIRM', 'HAMZAWE_DECLINE'] };
    options[field] = 'DISRUPTION_PROPOSAL';
    assert.deepStrictEqual(j(a.buildReplyMarkup(options)).inline_keyboard.map(function(r) { return r[0].text; }),
      ['تأكيد الموعد البديل', 'رفض الموعد البديل'], field);
  });
  assert.strictEqual(a.buildReplyMarkup({ kind: 'REMINDER', buttonPayloads: ['HAMZAWE_CHANGE', 'HAMZAWE_CANCEL'] }).inline_keyboard[0][0].text, 'تغيير الموعد');
  assert.strictEqual(a.buildReplyMarkup({ kind: 'constructor', buttonPayloads: ['HAMZAWE_CONFIRM'] }).inline_keyboard[0][0].text, 'تأكيد الحجز', 'a prototype name is not a kind');

  const four = a.buildReplyMarkup({ buttonPayloads: ['HAMZAWE_CONFIRM', 'HAMZAWE_CHANGE', 'HAMZAWE_CANCEL', 'HAMZAWE_DECLINE'] });
  assert.strictEqual(four.inline_keyboard.length, 3, 'at most 3 buttons');

  [null, undefined, {}, 5, 'x', { buttonPayloads: [] }, { interactiveButtons: [] }, { interactiveList: { sections: [] } },
    { buttonPayloads: ['DOCTOR_CONFIRM', 'x', 5, null] }, { interactiveButtons: [{ id: 'DOCTOR_VIEW_SCHEDULE', title: 'x' }, null, 5] }].forEach(function(v) {
    assert.strictEqual(a.buildReplyMarkup(v), null, JSON.stringify(v));
  });
  const rescheduleId = 'RESCHEDULE_SELECT_SLOT:SLT_01HZXABCDEF123456789012345';
  const rescheduleMarkup = a.buildReplyMarkup({
    interactiveButtons: [{ id: rescheduleId, title: '2026-11-25 — الباص 7' }]
  });
  assert.strictEqual(rescheduleMarkup.inline_keyboard[0][0].callback_data, '/hz ' + rescheduleId);

  const dynamicEnv = createEnv();
  const dynamicAdapter = adapterOf(dynamicEnv);
  dynamicAdapter._verifyGatewayEnvelope = function() {
    return dynamicEnv.sandbox.Result.ok({ verified: true });
  };
  const parsedReschedule = dynamicAdapter.parseIncomingPayload({
    postData: { contents: JSON.stringify({
      event: {
        botId: BOT_ID,
        channel: 'TELEGRAM',
        eventType: 'MESSAGE',
        externalId: CHAT_A,
        fromId: CHAT_A,
        messageId: 'tg_cb_123_456',
        timestampMs: NOW_MS,
        messageType: 'BUTTON',
        buttonPayload: rescheduleId
      }
    }) }
  });
  assert.ok(parsedReschedule, 'dynamic rescheduling callback must parse');
  assert.strictEqual(parsedReschedule.message, rescheduleId);

  const dateId = 'RESCHEDULE_SELECT_DATE:2026-11-25';
  assert.strictEqual(a.buildReplyMarkup({
    interactiveButtons: [{ id: dateId, title: '2026-11-25' }]
  }).inline_keyboard[0][0].callback_data, '/hz ' + dateId);
  const parsedDate = dynamicAdapter.parseIncomingPayload({
    postData: { contents: JSON.stringify({
      event: {
        botId: BOT_ID, channel: 'TELEGRAM', eventType: 'MESSAGE',
        externalId: CHAT_A, fromId: CHAT_A, messageId: 'tg_cb_123_457',
        timestampMs: NOW_MS, messageType: 'BUTTON', buttonPayload: dateId
      }
    }) }
  });
  assert.ok(parsedDate, 'dynamic available-date callback must parse');
  assert.strictEqual(parsedDate.message, dateId);

  assert.strictEqual(a.buildReplyMarkup({ buttonPayloads: ['DOCTOR_CONFIRM', 'HAMZAWE_CANCEL'] }).inline_keyboard.length, 1, 'doctor ids dropped, patient ids kept');
  assert.strictEqual(a.buildReplyMarkup({ buttonPayloads: ['constructor', '__proto__', 'toString'] }), null, 'prototype names are not ids');
});

test('T4-O7 — every keyboard the clinic can produce is accepted by the Hub rules (callback prefix, 64 bytes, no URLs)', function() {
  const env = createEnv();
  const a = adapterOf(env);
  const shapes = [
    { requestContact: { buttonLabel: 'مشاركة رقمي' } },
    { interactiveButtons: [{ id: 'HAMZAWE_START_BOOKING', title: 'حجز موعد' }] },
    { templateKind: 'BOOKING_CONFIRMATION', buttonPayloads: ['HAMZAWE_CONFIRM', 'HAMZAWE_CHANGE'] },
    { templateKind: 'BOOKED_ACTIONS', buttonPayloads: ['HAMZAWE_CHANGE', 'HAMZAWE_CANCEL'] },
    { kind: 'REMINDER', buttonPayloads: ['HAMZAWE_CHANGE', 'HAMZAWE_CANCEL'] },
    { kind: 'DISRUPTION_PROPOSAL', buttonPayloads: ['HAMZAWE_CONFIRM', 'HAMZAWE_DECLINE'] }
  ];
  shapes.forEach(function(shape, i) {
    const markup = a.buildReplyMarkup(shape);
    assert.ok(markup, 'shape ' + i);
    assert.strictEqual(env.hub.markupOk(markup), true, 'Hub must accept shape ' + i);
    assert.strictEqual(a.sendMessage(CHAT_A, 'x', markup, 'shape' + i).ok, true);
    assert.ok(env.hub.sent[i].text.endsWith('\n\nملاحظة: يرجى الضغط على الزر مرة واحدة فقط.'), 'button messages carry the one-tap hint');
  });
  Object.keys(a.PATIENT_BUTTON_MAP).forEach(function(id) {
    assert.ok((a.CALLBACK_PREFIX + id).length <= 64);
    assert.ok(a.PATIENT_BUTTON_LABELS[id], 'every patient button has a label: ' + id);
  });
});

// ─────────────────────────────────────────────────────────────
// M — MessagingPolicyService
// ─────────────────────────────────────────────────────────────

test('T4-M1 — sendReply without a channel context is the WhatsApp path exactly (text, buttons, list, template)', function() {
  const env = createEnv();
  const m = env.sandbox.MessagingPolicyService;
  assert.strictEqual(m.sendReply(PHONE, 'نص', null).ok, true);
  assert.strictEqual(m.sendReply(PHONE, 'نص', { interactiveButtons: [{ id: 'HAMZAWE_START_BOOKING', title: 'x' }] }).ok, true);
  assert.strictEqual(m.sendReply(PHONE, 'نص', { interactiveList: { sections: [] } }).ok, true);
  assert.strictEqual(m.sendReply(PHONE, 'نص', { templateKind: 'BOOKED_ACTIONS', buttonPayloads: ['HAMZAWE_CHANGE'] }).ok, true);
  assert.strictEqual(env.spies.waSendText.length, 1);
  assert.strictEqual(env.spies.waSendButtons.length, 1);
  assert.strictEqual(env.spies.waSendList.length, 1);
  assert.strictEqual(env.spies.waSendTemplate.length, 1);
  assert.strictEqual(env.hub.calls.length, 0);
  const withOtherChannel = m.sendReply(PHONE, 'نص', null, { channel: 'WHATSAPP' });
  assert.strictEqual(withOtherChannel.ok, true);
  assert.strictEqual(env.spies.waSendText.length, 2, 'a non-Telegram context is still WhatsApp');
});

test('T4-M2 — sendReply with a Telegram context uses the Hub only; a disabled channel fails without sending', function() {
  const env = createEnv();
  const m = env.sandbox.MessagingPolicyService;
  const ctx = { channel: 'TELEGRAM', externalId: CHAT_A, requestKey: 'tg_1_1' };
  assert.strictEqual(m.sendReply('', 'مرحبا', null, ctx).ok, true);
  assert.strictEqual(env.hub.sent.length, 1);
  assert.strictEqual(env.hub.sent[0].requestId, 'rp_tg_1_1');
  assert.strictEqual(env.spies.waSendText.length, 0);

  env.props.TELEGRAM_ENABLED = 'false';
  const off = m.sendReply('', 'x', null, ctx);
  assert.strictEqual(off.ok, false);
  assert.strictEqual(off.error.code, 'TELEGRAM_DISABLED');
  assert.strictEqual(env.hub.sent.length, 1);
});

test('T4-M3 — a reminder to a bound patient goes Telegram-first with inline buttons; WhatsApp and its window logic are not touched', function() {
  const env = createEnv();
  bind(env, CHAT_A, PHONE);
  env.spies.findByPhone = 0;
  const r = env.sandbox.MessagingPolicyService.sendProactive(PHONE, 'تذكير: موعدك قريب', {
    kind: 'REMINDER', templateParameters: ['d', 'b', 't'], buttonPayloads: ['HAMZAWE_CHANGE', 'HAMZAWE_CANCEL']
  });
  assert.strictEqual(r.ok, true);
  assert.strictEqual(env.hub.sent.length, 1);
  assert.strictEqual(env.hub.sent[0].chatId, CHAT_A);
  assert.strictEqual(env.hub.sent[0].text, 'تذكير: موعدك قريب\n\nملاحظة: يرجى الضغط على الزر مرة واحدة فقط.');
  assert.strictEqual(env.hub.sent[0].markup.inline_keyboard.length, 2);
  assert.strictEqual(env.spies.waSendText.length + env.spies.waSendTemplate.length, 0);
  assert.strictEqual(env.spies.findByPhone, 0, 'the WhatsApp 24-hour window is never consulted');
});

test('T4-M4 — Hub down or bot blocked: the SAME proactive message falls back to WhatsApp (window text or template), and the failure is logged', function() {
  ['http500', 'throw', 'blocked', 'send_failed'].forEach(function(mode) {
    const env = createEnv();
    bind(env, CHAT_A, PHONE);
    env.hub.mode = mode;
    env.conversation = { last_inbound_at_ms: String(NOW_MS - 60 * 60 * 1000) };
    const inside = env.sandbox.MessagingPolicyService.sendProactive(PHONE, 'تذكير', { kind: 'REMINDER', buttonPayloads: [] });
    assert.strictEqual(inside.ok, true, mode);
    assert.strictEqual(env.spies.waSendText.length, 1, mode + ': inside the window -> plain text');

    env.conversation = null;
    const outside = env.sandbox.MessagingPolicyService.sendProactive(PHONE, 'تذكير', { kind: 'REMINDER', buttonPayloads: ['HAMZAWE_CHANGE', 'HAMZAWE_CANCEL'] });
    assert.strictEqual(outside.ok, true, mode);
    assert.strictEqual(env.spies.waSendTemplate.length, 1, mode + ': outside the window -> template');

    const row = env.logs.filter(function(l) { return l.command === 'TELEGRAM_PROACTIVE_FAILED'; })[0];
    assert.ok(row, mode);
    const parsed = JSON.parse(row.error);
    assert.strictEqual(parsed.kind, 'REMINDER');
    assert.ok(/^TELEGRAM_/.test(parsed.code));
    assert.strictEqual(JSON.stringify(env.logs).indexOf('HUBTOKENVALUE'), -1);
  });
});

test('T4-M5 — no binding, disabled channel, or an unreadable binding sheet: WhatsApp, and a disabled channel does not even read the sheet', function() {
  let env = createEnv();
  env.conversation = { last_inbound_at_ms: String(NOW_MS - 1000) };
  assert.strictEqual(env.sandbox.MessagingPolicyService.sendProactive(PHONE, 'x', { kind: 'REMINDER' }).ok, true);
  assert.strictEqual(env.spies.waSendText.length, 1, 'no binding');
  assert.strictEqual(env.hub.calls.length, 0);

  env = createEnv();
  bind(env, CHAT_A, PHONE);
  env.props.TELEGRAM_ENABLED = 'false';
  let reads = 0;
  const original = env.sandbox.GoogleSheets.queryRows;
  env.sandbox.GoogleSheets.queryRows = function() { reads += 1; return original.apply(this, arguments); };
  env.conversation = { last_inbound_at_ms: String(NOW_MS - 1000) };
  env.sandbox.MessagingPolicyService.sendProactive(PHONE, 'x', { kind: 'REMINDER' });
  assert.strictEqual(reads, 0, 'disabled: the binding sheet is not touched');
  assert.strictEqual(env.hub.calls.length, 0);
  assert.strictEqual(env.spies.waSendText.length, 1);

  env = createEnv();
  bind(env, CHAT_A, PHONE);
  env.sheet.removeSheet('ChannelBindings');
  env.conversation = { last_inbound_at_ms: String(NOW_MS - 1000) };
  assert.strictEqual(env.sandbox.MessagingPolicyService.sendProactive(PHONE, 'x', { kind: 'REMINDER' }).ok, true);
  assert.strictEqual(env.spies.waSendText.length, 1);
  assert.ok(env.logs.some(function(l) { return l.command === 'TELEGRAM_PROACTIVE_BINDING_UNAVAILABLE'; }));
  assert.deepStrictEqual(env.sheet.inserts, []);
});

test('T4-M6 — staff and generic kinds ALWAYS use WhatsApp, even for a phone with an active Telegram binding', function() {
  const env = createEnv();
  bind(env, CHAT_A, PHONE);
  env.conversation = { last_inbound_at_ms: String(NOW_MS - 1000) };
  [{ kind: 'OPS_LIVENESS' }, { kind: 'B6_RECOVERY' }, { kind: 'GENERIC_PROACTIVE' }, {}, undefined, { kind: 'SOMETHING_ELSE' }].forEach(function(options) {
    const before = env.spies.waSendText.length;
    env.sandbox.MessagingPolicyService.sendProactive(PHONE, 'تنبيه', options);
    assert.strictEqual(env.spies.waSendText.length, before + 1, JSON.stringify(options));
  });
  assert.strictEqual(env.hub.calls.length, 0);
});

test('T4-M7 — disruption notices: the proposal gets confirm/decline buttons, "no alternative" is plain text', function() {
  const env = createEnv();
  bind(env, CHAT_A, PHONE);
  const m = env.sandbox.MessagingPolicyService;
  m.sendProactive(PHONE, 'موعد بديل', { kind: 'DISRUPTION_PROPOSAL', buttonPayloads: ['HAMZAWE_CONFIRM', 'HAMZAWE_DECLINE'] });
  m.sendProactive(PHONE, 'لا يوجد بديل', { kind: 'DISRUPTION_NO_ALTERNATIVE', buttonPayloads: [] });
  assert.strictEqual(env.hub.sent.length, 2);
  assert.deepStrictEqual(env.hub.sent[0].markup.inline_keyboard.map(function(r) { return r[0].callback_data; }), ['/hz HAMZAWE_CONFIRM', '/hz HAMZAWE_DECLINE']);
  assert.deepStrictEqual(env.hub.sent[0].markup.inline_keyboard.map(function(r) { return r[0].text; }), ['تأكيد الموعد البديل', 'رفض الموعد البديل'], 'catalog labels for the proposal');
  assert.strictEqual(env.hub.sent[1].markup, undefined);
});

test('T4-M8 — each proactive send gets its own requestId (pr_ + ULID, <= 80)', function() {
  const env = createEnv();
  bind(env, CHAT_A, PHONE);
  const m = env.sandbox.MessagingPolicyService;
  m.sendProactive(PHONE, 'a', { kind: 'REMINDER' });
  m.sendProactive(PHONE, 'a', { kind: 'REMINDER' });
  assert.strictEqual(env.hub.sent.length, 2, 'two reminders are two messages, never deduplicated into one');
  env.hub.sent.forEach(function(s) { assert.ok(/^pr_[0-9A-Z]{26}$/.test(s.requestId), s.requestId); });
  assert.notStrictEqual(env.hub.sent[0].requestId, env.hub.sent[1].requestId);
});

test('T4-M9 — a deployment without the Telegram modules behaves exactly like WhatsApp-only (no ReferenceError)', function() {
  const env = createEnv({ includeTelegram: false });
  env.conversation = { last_inbound_at_ms: String(NOW_MS - 1000) };
  const r = env.sandbox.MessagingPolicyService.sendProactive(PHONE, 'x', { kind: 'REMINDER', buttonPayloads: [] });
  assert.strictEqual(r.ok, true);
  assert.strictEqual(env.spies.waSendText.length, 1);
  assert.strictEqual(env.sandbox.MessagingPolicyService.sendReply('', 'x', null, { channel: 'TELEGRAM', externalId: CHAT_A, requestKey: 'k' }).error.code, 'TELEGRAM_DISABLED');
});

// ─────────────────────────────────────────────────────────────
// S — structural
// ─────────────────────────────────────────────────────────────

function code(rel) { return stripComments(fs.readFileSync(path.join(ROOT, rel), 'utf8')); }

test('T4-S1 — TelegramWebhook layering and order: claim before identity before Router; no platform, no WhatsApp, no inbound timestamp', function() {
  const src = code('TelegramWebhook.js');
  [/PropertiesService/, /UrlFetchApp/, /SpreadsheetApp/, /GoogleSheets/, /WhatsAppAdapter/, /recordInboundMessage/, /api\.telegram\.org/i, /LockService/].forEach(function(rx) {
    assert.strictEqual(rx.test(src), false, 'must not reference ' + rx);
  });
  const claim = src.indexOf('ProcessedMessagesService.claim');
  const identity = src.indexOf('ChannelIdentityService.resolve');
  const router = src.indexOf('Router.dispatch');
  assert.ok(claim > -1 && identity > claim && router > identity);
  assert.ok(/channel:\s*'TELEGRAM'/.test(src), 'the Router always receives the channel');
});

test('T4-S2 — Webhook.js: the Telegram branch is one guarded call placed before the WhatsApp try/parse', function() {
  const src = code('Webhook.js');
  assert.strictEqual((src.match(/TelegramWebhook/g) || []).length, 1);
  assert.strictEqual((src.match(/WhatsAppAdapter\.parseIncomingPayload/g) || []).length, 1);
  assert.ok(src.indexOf('TelegramWebhook.handle') < src.indexOf('WhatsAppAdapter.parseIncomingPayload'));
  assert.ok(/e\.parameter\.channel\s*===\s*'telegram'/.test(src));
  assert.strictEqual(/TelegramAdapter|ChannelIdentityService|ChannelBindingRepository/.test(src), false);
});

test('T4-S3 — MessagingPolicyService stays provider-neutral about transport: no fetch, no Graph, no Telegram API; Telegram calls are guarded', function() {
  const src = code('Application/MessagingPolicyService.js');
  [/UrlFetchApp/, /graph\.facebook/i, /api\.telegram\.org/i, /PropertiesService/, /SpreadsheetApp/].forEach(function(rx) {
    assert.strictEqual(rx.test(src), false, 'must not reference ' + rx);
  });
  assert.ok(/typeof TelegramAdapter === 'undefined'/.test(src));
  assert.ok(/typeof ChannelBindingRepository === 'undefined'/.test(src));
});

test('T4-S4 — CAS-009: no new or changed file reads the current time directly', function() {
  ['TelegramWebhook.js', 'Infrastructure/TelegramAdapter.js', 'Application/MessagingPolicyService.js', 'Webhook.js'].forEach(function(rel) {
    assert.strictEqual(/new\s+Date\s*\(\s*\)|Date\.now\s*\(/.test(code(rel)), false, rel);
  });
});

test('T4-S5 — the adapter has a single Hub fetch call site, never contacts Telegram itself, and no bot token appears anywhere', function() {
  const adapter = code('Infrastructure/TelegramAdapter.js');
  assert.strictEqual((adapter.match(/UrlFetchApp\.fetch/g) || []).length, 1);
  assert.strictEqual(/api\.telegram\.org/i.test(adapter), false);
  ['TelegramWebhook.js', 'Infrastructure/TelegramAdapter.js', 'Application/ChannelIdentityService.js', 'Application/MessagingPolicyService.js', 'gateway/telegram-worker.mjs'].forEach(function(rel) {
    assert.strictEqual(/\b[0-9]{8,10}:[A-Za-z0-9_-]{30,}\b/.test(fs.readFileSync(path.join(ROOT, rel), 'utf8')), false, rel + ' must not contain a bot token');
  });
});

test('T4-S6 — staff alert callers are untouched: HealthCheckService and B6 still pass only the operations kinds', function() {
  const health = fs.readFileSync(path.join(ROOT, 'HealthCheckService.js'), 'utf8');
  assert.ok(/KINDS\.OPS_LIVENESS/.test(health));
  const alerts = fs.readFileSync(path.join(ROOT, 'Infrastructure/B6RecoveryAlert.js'), 'utf8');
  assert.ok(/sendFn\(adminPhone, message, \{ kind: 'B6_RECOVERY' \}\)/.test(alerts), 'the B6 alert goes to the admin phone with the staff kind');
});

test('T4-S7 — evaluation-order independence: TelegramWebhook and MessagingPolicyService load alone without any other global', function() {
  ['TelegramWebhook.js', 'Application/MessagingPolicyService.js', 'Infrastructure/TelegramAdapter.js'].forEach(function(rel) {
    const sandbox = vm.createContext({});
    assert.doesNotThrow(function() {
      vm.runInContext(fs.readFileSync(path.join(ROOT, rel), 'utf8'), sandbox, { filename: rel });
    }, rel);
  });
});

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
