'use strict';
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const root = path.resolve(__dirname, '..');
const sandbox = vm.createContext({ console: console });
sandbox.Result = {
  ok: data => ({ ok: true, data: data, error: null }),
  fail: (code, message) => ({ ok: false, error: { code: code, message: message } })
};
sandbox.Clock = { now: () => new Date('2026-12-08T22:00:00.000Z') };
sandbox.PropertiesService = {
  getScriptProperties: () => ({
    getProperty: key => ({
      TELEGRAM_HUB_SEND_URL: 'https://telegram-worker.example/hub_send',
      TELEGRAM_HUB_SEND_SECRET: 'test-secret',
      TELEGRAM_CLINIC_SLUG: 'staging'
    })[key] || null
  })
};
const sent = [];
sandbox.UrlFetchApp = {
  fetch: (url, options) => {
    sent.push(JSON.parse(options.payload));
    return {
      getResponseCode: () => 200,
      getContentText: () => JSON.stringify({ ok: true, duplicate: false, telegramMessageId: 123 })
    };
  }
};
const intentSource = fs.readFileSync(path.join(root, 'Domain/PatientInteractiveIntentMap.js'), 'utf8');
const adapterSource = fs.readFileSync(path.join(root, 'Infrastructure/TelegramAdapter.js'), 'utf8');
const policySource = fs.readFileSync(path.join(root, 'Application/MessagingPolicyService.js'), 'utf8');
vm.runInContext(intentSource + '\n' + adapterSource + '\n' + policySource +
  '\nthis.__adapter = TelegramAdapter; this.__policy = MessagingPolicyService;', sandbox);
const adapter = sandbox.__adapter;
const policy = sandbox.__policy;
adapter._hmacHex = () => 'a'.repeat(64);

const dateRows = [];
for (let i = 0; i < 7; i++) {
  dateRows.push({
    id: 'RESCHEDULE_SELECT_DATE:2026-12-' + String(9 + i).padStart(2, '0'),
    title: 'الأربعاء 09-12-2026'
  });
}
dateRows.push({ id: 'RESCHEDULE_BACK', title: 'رجوع' });
dateRows.push({ id: 'RESCHEDULE_CANCEL', title: 'إلغاء' });
dateRows.push({ id: 'HAMZAWE_RECOVER_BOOKING', title: 'إعادة بدء الحجز' });
const markup = adapter.buildReplyMarkup({ interactiveButtons: dateRows });
assert.strictEqual(markup.inline_keyboard.length, 10);
assert.strictEqual(markup.inline_keyboard[9][0].callback_data, '/hz HAMZAWE_RECOVER_BOOKING');

const slotMarkup = adapter.buildReplyMarkup({
  interactiveButtons: [{
    id: 'RESCHEDULE_SELECT_SLOT:SLT_1',
    title: 'الأربعاء 09-12-2026',
    description: 'الباص رقم 7'
  }]
});
assert.ok(slotMarkup.inline_keyboard[0][0].text.includes('الأربعاء 09-12-2026'));
assert.ok(slotMarkup.inline_keyboard[0][0].text.includes('الباص رقم 7'));

const recoveryMarkup = adapter.buildReplyMarkup({
  interactiveButtons: [{ id: 'HAMZAWE_RECOVER_BOOKING', title: 'إعادة بدء الحجز' }]
});
const suppressed = adapter.sendMessage('123456789', 'اختر خياراً', recoveryMarkup, 'rp_suppressed', {
  suppressOneTapNote: true
});
assert.strictEqual(suppressed.ok, true);
assert.strictEqual(sent[sent.length - 1].text.includes('يرجى الضغط على الزر مرة واحدة فقط'), false);
const defaultSend = adapter.sendMessage('123456789', 'رسالة عامة', recoveryMarkup, 'rp_default');
assert.strictEqual(defaultSend.ok, true);
assert.strictEqual(sent[sent.length - 1].text.includes('يرجى الضغط على الزر مرة واحدة فقط'), true,
  'unrelated Telegram keyboard messages keep the existing note');

let capturedPolicy = null;
adapter.isEnabled = () => true;
adapter.buildReplyMarkup = () => recoveryMarkup;
adapter.sendMessage = function() {
  capturedPolicy = arguments[4];
  return sandbox.Result.ok({});
};
policy.sendReply('9647000000000', 'إعادة بدء الحجز', {
  suppressOneTapNote: true,
  interactiveButtons: [{ id: 'HAMZAWE_RECOVER_BOOKING', title: 'إعادة بدء الحجز' }]
}, { channel: 'TELEGRAM', externalId: '123456789', requestKey: 'policy_1' });
assert.strictEqual(capturedPolicy.suppressOneTapNote, true);
capturedPolicy = 'unset';
policy.sendReply('9647000000000', 'رسالة عامة', {
  interactiveButtons: [{ id: 'HAMZAWE_CONFIRM', title: 'تأكيد' }]
}, { channel: 'TELEGRAM', externalId: '123456789', requestKey: 'policy_2' });
assert.strictEqual(capturedPolicy, undefined);
console.log('PASS: Telegram ten-row reschedule markup and scoped one-tap note suppression');
