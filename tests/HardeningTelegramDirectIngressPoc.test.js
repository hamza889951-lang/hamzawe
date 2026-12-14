'use strict';

/**
 * Isolated direct-Hub-to-Apps-Script ingress POC.
 * Exercises the real TelegramDirectIngress and doPost routing code.
 * The POC must never reach Router, identity, idempotency or booking services.
 */
const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.resolve(__dirname, '..');
const SECRET = 'existing-hub-to-clinic-secret';
const BOT_ID = '48877659';
const CLINIC = 'staging';

function hmac(data) {
  return crypto.createHmac('sha256', SECRET).update(data, 'utf8').digest('hex');
}

function createEnv(overrides) {
  const props = Object.assign({
    TELEGRAM_DIRECT_POC_ENABLED: 'true',
    TELEGRAM_HUB_INGRESS_SECRET: SECRET,
    TELEGRAM_EXPECTED_BOT_ID: BOT_ID,
    TELEGRAM_CLINIC_SLUG: CLINIC
  }, overrides || {});
  const logs = [];
  const sandbox = vm.createContext({ console: console, Date: Date });
  sandbox.PropertiesService = { getScriptProperties: function() {
    return { getProperty: function(k) { return props[k]; } };
  } };
  sandbox.Utilities = {
    Charset: { UTF_8: 'UTF-8' },
    computeHmacSha256Signature: function(data, key) {
      return Array.from(crypto.createHmac('sha256', key).update(data, 'utf8').digest())
        .map(function(b) { return b > 127 ? b - 256 : b; });
    }
  };
  sandbox.ContentService = {
    MimeType: { JSON: 'application/json' },
    createTextOutput: function(value) {
      return { value: value, setMimeType: function() { return this; } };
    }
  };
  sandbox.Clock = { now: function() { return new Date(); } };
  sandbox.LogRepository = { write: function(row) { logs.push(row); } };
  sandbox.Router = { dispatch: function() { throw new Error('POC MUST NOT CALL ROUTER'); } };
  sandbox.ProcessedMessagesService = { claim: function() { throw new Error('POC MUST NOT CLAIM'); } };
  sandbox.ChannelIdentityService = { resolve: function() { throw new Error('POC MUST NOT RESOLVE IDENTITY'); } };
  vm.runInContext(fs.readFileSync(path.join(ROOT, 'TelegramDirectIngress.js'), 'utf8') +
    '\nthis.TelegramDirectIngress = TelegramDirectIngress;', sandbox, { filename: 'TelegramDirectIngress.js' });
  vm.runInContext(fs.readFileSync(path.join(ROOT, 'Webhook.js'), 'utf8'), sandbox, { filename: 'Webhook.js' });
  return { sandbox: sandbox, props: props, logs: logs };
}

function request(update, overrides, props) {
  const payload = Object.assign({
    hubVersion: 'v1',
    timestampMs: Date.now(),
    clinic: CLINIC,
    botId: BOT_ID,
    update: update
  }, overrides || {});
  const signedPayload = JSON.stringify(payload);
  const body = JSON.stringify({ signedPayload: signedPayload, signature: hmac(signedPayload) });
  const env = createEnv(props);
  const response = env.sandbox.doPost({
    parameter: { channel: 'telegram-direct-poc' },
    postData: { contents: body }
  });
  return { env: env, response: response, result: JSON.parse(response.value) };
}

const CHAT = '1222367779';
function message(extra) {
  return Object.assign({
    kind: 'message',
    chatId: CHAT,
    fromId: CHAT,
    messageId: 'tg_' + CHAT + '_70',
    dateS: Math.floor(Date.now() / 1000),
    text: 'مرحبا'
  }, extra || {});
}

const tests = [];
function test(name, fn) { tests.push({ name: name, fn: fn }); }

test('P1 — direct POC route is selected before WhatsApp and returns a JSON acknowledgement', function() {
  const r = request(message());
  assert.strictEqual(r.result.ok, true);
  assert.strictEqual(r.result.accepted, true);
  assert.strictEqual(r.result.poc, true);
  assert.strictEqual(r.result.messageType, 'TEXT');
  assert.strictEqual(r.env.logs[0].command, 'TELEGRAM_DIRECT_POC_ACCEPTED');
});

test('P2 — contact and callback updates normalize with Worker-compatible message types', function() {
  const contact = request(message({ text: '', contact: { phone: '+964 7857209784', userId: CHAT } }));
  assert.strictEqual(contact.result.accepted, true);
  assert.strictEqual(contact.result.messageType, 'CONTACT');

  const callback = request({
    kind: 'callback', chatId: CHAT, fromId: CHAT,
    messageId: 'tg_cb_1794670951', callbackData: '/hz HAMZAWE_CONFIRM'
  });
  assert.strictEqual(callback.result.accepted, true);
  assert.strictEqual(callback.result.messageType, 'BUTTON');
});

test('P3 — invalid signature, tampering and oversized envelope fail closed', function() {
  const r = request(message());
  const body = JSON.stringify({ signedPayload: JSON.stringify({ hubVersion: 'v1', timestampMs: Date.now(), clinic: CLINIC, update: message() }), signature: '0'.repeat(64) });
  const env = createEnv();
  const bad = env.sandbox.doPost({ parameter: { channel: 'telegram-direct-poc' }, postData: { contents: body } });
  assert.strictEqual(JSON.parse(bad.value).error, 'INVALID_SIGNATURE');

  const signedPayload = JSON.stringify({ hubVersion: 'v1', timestampMs: Date.now(), clinic: CLINIC, update: message() });
  const tamperedBody = JSON.stringify({ signedPayload: signedPayload.replace('مرحبا', 'tampered'), signature: hmac(signedPayload) });
  const tampered = env.sandbox.doPost({ parameter: { channel: 'telegram-direct-poc' }, postData: { contents: tamperedBody } });
  assert.strictEqual(JSON.parse(tampered.value).error, 'INVALID_SIGNATURE');

  const oversized = env.sandbox.doPost({ parameter: { channel: 'telegram-direct-poc' }, postData: { contents: 'x'.repeat(70000) } });
  assert.strictEqual(JSON.parse(oversized.value).error, 'INVALID_BODY');
  assert.strictEqual(r.result.accepted, true);
});

test('P4 — stale requests, wrong clinic, wrong bot config and disabled POC are rejected', function() {
  assert.strictEqual(request(message(), { timestampMs: Date.now() - 5 * 60 * 1000 - 1 }).result.error, 'STALE_REQUEST');
  assert.strictEqual(request(message(), { clinic: 'other' }).result.error, 'CLINIC_MISMATCH');
  assert.strictEqual(request(message(), {}, { TELEGRAM_EXPECTED_BOT_ID: '' }).result.error, 'BOT_ID_NOT_CONFIGURED');
  assert.strictEqual(request(message(), { botId: 'wrong-bot' }).result.error, 'BOT_ID_MISMATCH');
  assert.strictEqual(request(message(), {}, { TELEGRAM_DIRECT_POC_ENABLED: 'false' }).result.error, 'DIRECT_POC_DISABLED');
});

test('P5 — malformed chat, message, callback and contact payloads are rejected', function() {
  [
    message({ chatId: '-1001', fromId: '-1001' }),
    message({ fromId: '1222367780' }),
    message({ messageId: 'bad-id' }),
    message({ messageId: 'tg_' + CHAT + '_' + '1'.repeat(90) }),
    message({ text: 'x'.repeat(4097) }),
    message({ contact: { phone: 5, userId: CHAT } }),
    { kind: 'callback', chatId: CHAT, fromId: CHAT, messageId: 'tg_cb_x', callbackData: '/hz HAMZAWE_CONFIRM' },
    { kind: 'edited_message', chatId: CHAT, fromId: CHAT }
  ].forEach(function(update) {
    const r = request(update);
    assert.strictEqual(r.result.ok, false, JSON.stringify(update));
  });
});

test('P6 — POC has no booking, identity, idempotency or outbound side effects; logs contain no PII', function() {
  const r = request(message({ text: 'patient private text' }));
  assert.strictEqual(r.env.logs.length, 1);
  const serialized = JSON.stringify(r.env.logs);
  ['patient private text', CHAT, SECRET].forEach(function(value) {
    assert.strictEqual(serialized.indexOf(value), -1, 'log leaked ' + value);
  });
  assert.strictEqual(typeof r.env.sandbox.Router.dispatch, 'function');
});

(async function main() {
  let failures = 0;
  for (const entry of tests) {
    try { entry.fn(); console.log('PASS:', entry.name); }
    catch (error) {
      failures += 1;
      console.error('FAIL:', entry.name);
      console.error(error.stack || error.message);
    }
  }
  if (failures) process.exit(1);
  console.log('\n' + tests.length + '/' + tests.length + ' tests passed');
})();
