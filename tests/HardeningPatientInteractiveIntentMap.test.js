'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.resolve(__dirname, '..');
const sandbox = vm.createContext({});
sandbox.Result = {
  ok: data => ({ ok: true, data: data }),
  fail: (code, message) => ({ ok: false, error: { code: code, message: message } })
};
sandbox.PhoneUtils = { normalize: value => String(value || '').replace(/\D/g, '') };
sandbox.Clock = { now: () => new Date('2026-12-05T12:00:00Z') };
sandbox.PropertiesService = {
  getScriptProperties: () => ({
    getProperty: key => ({
      META_EXPECTED_WABA_ID: 'WABA-1',
      META_EXPECTED_PHONE_NUMBER_ID: 'PHONE-ID-1',
      TELEGRAM_EXPECTED_BOT_ID: '8962342427'
    })[key] || null
  })
};
vm.runInContext(fs.readFileSync(path.join(ROOT, 'Domain/PatientInteractiveIntentMap.js'), 'utf8'), sandbox);
sandbox.PatientInteractiveIntentMap = vm.runInContext('PatientInteractiveIntentMap', sandbox);
vm.runInContext(fs.readFileSync(path.join(ROOT, 'Infrastructure/WhatsAppAdapter.js'), 'utf8'), sandbox);
sandbox.wa = vm.runInContext('WhatsAppAdapter', sandbox);
vm.runInContext(fs.readFileSync(path.join(ROOT, 'Infrastructure/TelegramAdapter.js'), 'utf8'), sandbox);
sandbox.tg = vm.runInContext('TelegramAdapter', sandbox);

sandbox.wa._verifyGatewayEnvelope = () => sandbox.Result.ok({ verified: true });
sandbox.tg._verifyGatewayEnvelope = () => sandbox.Result.ok({ verified: true });

const map = sandbox.PatientInteractiveIntentMap;
const patientKeys = Object.keys(map);
assert.strictEqual(Object.isFrozen(map), true);
assert.ok(patientKeys.length > 0);
assert.strictEqual(patientKeys.some(key => key.indexOf('DOCTOR_') === 0), false);

function parseWhatsApp(payload) {
  return sandbox.wa.parseIncomingPayload({
    postData: { contents: JSON.stringify({
      gatewayVersion: 'v1',
      gatewayTimestampMs: Date.now(),
      signature: 'test',
      event: {
        eventType: 'MESSAGE',
        wabaId: 'WABA-1',
        phoneNumberId: 'PHONE-ID-1',
        channel: 'WHATSAPP',
        provider: 'META_CLOUD',
        phone: '9647001111111',
        messageId: 'wamid_' + payload,
        timestampMs: Date.now(),
        messageType: 'INTERACTIVE_BUTTON',
        buttonPayload: payload
      }
    }) }
  });
}
function parseTelegram(payload) {
  return sandbox.tg.parseIncomingPayload({
    postData: { contents: JSON.stringify({
      gatewayVersion: 'v1',
      gatewayTimestampMs: Date.now(),
      signature: 'test',
      event: {
        channel: 'TELEGRAM',
        botId: '8962342427',
        eventType: 'MESSAGE',
        messageId: 'tg_123',
        externalId: '1222367779',
        fromId: '1222367779',
        messageType: 'BUTTON',
        buttonPayload: payload,
        timestampMs: Date.now()
      }
    }) }
  });
}

patientKeys.forEach(function(key) {
  const wa = parseWhatsApp(key);
  const tg = parseTelegram(key);
  assert.ok(wa, 'WhatsApp rejected shared patient intent ' + key);
  assert.ok(tg, 'Telegram rejected shared patient intent ' + key);
  assert.strictEqual(wa.message, map[key], 'WhatsApp canonical mapping mismatch for ' + key);
  assert.strictEqual(tg.message, map[key], 'Telegram canonical mapping mismatch for ' + key);
});

// Every outbound WhatsApp doctor transport ID decodes to its canonical
// provider-neutral intent without maintaining a second hand-written map.
Object.keys(sandbox.wa.DOCTOR_INTERACTIVE_INTENT_TO_META_ID).forEach(function(intent) {
  const transportId = sandbox.wa.DOCTOR_INTERACTIVE_INTENT_TO_META_ID[intent];
  const parsed = parseWhatsApp(transportId);
  assert.ok(parsed, 'WhatsApp rejected doctor transport ID ' + transportId);
  assert.strictEqual(parsed.message, intent, 'doctor reverse mapping mismatch for ' + transportId);
});

const doctorWa = parseWhatsApp('DOCTOR_CONFIRM');
const doctorTg = parseTelegram('DOCTOR_CONFIRM');
assert.ok(doctorWa, 'WhatsApp doctor control remains supported');
assert.strictEqual(doctorWa.message, 'CONFIRM');
assert.strictEqual(doctorTg, null, 'Telegram doctor controls remain rejected');
assert.strictEqual(parseWhatsApp('DOCTOR_DONE_DAYS').message, 'DONE_DAYS',
  'historical guided-days payload remains accepted on WhatsApp');
['constructor', '__proto__', 'toString', 'hasOwnProperty', 'unknown-id'].forEach(function(id) {
  assert.strictEqual(parseWhatsApp(id), null, 'WhatsApp must reject inherited/unknown payload ' + id);
  assert.strictEqual(parseTelegram(id), null, 'Telegram must reject inherited/unknown payload ' + id);
});

assert.strictEqual(sandbox.tg._patientButtonMap(), map, 'Telegram consumes the shared immutable catalog');

console.log('Patient interactive intent parity: ' + patientKeys.length + ' shared patient IDs PASS; WhatsApp-only doctor control preserved.');
