'use strict';

/**
 * Telegram Apps Script transport contract tests.
 * Real sources: Webhook.js, TelegramWebhook.js and TelegramAdapter.js.
 * Booking/identity boundaries are contract doubles; the booking engine parity
 * and safety suite remains in HardeningTelegramT5Engine.test.js.
 */
const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.resolve(__dirname, '..');
const GATEWAY_SECRET = 'gateway-secret';
const HUB_SEND_SECRET = 'hub-send-secret';
const WORKER_URL = 'https://telegram-worker.example/hub_send';
const CLINIC = 'clinicb';
const BOT_ID = '8962342427';
const CHAT = '1222367779';
const PHONE = '9647857209784';
const NOW_MS = Date.UTC(2026, 10, 28, 12, 0, 0);

function hmacHex(data, key) { return crypto.createHmac('sha256', key).update(data, 'utf8').digest('hex'); }
function createEnv() {
  const env = {
    props: {
      TELEGRAM_ENABLED: 'true',
      TELEGRAM_GATEWAY_SECRET: GATEWAY_SECRET,
      TELEGRAM_EXPECTED_BOT_ID: BOT_ID,
      TELEGRAM_HUB_SEND_URL: WORKER_URL,
      TELEGRAM_HUB_SEND_SECRET: HUB_SEND_SECRET,
      TELEGRAM_CLINIC_SLUG: CLINIC
    },
    logs: [], sent: [], calls: [], claims: 0, dispatches: 0, waParses: 0,
    duplicate: false, route: true, sendMode: 'ok', retryCount: 0
  };
  const sandbox = vm.createContext({ console });
  env.sandbox = sandbox;
  sandbox.Clock = { now: () => new Date(NOW_MS) };
  sandbox.PropertiesService = { getScriptProperties: () => ({
    getProperty: key => Object.prototype.hasOwnProperty.call(env.props, key) ? env.props[key] : null
  }) };
  sandbox.Utilities = {
    Charset: { UTF_8: 'UTF-8' },
    computeHmacSha256Signature: (data, key) =>
      Array.from(crypto.createHmac('sha256', key).update(data, 'utf8').digest()).map(b => b > 127 ? b - 256 : b)
  };
  sandbox.ContentService = { createTextOutput: value => ({ value }) };
  sandbox.LogRepository = { write: row => { env.logs.push(row); return true; } };
  sandbox.ProcessedMessagesService = {
    claim: () => {
      env.claims++;
      return sandbox.Result.ok({ status: env.duplicate ? 'DUPLICATE' : 'ACQUIRED' });
    }
  };
  sandbox.ChannelIdentityService = {
    resolve: parsed => sandbox.Result.ok(env.route
      ? { route: true, phone: PHONE }
      : { route: false, reply: 'شارك رقم هاتفك', deliveryOptions: { requestContact: { buttonLabel: 'مشاركة رقمي' } } })
  };
  sandbox.Router = {
    dispatch: input => {
      env.dispatches++;
      env.routerInput = input;
      return sandbox.Result.ok({
        reply: 'تم استلام طلبك',
        deliveryOptions: { interactiveButtons: [{ id: 'HAMZAWE_CONFIRM', title: 'تأكيد الحجز' }] }
      });
    }
  };
  sandbox.UrlFetchApp = {
    fetch: (url, options) => {
      env.calls.push({ url, options });
      if (env.sendMode === 'throw') throw new Error('network down');
      if (env.sendMode === 'retry' && env.calls.length === 1) return response(502, { ok: false, error: 'TELEGRAM_HUB_UNREACHABLE' });
      if (env.sendMode === 'ambiguousThenBlocked') {
        return env.calls.length === 1
          ? response(502, { ok: false, error: 'TELEGRAM_HUB_UNREACHABLE' })
          : response(403, { ok: false, error: 'bot_blocked' });
      }
      if (env.sendMode === 'ambiguousThenRejected') {
        return env.calls.length === 1
          ? response(502, { ok: false, error: 'TELEGRAM_HUB_UNREACHABLE' })
          : response(400, { ok: false, error: 'INVALID_HUB_ENVELOPE' });
      }
      if (env.sendMode === 'blocked') return response(403, { ok: false, error: 'bot_blocked' });
      if (env.sendMode === 'notconfigured') return response(503, { ok: false, error: 'HUB_SEND_NOT_CONFIGURED' });
      if (env.sendMode === 'redirect') return response(502, { ok: false, error: 'TELEGRAM_HUB_REDIRECT_REJECTED' });
      if (env.sendMode === 'badjson') return { getResponseCode: () => 200, getContentText: () => 'not-json' };
      const body = JSON.parse(options.payload);
      if (options.headers['X-Hub-Signature'] !== hmacHex(options.payload, HUB_SEND_SECRET)) {
        return response(401, { ok: false, error: 'INVALID_OUTBOUND_SIGNATURE' });
      }
      env.sent.push(body);
      return response(200, { ok: true, duplicate: false, telegramMessageId: 9001 });
    }
  };
  function response(status, body) {
    return { getResponseCode: () => status, getContentText: () => JSON.stringify(body) };
  }
  sandbox.Result = {
    ok: data => ({ ok: true, data: data }),
    fail: (code, message) => ({ ok: false, error: { code: code, message: message } })
  };
  vm.runInContext(fs.readFileSync(path.join(ROOT, 'Domain/PatientInteractiveIntentMap.js'), 'utf8'), sandbox);
  vm.runInContext(fs.readFileSync(path.join(ROOT, 'Infrastructure/TelegramAdapter.js'), 'utf8') + '\nthis.TelegramAdapter = TelegramAdapter;', sandbox);
  sandbox.MessagingPolicyService = {
    sendReply: (phone, reply, options, context) =>
      sandbox.TelegramAdapter.sendMessage(context.externalId, reply, sandbox.TelegramAdapter.buildReplyMarkup(options), context.requestKey)
  };
  vm.runInContext(fs.readFileSync(path.join(ROOT, 'TelegramWebhook.js'), 'utf8') + '\nthis.TelegramWebhook = TelegramWebhook;', sandbox);
  sandbox.WhatsAppAdapter = {
    parseIncomingPayload: () => { env.waParses++; return null; }
  };
  vm.runInContext(fs.readFileSync(path.join(ROOT, 'Webhook.js'), 'utf8'), sandbox);
  return env;
}
function event(extra) {
  return Object.assign({
    channel: 'TELEGRAM', provider: 'TELEGRAM_BOT', botId: BOT_ID, eventType: 'MESSAGE',
    messageId: 'tg_1001', externalId: CHAT, fromId: CHAT,
    messageType: 'TEXT', text: 'مرحبا', timestampMs: NOW_MS
  }, extra || {});
}
function envelope(ev, overrides) {
  const o = overrides || {};
  return {
    gatewayVersion: 'v1', gatewayTimestampMs: o.gatewayTimestampMs === undefined ? NOW_MS : o.gatewayTimestampMs,
    event: ev, signature: o.signature === undefined ? hmacHex(JSON.stringify(ev), GATEWAY_SECRET) : o.signature
  };
}
function post(env, ev, overrides) {
  return env.sandbox.doPost({ parameter: { channel: 'telegram' }, postData: { contents: JSON.stringify(envelope(ev, overrides)) } });
}

const tests = [];
function test(name, fn) { tests.push({ name, fn }); }

test('T4-I1 — Telegram doPost route enters TelegramWebhook and never the WhatsApp parser', function() {
  const env = createEnv();
  const result = post(env, event());
  assert.strictEqual(result.value, 'OK');
  assert.strictEqual(env.waParses, 0);
  assert.strictEqual(env.claims, 1);
  assert.strictEqual(env.dispatches, 1);
  assert.strictEqual(env.sent.length, 1);
  assert.strictEqual(env.sent[0].chatId, CHAT);
});

test('T4-I2 — invalid signature, wrong bot, stale envelope and non-private chat fail closed', function() {
  const cases = [
    [event(), { signature: '0'.repeat(64) }],
    [event({ botId: '99999999' }), {}],
    [event({ externalId: '999', fromId: CHAT }), {}],
    [event(), { gatewayTimestampMs: NOW_MS - 600001 }]
  ];
  for (const [ev, options] of cases) {
    const env = createEnv();
    const result = post(env, ev, options);
    assert.strictEqual(result.value, 'IGNORED');
    assert.strictEqual(env.claims, 0);
    assert.strictEqual(env.dispatches, 0);
  }
});

test('T4-I3 — duplicate update claim never enters Router or sends another reply', function() {
  const env = createEnv();
  env.duplicate = true;
  assert.strictEqual(post(env, event()).value, 'OK');
  assert.strictEqual(env.claims, 1);
  assert.strictEqual(env.dispatches, 0);
  assert.strictEqual(env.sent.length, 0);
});

test('T4-I4 — unbound identity gets contact prompt but never enters Booking Router', function() {
  const env = createEnv();
  env.route = false;
  assert.strictEqual(post(env, event()).value, 'OK');
  assert.strictEqual(env.dispatches, 0);
  assert.strictEqual(env.sent.length, 1);
  assert.strictEqual(env.sent[0].replyMarkup.keyboard[0][0].request_contact, true);
});

test('T4-I5 — patient callback payloads map to existing commands; doctor controls remain rejected', function() {
  const env = createEnv();
  const valid = env.sandbox.TelegramAdapter.parseIncomingPayload({
    postData: { contents: JSON.stringify(envelope(event({ messageType: 'BUTTON', buttonPayload: 'HAMZAWE_CONFIRM' }))) }
  });
  assert.ok(valid);
  assert.strictEqual(valid.message, '1');
  const invalidEvent = event({ messageId: 'tg_1002', messageType: 'BUTTON', buttonPayload: 'DOCTOR_CONFIRM' });
  const invalid = env.sandbox.TelegramAdapter.parseIncomingPayload({
    postData: { contents: JSON.stringify(envelope(invalidEvent)) }
  });
  assert.strictEqual(invalid, null);
});

test('T4-I6 — contact ownership is true only when Telegram contact user_id equals sender', function() {
  const env = createEnv();
  function parse(userId) {
    const ev = event({ messageType: 'CONTACT', contact: { phone: '+964 785 720 9784', userId: userId } });
    return env.sandbox.TelegramAdapter.parseIncomingPayload({ postData: { contents: JSON.stringify(envelope(ev)) } });
  }
  assert.strictEqual(parse(CHAT).contact.ownedBySender, true);
  assert.strictEqual(parse('1222367780').contact.ownedBySender, false);
  assert.strictEqual(parse('').contact.ownedBySender, false);
});


test('T4-I7 — bounded opaque callback message IDs and reschedule callback tokens are accepted', function() {
  const env = createEnv();
  const validEvent = event({
    messageId: 'tg_cb_cb-opaque_123',
    messageType: 'BUTTON',
    buttonPayload: 'RESCHEDULE_SELECT_DATE:date_20261130'
  });
  const valid = env.sandbox.TelegramAdapter.parseIncomingPayload({
    postData: { contents: JSON.stringify(envelope(validEvent)) }
  });
  assert.ok(valid);
  assert.strictEqual(valid.messageId, 'tg_cb_cb-opaque_123');
  assert.strictEqual(valid.message, 'RESCHEDULE_SELECT_DATE:date_20261130');
  const invalidEvent = event({ messageId: 'tg_cb_bad/id', messageType: 'BUTTON', buttonPayload: 'HAMZAWE_CONFIRM' });
  const invalid = env.sandbox.TelegramAdapter.parseIncomingPayload({
    postData: { contents: JSON.stringify(envelope(invalidEvent)) }
  });
  assert.strictEqual(invalid, null);
});

test('T4-O1 — outbound request is signed for Worker, contains no Bot Token and keeps one-tap guidance', function() {
  const env = createEnv();
  const adapter = env.sandbox.TelegramAdapter;
  const markup = adapter.buildReplyMarkup({ buttonPayloads: ['HAMZAWE_CONFIRM'] });
  const result = adapter.sendMessage(CHAT, 'موعدك', markup, 'rp_tg_1001');
  assert.strictEqual(result.ok, true);
  assert.strictEqual(env.calls.length, 1, 'no blind retry after an ambiguous network outcome');
  const call = env.calls[0];
  assert.strictEqual(call.url, WORKER_URL);
  assert.strictEqual(call.options.headers['X-Hub-Signature'], hmacHex(call.options.payload, HUB_SEND_SECRET));
  const body = JSON.parse(call.options.payload);
  assert.strictEqual(body.op, 'sendMessage');
  assert.strictEqual(body.clinic, CLINIC);
  assert.strictEqual(body.chatId, CHAT);
  assert.ok(body.text.includes('الضغط على الزر مرة واحدة فقط'));
  assert.strictEqual(JSON.stringify(body).includes('Bot Token'), false);
});

test('T4-O2 — outbound configuration is fail-closed and Worker failures are sanitized', function() {
  const env = createEnv();
  delete env.props.TELEGRAM_HUB_SEND_SECRET;
  const missing = env.sandbox.TelegramAdapter.sendMessage(CHAT, 'x', null, 'rp_1');
  assert.strictEqual(missing.ok, false);
  assert.strictEqual(env.calls.length, 0);

  const env2 = createEnv();
  env2.sendMode = 'blocked';
  const failed = env2.sandbox.TelegramAdapter.sendMessage(CHAT, 'x', null, 'rp_2');
  assert.strictEqual(failed.ok, false);
  assert.strictEqual(failed.error.code, 'TELEGRAM_BOT_BLOCKED');
  assert.strictEqual(JSON.stringify(env2.logs).includes(HUB_SEND_SECRET), false);
});

test('T4-O3 — transient Worker failure retries the identical signed body and requestId', function() {
  const env = createEnv();
  env.sendMode = 'retry';
  const result = env.sandbox.TelegramAdapter.sendMessage(CHAT, 'retry-safe', null, 'rp_retry_1');
  assert.strictEqual(result.ok, true);
  assert.strictEqual(env.calls.length, 2);
  assert.strictEqual(env.calls[0].url, WORKER_URL);
  assert.strictEqual(env.calls[1].url, WORKER_URL);
  assert.strictEqual(env.calls[0].options.payload, env.calls[1].options.payload);
  assert.strictEqual(env.calls[0].options.headers['X-Hub-Signature'], env.calls[1].options.headers['X-Hub-Signature']);
  assert.strictEqual(JSON.parse(env.calls[1].options.payload).requestId, 'rp_retry_1');
});

test('T4-O4 — explicit pre-upstream Worker rejection is distinguished from ambiguous response', function() {
  const notConfigured = createEnv();
  notConfigured.sendMode = 'notconfigured';
  const noAttempt = notConfigured.sandbox.TelegramAdapter.sendMessage(CHAT, 'x', null, 'rp_config');
  assert.strictEqual(noAttempt.ok, false);
  assert.strictEqual(noAttempt.error.code, 'TELEGRAM_NOT_CONFIGURED');
  assert.strictEqual(notConfigured.calls.length, 1);

  const redirect = createEnv();
  redirect.sendMode = 'redirect';
  const rejected = redirect.sandbox.TelegramAdapter.sendMessage(CHAT, 'x', null, 'rp_redirect');
  assert.strictEqual(rejected.ok, false);
  assert.strictEqual(rejected.error.code, 'TELEGRAM_HUB_REJECTED');
  assert.strictEqual(redirect.calls.length, 1);

  const malformed = createEnv();
  malformed.sendMode = 'badjson';
  const unknown = malformed.sandbox.TelegramAdapter.sendMessage(CHAT, 'x', null, 'rp_badjson');
  assert.strictEqual(unknown.ok, false);
  assert.strictEqual(unknown.error.code, 'TELEGRAM_HUB_BAD_RESPONSE');
  assert.strictEqual(malformed.calls.length, 1);
});

test('T4-O5 — a definitive retry rejection cannot erase an earlier ambiguous delivery outcome', function() {
  ['ambiguousThenBlocked', 'ambiguousThenRejected'].forEach(function(mode) {
    const env = createEnv();
    env.sendMode = mode;
    const result = env.sandbox.TelegramAdapter.sendMessage(CHAT, 'possible-first-delivery', null, 'rp_ambiguous_retry');
    assert.strictEqual(result.ok, false);
    assert.strictEqual(result.error.code, 'TELEGRAM_HUB_UNREACHABLE',
      'the first ambiguous attempt remains authoritative for cross-channel fallback safety');
    assert.strictEqual(env.calls.length, 2);
  });
});

test('T4-O6 — reminder policy stops after the first ambiguous Telegram result', function() {
  ['retry', 'throw', 'ambiguousThenBlocked'].forEach(function(mode) {
    const env = createEnv();
    env.sendMode = mode;
    const result = env.sandbox.TelegramAdapter.sendMessage(
      CHAT, 'reminder', null, 'pr_reminder_once', { retryAmbiguous: false }
    );
    assert.strictEqual(result.ok, false);
    assert.strictEqual(result.error.code, 'TELEGRAM_HUB_UNREACHABLE');
    assert.strictEqual(env.calls.length, 1, 'an ambiguous first attempt must never cause a second POST');
    assert.strictEqual(env.sent.length, 0);
  });
});

test('T4-O7 — MessagingPolicyService disables ambiguous retry only for reminder kinds', function() {
  const env = createEnv();
  const sandbox = env.sandbox;
  const calls = [];
  sandbox.TelegramAdapter.isEnabled = () => true;
  sandbox.TelegramAdapter.buildReplyMarkup = () => null;
  sandbox.TelegramAdapter.sendMessage = function() {
    calls.push(Array.prototype.slice.call(arguments));
    return sandbox.Result.ok({ telegramMessageId: 9001 });
  };
  sandbox.ChannelBindingRepository = {
    CHANNELS: { TELEGRAM: 'TELEGRAM' },
    findActiveByPhone: () => sandbox.Result.ok({ externalId: CHAT })
  };
  sandbox.ULID = { generate: () => 'test-ulid' };
  vm.runInContext(
    fs.readFileSync(path.join(ROOT, 'Application/MessagingPolicyService.js'), 'utf8'),
    sandbox
  );
  sandbox.MessagingPolicyService = vm.runInContext('MessagingPolicyService', sandbox);

  const reminder = sandbox.MessagingPolicyService.sendProactive(
    PHONE, 'تذكير الموعد', { kind: 'REMINDER' }
  );
  assert.strictEqual(reminder.ok, true);
  assert.strictEqual(calls.length, 1);
  assert.strictEqual(calls[0][4].retryAmbiguous, false);

  const noBusReminder = sandbox.MessagingPolicyService.sendProactive(
    PHONE, 'تذكير الموعد', { kind: 'REMINDER_NO_BUS' }
  );
  assert.strictEqual(noBusReminder.ok, true);
  assert.strictEqual(calls.length, 2);
  assert.strictEqual(calls[1][4].retryAmbiguous, false);

  const disruption = sandbox.MessagingPolicyService.sendProactive(
    PHONE, 'اقتراح بديل', { kind: 'DISRUPTION_PROPOSAL' }
  );
  assert.strictEqual(disruption.ok, true);
  assert.strictEqual(calls.length, 3);
  assert.strictEqual(calls[2][4], undefined,
    'non-reminder proactive kinds preserve the adapter default');
});

test('T4-S1 — obsolete Hub direct-ingress payload is not accepted by the native envelope parser', function() {
  const env = createEnv();
  const response = env.sandbox.doPost({
    parameter: { channel: 'telegram', transport: 'hub-direct' },
    postData: { contents: JSON.stringify({ signedPayload: '{}', signature: '0'.repeat(64) }) }
  });
  assert.strictEqual(response.value, 'IGNORED');
  assert.strictEqual(env.dispatches, 0);
  assert.strictEqual(env.sent.length, 0);
});

test('T4-S2 — Adapter uses Worker-mediated Hub properties and has no direct ingress parser', function() {
  const env = createEnv();
  const adapter = env.sandbox.TelegramAdapter;
  assert.strictEqual(adapter.PROPERTY_KEYS.HUB_URL, 'TELEGRAM_HUB_SEND_URL');
  assert.strictEqual(adapter.PROPERTY_KEYS.HUB_SEND_SECRET, 'TELEGRAM_HUB_SEND_SECRET');
  assert.strictEqual(adapter.PROPERTY_KEYS.CLINIC_SLUG, 'TELEGRAM_CLINIC_SLUG');
  assert.strictEqual(typeof adapter._parseDirectHubPayload, 'undefined');
});

let failures = 0;
tests.forEach(function(entry) {
  try { entry.fn(); console.log('PASS:', entry.name); }
  catch (error) { failures++; console.error('FAIL:', entry.name); console.error(error.stack || error.message); }
});
if (failures) process.exit(1);
console.log('\n' + tests.length + '/' + tests.length + ' tests passed');
