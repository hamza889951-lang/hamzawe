'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const SOURCE = fs.readFileSync(path.resolve(__dirname, '../Application/MessagingPolicyService.js'), 'utf8');

function createEnv(options) {
  const state = {
    telegramEnabled: true,
    bindingResult: null,
    telegramResult: { ok: true, data: { telegramMessageId: 123, duplicate: false } },
    telegramCalls: 0,
    whatsappTextCalls: 0,
    whatsappTemplateCalls: 0,
    logs: []
  };
  Object.assign(state, options || {});

  const sandbox = {
    Result: {
      ok: function(data) { return { ok: true, data: data }; },
      fail: function(code, message, details) { return { ok: false, error: { code: code, message: message, details: details || null } }; }
    },
    Clock: { now: function() { return new Date('2026-12-05T12:00:00Z'); } },
    TelegramAdapter: {
      isEnabled: function() { return state.telegramEnabled; },
      buildReplyMarkup: function(options) { return options || null; },
      sendMessage: function() {
        state.telegramCalls++;
        return state.telegramResult;
      }
    },
    ChannelBindingRepository: {
      CHANNELS: { TELEGRAM: 'TELEGRAM' },
      findActiveByPhone: function(channel, phone) {
        assert.strictEqual(channel, 'TELEGRAM');
        assert.strictEqual(phone, '9647001111111');
        return state.bindingResult || sandbox.Result.ok({ externalId: '1222367779' });
      }
    },
    WhatsAppAdapter: {
      sendText: function() {
        state.whatsappTextCalls++;
        return sandbox.Result.ok({ channel: 'WHATSAPP' });
      },
      sendTemplate: function() {
        state.whatsappTemplateCalls++;
        return sandbox.Result.ok({ channel: 'WHATSAPP', template: true });
      }
    },
    WhatsAppTemplateRepository: {
      getTemplate: function() { return sandbox.Result.ok({ data: null, name: 'template', language: 'en', parameters: [], buttonPayloads: [] }); }
    },
    ConversationRepository: {
      findByPhone: function() { return { last_inbound_at_ms: String(Date.parse('2026-12-05T11:00:00Z')) }; }
    },
    LogRepository: { write: function(entry) { state.logs.push(entry); } },
    ULID: { generate: function() { return 'ULID-TEST'; } }
  };

  vm.runInNewContext(SOURCE + '\nthis.policy = MessagingPolicyService;', sandbox);
  return { policy: sandbox.policy, state: state, sandbox: sandbox };
}

const tests = [];
function test(name, fn) { tests.push({ name: name, fn: fn }); }

test('MPT-01 — successful Telegram delivery suppresses WhatsApp', function() {
  const env = createEnv();
  const result = env.policy.sendProactive('9647001111111', 'Reminder', { kind: 'REMINDER' });
  assert.strictEqual(result.ok, true);
  assert.strictEqual(env.state.telegramCalls, 1);
  assert.strictEqual(env.state.whatsappTextCalls, 0);
});

test('MPT-02 — no binding or unreadable binding means no Telegram attempt and safe WhatsApp fallback', function() {
  const noBinding = createEnv({ bindingResult: { ok: true, data: null } });
  assert.strictEqual(noBinding.policy.sendProactive('9647001111111', 'Reminder', { kind: 'REMINDER' }).ok, true);
  assert.strictEqual(noBinding.state.telegramCalls, 0);
  assert.strictEqual(noBinding.state.whatsappTextCalls, 1);

  const unreadable = createEnv({ bindingResult: { ok: false, error: { code: 'BINDING_READ_FAILED' } } });
  assert.strictEqual(unreadable.policy.sendProactive('9647001111111', 'Reminder', { kind: 'REMINDER' }).ok, true);
  assert.strictEqual(unreadable.state.telegramCalls, 0);
  assert.strictEqual(unreadable.state.whatsappTextCalls, 1);
});

test('MPT-03 — explicit Telegram rejection or blocked bot permits WhatsApp fallback', function() {
  ['TELEGRAM_HUB_REJECTED', 'TELEGRAM_BOT_BLOCKED'].forEach(function(code) {
    const env = createEnv({
      telegramResult: { ok: false, error: { code: code, message: 'definite rejection' } }
    });
    const result = env.policy.sendProactive('9647001111111', 'Reminder', { kind: 'REMINDER' });
    assert.strictEqual(result.ok, true);
    assert.strictEqual(env.state.telegramCalls, 1);
    assert.strictEqual(env.state.whatsappTextCalls, 1);
  });
});

test('MPT-04 — ambiguous Telegram outcome suppresses WhatsApp and returns explicit uncertainty', function() {
  ['TELEGRAM_HUB_UNREACHABLE', 'TELEGRAM_HUB_BAD_RESPONSE', 'UNKNOWN_PROVIDER_OUTCOME'].forEach(function(code) {
    const env = createEnv({
      telegramResult: { ok: false, error: { code: code, message: 'ambiguous' } }
    });
    const result = env.policy.sendProactive('9647001111111', 'Reminder', { kind: 'REMINDER' });
    assert.strictEqual(result.ok, false);
    assert.strictEqual(result.error.code, 'TELEGRAM_PROACTIVE_OUTCOME_UNKNOWN');
    assert.strictEqual(env.state.telegramCalls, 1);
    assert.strictEqual(env.state.whatsappTextCalls, 0);
  });
});

test('MPT-05 — missing Telegram configuration is not attempted and may use WhatsApp', function() {
  const env = createEnv({
    telegramResult: { ok: false, error: { code: 'TELEGRAM_NOT_CONFIGURED', message: 'missing config' } }
  });
  assert.strictEqual(env.policy.sendProactive('9647001111111', 'Reminder', { kind: 'REMINDER' }).ok, true);
  assert.strictEqual(env.state.whatsappTextCalls, 1);
});

test('MPT-06 — staff/operations notifications remain WhatsApp-only', function() {
  const env = createEnv();
  assert.strictEqual(env.policy.sendProactive('9647001111111', 'Ops', { kind: 'OPS_LIVENESS' }).ok, true);
  assert.strictEqual(env.state.telegramCalls, 0);
  assert.strictEqual(env.state.whatsappTextCalls, 1);
});

let failures = 0;
tests.forEach(function(entry) {
  try {
    entry.fn();
    process.stdout.write('PASS ' + entry.name + '\n');
  } catch (error) {
    failures++;
    process.stderr.write('FAIL ' + entry.name + '\n' + (error.stack || error.message) + '\n');
  }
});
process.stdout.write('\n' + (tests.length - failures) + '/' + tests.length + ' Telegram fallback policy tests passed\n');
if (failures) process.exitCode = 1;
