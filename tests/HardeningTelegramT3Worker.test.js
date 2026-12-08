'use strict';

/**
 * Telegram native Worker contract tests.
 * Uses the real Worker and real Apps Script TelegramAdapter; only network
 * boundaries (Google Apps Script and Telegram Bot API) are controlled fakes.
 */
const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { pathToFileURL } = require('url');

const ROOT = path.resolve(__dirname, '..');
const ENV = {
  TELEGRAM_BOT_TOKEN: '8962342427:ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789abcdefghi',
  TELEGRAM_WEBHOOK_SECRET: 'webhook_secret_123',
  TELEGRAM_GATEWAY_SECRET: 'gateway-secret',
  TELEGRAM_OUTBOUND_SECRET: 'outbound-secret',
  HAMZAWE_WEBHOOK_URL: 'https://script.google.com/macros/s/ABC123/exec',
  TELEGRAM_EXPECTED_BOT_ID: '8962342427',
  HUB_TO_CLINIC_SECRET: 'hub-inbound-secret',
  TELEGRAM_CLINIC_SLUG: 'clinicb',
  TELEGRAM_HUB_SEND_WEBHOOK_URL: 'https://tbc.example/webhook/hub_send',
  TELEGRAM_HUB_SEND_SECRET: 'hub-send-secret'
};
const CHAT = '1222367779';
const PHONE = '+964 785-720-9784';

function hmacHex(data, key) {
  return crypto.createHmac('sha256', key).update(data).digest('hex');
}
function request(pathname, body, headers) {
  return new Request('https://telegram-worker.example' + pathname, {
    method: 'POST',
    headers: Object.assign({ 'Content-Type': 'application/json' }, headers || {}),
    body: typeof body === 'string' ? body : JSON.stringify(body)
  });
}
function createAdapter() {
  const props = {
    TELEGRAM_GATEWAY_SECRET: ENV.TELEGRAM_GATEWAY_SECRET,
    TELEGRAM_EXPECTED_BOT_ID: ENV.TELEGRAM_EXPECTED_BOT_ID
  };
  const sandbox = vm.createContext({ console });
  sandbox.Clock = { now: () => new Date() };
  sandbox.PropertiesService = { getScriptProperties: () => ({ getProperty: key => props[key] }) };
  sandbox.Utilities = {
    Charset: { UTF_8: 'UTF-8' },
    computeHmacSha256Signature: (data, key) =>
      Array.from(crypto.createHmac('sha256', key).update(data, 'utf8').digest()).map(b => b > 127 ? b - 256 : b)
  };
  for (const [file, name] of [
    ['Result.js', 'Result'],
    ['Domain/PatientInteractiveIntentMap.js', 'PatientInteractiveIntentMap'],
    ['Infrastructure/TelegramAdapter.js', 'TelegramAdapter']
  ]) {
    vm.runInContext(fs.readFileSync(path.join(ROOT, file), 'utf8') + '\nthis.' + name + ' = ' + name + ';', sandbox, { filename: file });
  }
  return sandbox.TelegramAdapter;
}

const tests = [];
function test(name, fn) { tests.push({ name, fn }); }
let worker;
let adapter;
const originalFetch = globalThis.fetch;

test('T3-C1 — required config and token format are validated without exposing values', async function() {
  assert.deepStrictEqual(worker.REQUIRED_KEYS.slice().sort(), [
    'TELEGRAM_BOT_TOKEN', 'TELEGRAM_WEBHOOK_SECRET', 'TELEGRAM_GATEWAY_SECRET',
    'TELEGRAM_OUTBOUND_SECRET', 'HAMZAWE_WEBHOOK_URL', 'TELEGRAM_EXPECTED_BOT_ID'
  ].sort());
  assert.deepStrictEqual(worker.HUB_REQUIRED_KEYS.slice().sort(), [
    'HUB_TO_CLINIC_SECRET', 'TELEGRAM_GATEWAY_SECRET', 'HAMZAWE_WEBHOOK_URL',
    'TELEGRAM_EXPECTED_BOT_ID', 'TELEGRAM_CLINIC_SLUG'
  ].sort());
  assert.deepStrictEqual(worker.HUB_SEND_REQUIRED_KEYS.slice().sort(), [
    'TELEGRAM_HUB_SEND_WEBHOOK_URL', 'TELEGRAM_HUB_SEND_SECRET', 'TELEGRAM_CLINIC_SLUG'
  ].sort());
  assert.strictEqual(worker.validBotToken(ENV.TELEGRAM_BOT_TOKEN, '8962342427'), true);
  assert.strictEqual(worker.validBotToken('token-without-bot-id', '8962342427'), false);
  assert.strictEqual(worker.validBotToken('12345:abcdefghijklmnopqrstuvwxyz', '8962342427'), false);
  const res = await worker.default.fetch(new Request('https://telegram-worker.example/healthz'), ENV);
  assert.strictEqual(res.status, 200);
  const body = await res.json();
  assert.strictEqual(body.ok, true);
  assert.strictEqual(JSON.stringify(body).includes(ENV.TELEGRAM_BOT_TOKEN), false);
});

test('T3-I1 — wrong Telegram webhook secret is rejected before parsing or forwarding', async function() {
  let calls = 0;
  globalThis.fetch = async () => { calls++; return new Response('OK'); };
  const res = await worker.default.fetch(request('/telegram/webhook', { update_id: 1 }, {
    'X-Telegram-Bot-Api-Secret-Token': 'wrong'
  }), ENV);
  assert.strictEqual(res.status, 401);
  assert.strictEqual(calls, 0);
});

test('T3-I2 — private text update is normalized, signed and POSTed to Apps Script', async function() {
  const calls = [];
  globalThis.fetch = async (url, init) => {
    calls.push({ url: String(url), init });
    if (init.method === 'POST') return new Response('', { status: 302, headers: { Location: 'https://script.googleusercontent.com/macros/echo?user_content_key=one-time' } });
    return new Response('OK', { status: 200 });
  };
  const update = {
    update_id: 1001,
    message: { message_id: 91, date: 1794700000, chat: { id: Number(CHAT), type: 'private' }, from: { id: Number(CHAT) }, text: 'مرحبا 🌿' }
  };
  const res = await worker.default.fetch(request('/telegram/webhook', update, {
    'X-Telegram-Bot-Api-Secret-Token': ENV.TELEGRAM_WEBHOOK_SECRET
  }), ENV);
  assert.strictEqual(res.status, 200);
  assert.deepStrictEqual(await res.json(), { ok: true, accepted: true, appsScriptAck: 'OK' });
  assert.strictEqual(calls.length, 2);
  assert.strictEqual(calls[0].init.method, 'POST');
  assert.ok(calls[0].url.includes('channel=telegram'));
  assert.strictEqual(calls[1].init.method, 'GET', 'ContentService redirect is followed as GET, not a second POST');
  const envelope = JSON.parse(calls[0].init.body);
  assert.strictEqual(envelope.event.messageId, 'tg_1001');
  assert.strictEqual(envelope.event.text, 'مرحبا 🌿');
  assert.strictEqual(envelope.signature, hmacHex(JSON.stringify(envelope.event), ENV.TELEGRAM_GATEWAY_SECRET));
  const parsed = adapter.parseIncomingPayload({ postData: { contents: calls[0].init.body } });
  assert.ok(parsed);
  assert.strictEqual(parsed.message, 'مرحبا 🌿');
  assert.strictEqual(parsed.externalId, CHAT);
});

test('T3-I3 — contact ownership metadata survives the native Telegram Update', async function() {
  const normalized = worker.normalizeTelegramUpdate({
    update_id: 1002,
    message: { message_id: 92, date: 1794700000, chat: { id: Number(CHAT), type: 'private' }, from: { id: Number(CHAT) },
      contact: { phone_number: PHONE, user_id: Number(CHAT) } }
  }, Date.now(), ENV);
  assert.strictEqual(normalized.ok, true);
  assert.strictEqual(normalized.event.messageType, 'CONTACT');
  assert.strictEqual(normalized.event.contact.phone, PHONE);
  assert.strictEqual(normalized.event.contact.userId, CHAT);
});

test('T3-I4 — callback_query is normalized to the existing patient button contract and acknowledged', async function() {
  const calls = [];
  globalThis.fetch = async (url, init) => {
    calls.push({ url: String(url), init });
    if (String(url).includes('script.google.com')) {
      return new Response('', { status: 302, headers: { Location: 'https://script.googleusercontent.com/macros/echo?key=abc' } });
    }
    if (String(url).includes('script.googleusercontent.com')) return new Response('OK');
    return new Response(JSON.stringify({ ok: true, result: true }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  };
  const update = {
    update_id: 1003,
    callback_query: {
      id: 'callback_abc_123',
      from: { id: Number(CHAT) },
      message: { message_id: 91, date: 1794600000, chat: { id: Number(CHAT), type: 'private' } },
      data: '/hz HAMZAWE_CONFIRM'
    }
  };
  const res = await worker.default.fetch(request('/telegram/webhook', update, {
    'X-Telegram-Bot-Api-Secret-Token': ENV.TELEGRAM_WEBHOOK_SECRET
  }), ENV);
  assert.strictEqual(res.status, 200);
  const envelope = JSON.parse(calls[0].init.body);
  const parsed = adapter.parseIncomingPayload({ postData: { contents: calls[0].init.body } });
  assert.ok(parsed);
  assert.strictEqual(parsed.messageType, 'BUTTON');
  assert.strictEqual(parsed.message, '1');
  assert.strictEqual(parsed.messageId, 'tg_1003');
  assert.ok(calls.some(c => c.url.includes('/answerCallbackQuery')));
  assert.strictEqual(envelope.event.buttonPayload, 'HAMZAWE_CONFIRM');
});

test('T3-I5 — unsupported update types are acknowledged but never forwarded', async function() {
  let calls = 0;
  globalThis.fetch = async () => { calls++; return new Response('OK'); };
  const res = await worker.default.fetch(request('/telegram/webhook', { update_id: 1004, edited_message: {} }, {
    'X-Telegram-Bot-Api-Secret-Token': ENV.TELEGRAM_WEBHOOK_SECRET
  }), ENV);
  assert.strictEqual(res.status, 200);
  assert.strictEqual((await res.json()).accepted, false);
  assert.strictEqual(calls, 0);
});

test('T3-I6 — group chats and callbacks outside the HAMZAWE callback namespace are ignored', function() {
  const group = worker.normalizeTelegramUpdate({
    update_id: 1005,
    message: { message_id: 1, date: 1, chat: { id: -100123, type: 'supergroup' }, from: { id: Number(CHAT) }, text: 'x' }
  }, Date.now(), ENV);
  assert.strictEqual(group.ignored, 'NOT_PRIVATE_MESSAGE');
  const other = worker.normalizeTelegramUpdate({
    update_id: 1006,
    callback_query: { id: 'cb_1', from: { id: Number(CHAT) }, message: { chat: { id: Number(CHAT), type: 'private' } }, data: 'OTHER' }
  }, Date.now(), ENV);
  assert.strictEqual(other.ignored, 'CALLBACK_NOT_FOR_CLINIC');
});

test('T3-O1 — signed outbound request calls Telegram sendMessage and returns only a safe result', async function() {
  let captured;
  globalThis.fetch = async (url, init) => {
    captured = { url: String(url), init };
    return new Response(JSON.stringify({ ok: true, result: { message_id: 501 } }), { status: 200 });
  };
  const payload = { timestampMs: Date.now(), requestId: 'rp_tg_1', op: 'sendMessage', chatId: CHAT,
    text: 'مرحبا', replyMarkup: { inline_keyboard: [[{ text: 'إعادة بدء الحجز', callback_data: '/hz HAMZAWE_RECOVER_BOOKING' }]] } };
  const raw = JSON.stringify(payload);
  const res = await worker.default.fetch(request('/send', raw, { 'X-Hamzawe-Signature': hmacHex(raw, ENV.TELEGRAM_OUTBOUND_SECRET) }), ENV);
  assert.strictEqual(res.status, 200);
  assert.deepStrictEqual(await res.json(), { ok: true, telegramMessageId: 501 });
  assert.ok(captured.url.includes('/bot' + ENV.TELEGRAM_BOT_TOKEN + '/sendMessage'));
  assert.strictEqual(JSON.parse(captured.init.body).chat_id, CHAT);
});

test('T3-O2 — unsigned outbound requests and unsafe reply markup are rejected', async function() {
  let calls = 0;
  globalThis.fetch = async () => { calls++; return new Response('{}'); };
  const payload = { timestampMs: Date.now(), requestId: 'r1', op: 'sendMessage', chatId: CHAT, text: 'x' };
  const unsigned = await worker.default.fetch(request('/send', payload), ENV);
  assert.strictEqual(unsigned.status, 401);
  const bad = Object.assign({}, payload, { replyMarkup: { inline_keyboard: [[{ text: 'x', url: 'https://evil.example' }]] } });
  const raw = JSON.stringify(bad);
  const invalid = await worker.default.fetch(request('/send', raw, { 'X-Hamzawe-Signature': hmacHex(raw, ENV.TELEGRAM_OUTBOUND_SECRET) }), ENV);
  assert.strictEqual(invalid.status, 400);
  assert.strictEqual(calls, 0);
});

test('T3-R1 — Apps Script redirects are host-validated and never re-POSTed', async function() {
  const calls = [];
  globalThis.fetch = async (url, init) => {
    calls.push({ url: String(url), init });
    return new Response('', { status: 302, headers: { Location: 'https://attacker.example/steal' } });
  };
  await assert.rejects(() => worker.fetchAppsScript(ENV.HAMZAWE_WEBHOOK_URL + '?channel=telegram', {}), /redirect host/);
  assert.strictEqual(calls.length, 1);
  assert.strictEqual(calls[0].init.method, 'POST');
});


test('T3-H1 — signed Hub message becomes the existing Apps Script gateway envelope', async function() {
  const calls = [];
  globalThis.fetch = async (url, init) => {
    calls.push({ url: String(url), init });
    if (init.method === 'POST') return new Response('', { status: 302, headers: { Location: 'https://script.googleusercontent.com/macros/echo?key=hub' } });
    return new Response('OK', { status: 200 });
  };
  const payload = {
    hubVersion: 'v1', timestampMs: Date.now(), clinic: ENV.TELEGRAM_CLINIC_SLUG,
    update: { kind: 'message', chatId: CHAT, fromId: CHAT, messageId: 'tg_' + CHAT + '_91',
      dateS: Math.floor(Date.now() / 1000), text: 'مرحبا من Hub' }
  };
  const raw = JSON.stringify(payload);
  const signature = hmacHex(raw, ENV.HUB_TO_CLINIC_SECRET);
  const response = await worker.default.fetch(request('/hub', raw, { 'X-Hub-Signature': signature }), ENV);
  assert.strictEqual(response.status, 200);
  assert.strictEqual((await response.json()).forwarded, true);
  assert.strictEqual(calls.length, 2);
  const envelope = JSON.parse(calls[0].init.body);
  assert.strictEqual(envelope.event.messageId, 'tg_' + CHAT + '_91');
  assert.strictEqual(envelope.event.channel, 'TELEGRAM');
  assert.strictEqual(envelope.event.text, 'مرحبا من Hub');
  assert.strictEqual(envelope.signature, hmacHex(JSON.stringify(envelope.event), ENV.TELEGRAM_GATEWAY_SECRET));
  assert.strictEqual(calls[1].init.method, 'GET');
});

test('T3-H2 — Hub rejects invalid HMAC, stale timestamp, clinic mismatch, method and body size', async function() {
  let calls = 0;
  globalThis.fetch = async () => { calls++; return new Response('OK'); };
  const base = {
    hubVersion: 'v1', timestampMs: Date.now(), clinic: ENV.TELEGRAM_CLINIC_SLUG,
    update: { kind: 'message', chatId: CHAT, fromId: CHAT, messageId: 'tg_' + CHAT + '_92',
      dateS: Math.floor(Date.now() / 1000), text: 'x' }
  };
  const raw = JSON.stringify(base);
  const badSig = await worker.default.fetch(request('/hub', raw, { 'X-Hub-Signature': '0'.repeat(64) }), ENV);
  assert.strictEqual(badSig.status, 401);
  const stalePayload = Object.assign({}, base, { timestampMs: Date.now() - 300001 });
  const staleRaw = JSON.stringify(stalePayload);
  const stale = await worker.default.fetch(request('/hub', staleRaw, { 'X-Hub-Signature': hmacHex(staleRaw, ENV.HUB_TO_CLINIC_SECRET) }), ENV);
  assert.strictEqual(stale.status, 401);
  const wrongClinicPayload = Object.assign({}, base, { clinic: 'other-clinic' });
  const wrongClinicRaw = JSON.stringify(wrongClinicPayload);
  const wrongClinic = await worker.default.fetch(request('/hub', wrongClinicRaw, { 'X-Hub-Signature': hmacHex(wrongClinicRaw, ENV.HUB_TO_CLINIC_SECRET) }), ENV);
  assert.strictEqual(wrongClinic.status, 403);
  const wrongMethod = await worker.default.fetch(new Request('https://telegram-worker.example/hub', { method: 'GET' }), ENV);
  assert.strictEqual(wrongMethod.status, 405);
  const oversized = await worker.default.fetch(request('/hub', 'x'.repeat(65537), { 'X-Hub-Signature': '0'.repeat(64) }), ENV);
  assert.strictEqual(oversized.status, 413);
  assert.strictEqual(calls, 0);
});

test('T3-H3 — opaque callback IDs and bounded reschedule tokens are accepted; unsafe values fail closed', function() {
  const normalized = worker.normalizeHubUpdate({
    kind: 'callback', chatId: CHAT, fromId: CHAT, callbackId: 'cb-opaque_123',
    messageId: 'tg_cb_cb-opaque_123', callbackData: '/hz RESCHEDULE_SELECT_SLOT:slot_abc-123'
  }, Date.now(), ENV);
  assert.strictEqual(normalized.ok, true);
  assert.strictEqual(normalized.event.messageId, 'tg_cb_cb-opaque_123');
  assert.strictEqual(normalized.event.buttonPayload, 'RESCHEDULE_SELECT_SLOT:slot_abc-123');
  const unsafe = worker.normalizeHubUpdate({
    kind: 'callback', chatId: CHAT, fromId: CHAT, callbackId: 'bad/id',
    messageId: 'tg_cb_bad/id', callbackData: '/hz HAMZAWE_CONFIRM'
  }, Date.now(), ENV);
  assert.strictEqual(unsafe.ok, false);
  const unknownButton = worker.normalizeHubUpdate({
    kind: 'callback', chatId: CHAT, fromId: CHAT, callbackId: 'cb-2',
    messageId: 'tg_cb_cb-2', callbackData: '/hz DOCTOR_APPROVE'
  }, Date.now(), ENV);
  assert.strictEqual(unknownButton.ignored, 'CALLBACK_NOT_FOR_CLINIC');
});

test('T3-H3b — recovery callback is accepted inbound while unknown and doctor callbacks remain rejected', function() {
  const normalized = worker.normalizeHubUpdate({
    kind: 'callback', chatId: CHAT, fromId: CHAT, callbackId: 'cb-recover-1',
    messageId: 'tg_cb_cb-recover-1', callbackData: '/hz HAMZAWE_RECOVER_BOOKING'
  }, Date.now(), ENV);
  assert.strictEqual(normalized.ok, true);
  assert.strictEqual(normalized.event.messageType, 'BUTTON');
  assert.strictEqual(normalized.event.buttonPayload, 'HAMZAWE_RECOVER_BOOKING');

  for (const payload of ['DOCTOR_APPROVE', 'UNKNOWN_ACTION']) {
    const rejected = worker.normalizeHubUpdate({
      kind: 'callback', chatId: CHAT, fromId: CHAT, callbackId: 'cb-reject-' + payload,
      messageId: 'tg_cb_cb-reject-' + payload, callbackData: '/hz ' + payload
    }, Date.now(), ENV);
    assert.strictEqual(rejected.ignored, 'CALLBACK_NOT_FOR_CLINIC');
  }
});

test('T3-H3c — recovery callback is accepted by native Worker ingress and remains an exact allowlisted patient action', function() {
  assert.strictEqual(worker.isAllowedCallbackPayload('HAMZAWE_RECOVER_BOOKING'), true);
  assert.strictEqual(worker.isAllowedCallbackPayload('DOCTOR_APPROVE'), false);
  const normalized = worker.normalizeTelegramUpdate({
    update_id: 1007,
    callback_query: {
      id: 'cb-native-recover-1',
      from: { id: Number(CHAT) },
      message: { message_id: 92, date: 1794600000, chat: { id: Number(CHAT), type: 'private' } },
      data: '/hz HAMZAWE_RECOVER_BOOKING'
    }
  }, Date.now(), ENV);
  assert.strictEqual(normalized.ok, true);
  assert.strictEqual(normalized.event.buttonPayload, 'HAMZAWE_RECOVER_BOOKING');

  const tenRowKeyboard = { inline_keyboard: [] };
  for (let day = 9; day <= 15; day++) {
    const date = '2026-12-' + String(day).padStart(2, '0');
    tenRowKeyboard.inline_keyboard.push([{ text: 'الأربعاء ' + date, callback_data: '/hz RESCHEDULE_SELECT_DATE:' + date }]);
  }
  tenRowKeyboard.inline_keyboard.push([{ text: 'رجوع', callback_data: '/hz RESCHEDULE_BACK' }]);
  tenRowKeyboard.inline_keyboard.push([{ text: 'إلغاء', callback_data: '/hz RESCHEDULE_CANCEL' }]);
  tenRowKeyboard.inline_keyboard.push([{ text: 'إعادة بدء الحجز', callback_data: '/hz HAMZAWE_RECOVER_BOOKING' }]);
  assert.strictEqual(worker.validReplyMarkup(tenRowKeyboard), true,
    'Worker accepts the full seven-date keyboard plus Back, Cancel and recovery');
  assert.strictEqual(worker.validReplyMarkup({ inline_keyboard: tenRowKeyboard.inline_keyboard.concat([[{ text: 'غير مسموح', callback_data: '/hz HAMZAWE_CANCEL' }]]) }), false,
    'Worker continues to reject keyboards above its ten-row bound');
});

test('T3-H4 — /hub_send relays the exact signed body to TBC and returns duplicate metadata', async function() {
  let captured;
  globalThis.fetch = async (url, init) => {
    captured = { url: String(url), init };
    return new Response(JSON.stringify({ ok: true, result: { ok: true, duplicate: true, telegramMessageId: null } }), {
      status: 200, headers: { 'Content-Type': 'application/json' }
    });
  };
  const payload = {
    clinic: ENV.TELEGRAM_CLINIC_SLUG, timestampMs: Date.now(), chatId: CHAT,
    requestId: 'rp_tg_test_1', op: 'sendMessage', text: 'رد تجريبي',
    replyMarkup: { inline_keyboard: [[{ text: 'إعادة بدء الحجز', callback_data: '/hz HAMZAWE_RECOVER_BOOKING' }]] }
  };
  const raw = JSON.stringify(payload);
  const signature = hmacHex(raw, ENV.TELEGRAM_HUB_SEND_SECRET);
  const response = await worker.default.fetch(request('/hub_send', raw, { 'X-Hub-Signature': signature }), ENV);
  assert.strictEqual(response.status, 200);
  const answer = await response.json();
  assert.strictEqual(answer.ok, true);
  assert.strictEqual(answer.duplicate, true);
  assert.strictEqual(captured.url, ENV.TELEGRAM_HUB_SEND_WEBHOOK_URL);
  assert.strictEqual(captured.init.headers['X-Hub-Signature'], signature);
  assert.strictEqual(new TextDecoder().decode(captured.init.body), raw);
});

test('T3-H5 — /hub_send rejects unsigned, stale and cross-clinic requests', async function() {
  let calls = 0;
  globalThis.fetch = async () => { calls++; return new Response('{}'); };
  const payload = {
    clinic: ENV.TELEGRAM_CLINIC_SLUG, timestampMs: Date.now(), chatId: CHAT,
    requestId: 'rp_tg_test_2', op: 'sendMessage', text: 'x'
  };
  const raw = JSON.stringify(payload);
  const unsigned = await worker.default.fetch(request('/hub_send', raw), ENV);
  assert.strictEqual(unsigned.status, 401);
  const stalePayload = Object.assign({}, payload, { timestampMs: Date.now() - 300001 });
  const staleRaw = JSON.stringify(stalePayload);
  const stale = await worker.default.fetch(request('/hub_send', staleRaw, { 'X-Hub-Signature': hmacHex(staleRaw, ENV.TELEGRAM_HUB_SEND_SECRET) }), ENV);
  assert.strictEqual(stale.status, 401);
  const wrongPayload = Object.assign({}, payload, { clinic: 'other-clinic' });
  const wrongRaw = JSON.stringify(wrongPayload);
  const wrong = await worker.default.fetch(request('/hub_send', wrongRaw, { 'X-Hub-Signature': hmacHex(wrongRaw, ENV.TELEGRAM_HUB_SEND_SECRET) }), ENV);
  assert.strictEqual(wrong.status, 403);
  assert.strictEqual(calls, 0);
});

test('T3-S1 — Telegram Worker preserves Native fallback and exposes signed Hub routes', function() {
  const src = fs.readFileSync(path.join(ROOT, 'gateway/telegram-worker.mjs'), 'utf8');
  assert.ok(src.includes('HUB_TO_CLINIC_SECRET'));
  assert.ok(src.includes('TELEGRAM_HUB_SEND_WEBHOOK_URL'));
  assert.ok(src.includes("url.pathname === '/hub'"));
  assert.ok(src.includes("url.pathname === '/hub_send'"));
  assert.strictEqual(/gateway\/cloudflare-worker|META_/i.test(src), false);
  assert.ok(src.includes('api.telegram.org'));
  assert.ok(src.includes('x-telegram-bot-api-secret-token'));
});

test('T3-S2 — Wrangler declares exactly the native gateway secrets and remains separate from WhatsApp', function() {
  const telegram = JSON.parse(fs.readFileSync(path.join(ROOT, 'wrangler.telegram.jsonc'), 'utf8'));
  const whatsapp = JSON.parse(fs.readFileSync(path.join(ROOT, 'wrangler.jsonc'), 'utf8'));
  assert.strictEqual(telegram.name, 'hamzawe-telegram-gateway');
  assert.strictEqual(telegram.env.staging.name, 'hamzawe-telegram-gateway-staging');
  const allRequired = Array.from(new Set([
    ...worker.REQUIRED_KEYS, ...worker.HUB_REQUIRED_KEYS, ...worker.HUB_SEND_REQUIRED_KEYS
  ])).sort();
  assert.deepStrictEqual(telegram.secrets.required.slice().sort(), allRequired);
  assert.deepStrictEqual(telegram.env.staging.secrets.required.slice().sort(), allRequired);
  assert.notStrictEqual(telegram.name, whatsapp.name);
});

test('T3-S3 — Apps Script allowlist no longer contains Telebot Creator', function() {
  const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, 'appsscript.json'), 'utf8'));
  assert.strictEqual(manifest.urlFetchWhitelist.some(x => /telebotcreator/i.test(x)), false);
  assert.ok(manifest.urlFetchWhitelist.some(x => /workers\.dev/.test(x)));
});

(async function main() {
  worker = await import(pathToFileURL(path.join(ROOT, 'gateway/telegram-worker.mjs')).href);
  adapter = createAdapter();
  let failures = 0;
  for (const entry of tests) {
    try { await entry.fn(); console.log('PASS:', entry.name); }
    catch (error) { failures++; console.error('FAIL:', entry.name); console.error(error.stack || error.message); }
  }
  globalThis.fetch = originalFetch;
  if (failures) process.exit(1);
  console.log('\n' + tests.length + '/' + tests.length + ' tests passed');
})().catch(error => { globalThis.fetch = originalFetch; console.error(error.stack || error); process.exit(1); });
