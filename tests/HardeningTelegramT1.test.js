'use strict';

/**
 * HardeningTelegramT1.test.js — Telegram gateway contract, batch T1
 * (channel plumbing; NO Telegram behavior).
 *
 * Proves, over the REAL Core/Router.js and the REAL Webhook.js:
 *
 *   R — Router: Doctor Control is reachable on the traditional channel only.
 *        No `channel` (legacy callers) and 'WHATSAPP' behave exactly as
 *        before; any other declared channel (or a non-string one) skips the
 *        doctor gate and routes as a patient, even for the doctor's number.
 *   W — Webhook: the WhatsApp path is behaviorally identical (claim, Router,
 *        inbound metadata, reply). A foreign channel is refused before
 *        idempotency / Router / metadata / reply, with a PII-free log row.
 *   S — Structural: Router stays provider-neutral; the WhatsApp reply path
 *        and the Router context shape for legacy parsers are untouched.
 */

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.resolve(__dirname, '..');

const DOCTOR_PHONE = '9647001111111';
const PATIENT_PHONE = '9647001111112';

function stripComments(source) {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/^\s*\/\/.*$/gm, '');
}

// ═══════════════════════════════════════════════════════════════
// Router sandbox — real Router + real M4-A boundary over small stubs
// ═══════════════════════════════════════════════════════════════

function createRouterSandbox() {
  const sandbox = vm.createContext({ console: console });
  const state = { doctorChecks: [], doctorEntries: [], patientCalls: [] };

  function load(rel, name) {
    const src = fs.readFileSync(path.join(ROOT, rel), 'utf8');
    vm.runInContext(src + '\nthis.' + name + ' = ' + name + ';', sandbox, { filename: rel });
  }

  load('Result.js', 'Result');
  load('Config.js', 'Config');
  load('Utils/PhoneUtils.js', 'PhoneUtils');
  load('Core/Router.js', 'Router');

  // The doctor boundary is stubbed so we can observe whether the Router
  // even consults it; identity semantics are covered by HardeningM4A.
  sandbox.DoctorAuthorizationService = {
    authorizeDoctor: function(phone) {
      state.doctorChecks.push(phone);
      return sandbox.Result.ok({ authorized: phone === DOCTOR_PHONE, actorType: 'DOCTOR' });
    }
  };
  sandbox.DoctorControlEntry = {
    enter: function(actor) {
      state.doctorEntries.push(actor);
      return sandbox.Result.ok({ entryStatus: 'ENTERED', controlContext: { actor: actor } });
    }
  };
  sandbox.DoctorControlInteractionService = {
    handle: function() {
      return sandbox.Result.ok({ reply: 'DOCTOR_CONTROL_REPLY', conversationState: 'MENU_MAIN' });
    }
  };
  sandbox.ConversationRepository = {
    findByPhone: function() { return null; }
  };
  sandbox.BookingService = {
    handleIncomingMessage: function(phone, message) {
      state.patientCalls.push({ phone: phone, message: message });
      return sandbox.Result.ok({ reply: 'PATIENT_REPLY', conversationState: 'MENU_MAIN' });
    },
    handleIncomingMessageFromRouter: function(phone, message) {
      return this.handleIncomingMessage(phone, message);
    },
    handleBookedFallback: function() { return sandbox.Result.ok({ reply: 'BOOKED_FALLBACK' }); },
    handleUnsupportedRouterState: function(phone) { return this.handleIncomingMessage(phone, 'unsupported'); }
  };

  return { sandbox: sandbox, state: state };
}

const router = createRouterSandbox();

function resetRouter() {
  router.state.doctorChecks = [];
  router.state.doctorEntries = [];
  router.state.patientCalls = [];
}

// ═══════════════════════════════════════════════════════════════
// Webhook sandbox — real Webhook.js over recording mocks
// ═══════════════════════════════════════════════════════════════

function runWebhook(parsed, rawBody) {
  const state = {
    claims: [], dispatched: [], inbound: [], replies: [], logs: []
  };
  const context = {
    WhatsAppAdapter: { parseIncomingPayload: function() { return parsed; } },
    Clock: { now: function() { return new Date('2026-11-14T10:00:00Z'); } },
    LogRepository: { write: function(row) { state.logs.push(row); } },
    ProcessedMessagesService: {
      claim: function(id, phone, message) {
        state.claims.push({ id: id, phone: phone, message: message });
        return { ok: true, data: { status: 'CLAIMED' } };
      }
    },
    Router: {
      dispatch: function(input) {
        state.dispatched.push(input);
        return { ok: true, data: { reply: 'REPLY_TEXT', deliveryOptions: { interactiveButtons: [] } } };
      }
    },
    ConversationRepository: {
      recordInboundMessage: function(phone, id, ts) {
        state.inbound.push({ phone: phone, id: id, ts: ts });
        return { ok: true };
      }
    },
    MessagingPolicyService: {
      sendReply: function(phone, reply, options) {
        state.replies.push({ phone: phone, reply: reply, options: options });
        return { ok: true };
      }
    },
    ContentService: { createTextOutput: function(value) { return { value: value }; } }
  };
  vm.runInNewContext(fs.readFileSync(path.join(ROOT, 'Webhook.js'), 'utf8'), context);
  const response = context.doPost({ postData: { contents: rawBody === undefined ? '{}' : rawBody } });
  return { response: response, state: state };
}

function baseEvent(extra) {
  const event = {
    eventType: 'MESSAGE',
    messageType: 'TEXT',
    phone: PATIENT_PHONE,
    message: 'hello',
    messageId: 'wamid.T1-1',
    timestampMs: 1794650000000
  };
  Object.keys(extra || {}).forEach(function(k) { event[k] = extra[k]; });
  return event;
}

// ═══════════════════════════════════════════════════════════════
// Runner
// ═══════════════════════════════════════════════════════════════

const tests = [];
function test(name, fn) { tests.push({ name: name, fn: fn }); }

// ─────────────────────────────────────────────────────────────
// R — Router
// ─────────────────────────────────────────────────────────────

test('T1-R1 — no channel: doctor gate runs exactly as before (doctor reaches Doctor Control)', function() {
  resetRouter();
  const r = router.sandbox.Router.dispatch({ phone: DOCTOR_PHONE, message: '1' });
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.data.reply, 'DOCTOR_CONTROL_REPLY');
  assert.deepStrictEqual(router.state.doctorChecks, [DOCTOR_PHONE]);
  assert.strictEqual(router.state.patientCalls.length, 0);
});

test('T1-R2 — channel WHATSAPP: identical to no channel', function() {
  resetRouter();
  const r = router.sandbox.Router.dispatch({ phone: DOCTOR_PHONE, message: '1', channel: 'WHATSAPP' });
  assert.strictEqual(r.data.reply, 'DOCTOR_CONTROL_REPLY');
  assert.deepStrictEqual(router.state.doctorChecks, [DOCTOR_PHONE]);
});

test('T1-R3 — null / empty channel is treated as the traditional channel (legacy callers)', function() {
  [null, ''].forEach(function(value) {
    resetRouter();
    const r = router.sandbox.Router.dispatch({ phone: DOCTOR_PHONE, message: '1', channel: value });
    assert.strictEqual(r.data.reply, 'DOCTOR_CONTROL_REPLY', 'channel=' + JSON.stringify(value));
    assert.deepStrictEqual(router.state.doctorChecks, [DOCTOR_PHONE]);
  });
});

test('T1-R4 — channel TELEGRAM: the doctor gate is never consulted, even for the doctor number', function() {
  resetRouter();
  const r = router.sandbox.Router.dispatch({ phone: DOCTOR_PHONE, message: '1', channel: 'TELEGRAM' });
  assert.strictEqual(r.ok, true);
  assert.deepStrictEqual(router.state.doctorChecks, [], 'authorizeDoctor must not be called');
  assert.deepStrictEqual(router.state.doctorEntries, [], 'DoctorControlEntry must not be entered');
  assert.notStrictEqual(r.data.reply, 'DOCTOR_CONTROL_REPLY');
});

test('T1-R5 — a foreign channel routes as a patient through the normal patient flow', function() {
  resetRouter();
  const r = router.sandbox.Router.dispatch({ phone: DOCTOR_PHONE, message: 'hello', channel: 'TELEGRAM' });
  assert.strictEqual(r.data.reply, 'PATIENT_REPLY');
  assert.strictEqual(router.state.patientCalls.length, 1);
  assert.strictEqual(router.state.patientCalls[0].phone, DOCTOR_PHONE);
});

test('T1-R6 — fail-closed: unknown or non-string channel values also skip the doctor gate', function() {
  [' whatsapp', 'whatsapp', 'SMS', 'TELEGRAM', 0, 1, false, true, {}, []].forEach(function(value) {
    resetRouter();
    const r = router.sandbox.Router.dispatch({ phone: DOCTOR_PHONE, message: '1', channel: value });
    assert.strictEqual(r.ok, true, 'channel=' + JSON.stringify(value));
    assert.deepStrictEqual(router.state.doctorChecks, [], 'channel=' + JSON.stringify(value));
    assert.strictEqual(r.data.reply, 'PATIENT_REPLY', 'channel=' + JSON.stringify(value));
  });
});

test('T1-R7 — non-doctor patients are unaffected by the channel value', function() {
  ['WHATSAPP', 'TELEGRAM', undefined].forEach(function(value) {
    resetRouter();
    const ctx = { phone: PATIENT_PHONE, message: 'hello' };
    if (value !== undefined) ctx.channel = value;
    const r = router.sandbox.Router.dispatch(ctx);
    assert.strictEqual(r.data.reply, 'PATIENT_REPLY');
  });
});

test('T1-R8 — Router input validation is unchanged', function() {
  resetRouter();
  assert.strictEqual(router.sandbox.Router.dispatch(null).ok, false);
  assert.strictEqual(router.sandbox.Router.dispatch({ message: 'x', channel: 'TELEGRAM' }).ok, false);
  assert.strictEqual(router.sandbox.Router.dispatch({ phone: '', message: 'x' }).ok, false);
});

// ─────────────────────────────────────────────────────────────
// W — Webhook
// ─────────────────────────────────────────────────────────────

test('T1-W1 — legacy event without channel: claim, Router, inbound metadata, reply — and no channel key in the Router context', function() {
  const out = runWebhook(baseEvent());
  assert.strictEqual(out.response.value, 'OK');
  assert.strictEqual(out.state.claims.length, 1);
  assert.strictEqual(out.state.dispatched.length, 1);
  assert.deepStrictEqual(Object.keys(out.state.dispatched[0]).sort(),
    ['message', 'messageId', 'phone', 'timestampMs']);
  assert.strictEqual(out.state.inbound.length, 1);
  assert.strictEqual(out.state.replies.length, 1);
  assert.strictEqual(out.state.replies[0].phone, PATIENT_PHONE);
  assert.strictEqual(out.state.replies[0].reply, 'REPLY_TEXT');
});

test('T1-W2 — channel WHATSAPP: same flow, and the channel reaches the Router', function() {
  const out = runWebhook(baseEvent({ channel: 'WHATSAPP', provider: 'META_CLOUD' }));
  assert.strictEqual(out.response.value, 'OK');
  assert.strictEqual(out.state.claims.length, 1);
  assert.strictEqual(out.state.dispatched.length, 1);
  assert.strictEqual(out.state.dispatched[0].channel, 'WHATSAPP');
  assert.strictEqual(out.state.inbound.length, 1);
  assert.strictEqual(out.state.replies.length, 1);
});

test('T1-W3 — channel TELEGRAM is refused: no claim, no Router, no inbound metadata, no reply', function() {
  const out = runWebhook(baseEvent({ channel: 'TELEGRAM', messageId: 'tg_1_2' }));
  assert.strictEqual(out.response.value, 'OK');
  assert.strictEqual(out.state.claims.length, 0, 'idempotency claim must not be taken');
  assert.strictEqual(out.state.dispatched.length, 0, 'Router must not be reached');
  assert.strictEqual(out.state.inbound.length, 0, 'last_inbound_at_ms must not be touched');
  assert.strictEqual(out.state.replies.length, 0, 'no WhatsApp reply to a foreign channel');
});

test('T1-W4 — the refusal log row is PII-free and names the channel', function() {
  const out = runWebhook(baseEvent({ channel: 'TELEGRAM' }));
  assert.strictEqual(out.state.logs.length, 1);
  const row = out.state.logs[0];
  assert.strictEqual(row.command, 'WEBHOOK_CHANNEL_UNSUPPORTED');
  assert.strictEqual(row.phone, '');
  assert.strictEqual(row.success, true);
  assert.deepStrictEqual(JSON.parse(row.error), { channel: 'TELEGRAM' });
  assert.strictEqual(JSON.stringify(row).indexOf(PATIENT_PHONE), -1, 'phone must not leak into the log');
});

test('T1-W5 — unknown or odd channel values are refused too; an oversized one is truncated in the log', function() {
  ['SMS', 'telegram', 'x'.repeat(200)].forEach(function(value) {
    const out = runWebhook(baseEvent({ channel: value }));
    assert.strictEqual(out.state.claims.length, 0, 'channel=' + value.slice(0, 20));
    assert.strictEqual(out.state.dispatched.length, 0);
    assert.strictEqual(out.state.replies.length, 0);
    assert.ok(JSON.parse(out.state.logs[0].error).channel.length <= 40);
  });
});

test('T1-W6 — STATUS events and parse failures behave exactly as before', function() {
  const status = runWebhook({ eventType: 'STATUS', channel: 'TELEGRAM' });
  assert.strictEqual(status.response.value, 'OK');
  assert.strictEqual(status.state.logs[0].command, 'WEBHOOK_STATUS_IGNORED');

  const failed = runWebhook(null);
  assert.strictEqual(failed.response.value, 'IGNORED');
  assert.strictEqual(failed.state.logs[0].command, 'WEBHOOK_PARSE_FAILED');
});

test('T1-W6b — malformed WhatsApp payload diagnostics never persist raw patient data', function() {
  const sentinel = 'PATIENT-SECRET-9647001234567';
  const out = runWebhook(null, sentinel);
  assert.strictEqual(out.response.value, 'IGNORED');
  assert.strictEqual(out.state.logs.length, 1);
  assert.strictEqual(out.state.logs[0].error, 'INVALID_OR_UNVERIFIED_ENVELOPE');
  assert.strictEqual(JSON.stringify(out.state.logs).indexOf(sentinel), -1);
  assert.strictEqual(JSON.stringify(out.state.logs).indexOf('9647001234567'), -1);
});

test('T1-W7 — unsupported WhatsApp message types still hit the existing allowlist, unchanged', function() {
  const out = runWebhook(baseEvent({ messageType: 'IMAGE' }));
  assert.strictEqual(out.response.value, 'OK');
  assert.strictEqual(out.state.logs[0].command, 'WEBHOOK_UNSUPPORTED_MESSAGE');
  assert.strictEqual(out.state.claims.length, 0);
});

test('T1-W8 — a duplicate WhatsApp event still stops after the claim (no Router, no reply)', function() {
  const state = { dispatched: 0, replies: 0 };
  const context = {
    WhatsAppAdapter: { parseIncomingPayload: function() { return baseEvent({ channel: 'WHATSAPP' }); } },
    Clock: { now: function() { return new Date('2026-11-14T10:00:00Z'); } },
    LogRepository: { write: function() {} },
    ProcessedMessagesService: { claim: function() { return { ok: true, data: { status: 'DUPLICATE' } }; } },
    Router: { dispatch: function() { state.dispatched += 1; return { ok: true, data: {} }; } },
    ConversationRepository: { recordInboundMessage: function() { return { ok: true }; } },
    MessagingPolicyService: { sendReply: function() { state.replies += 1; return { ok: true }; } },
    ContentService: { createTextOutput: function(v) { return { value: v }; } }
  };
  vm.runInNewContext(fs.readFileSync(path.join(ROOT, 'Webhook.js'), 'utf8'), context);
  const response = context.doPost({ postData: { contents: '{}' } });
  assert.strictEqual(response.value, 'OK');
  assert.strictEqual(state.dispatched, 0);
  assert.strictEqual(state.replies, 0);
});

// ─────────────────────────────────────────────────────────────
// S — Structural
// ─────────────────────────────────────────────────────────────

test('T1-S1 — Router stays provider-neutral (no adapter / Sheets / Calendar / Settings references)', function() {
  const code = stripComments(fs.readFileSync(path.join(ROOT, 'Core/Router.js'), 'utf8'));
  [
    /GoogleSheets/, /SpreadsheetApp/, /GoogleCalendar/, /CalendarApp/, /UrlFetchApp/,
    /WhatsAppAdapter/, /TelegramAdapter/, /ultramsg|ultraMsg/i, /SettingsRepository/,
    /Availability/i, /SlotRepository/, /AppointmentRepository/, /Reminder/i,
    /PropertiesService/
  ].forEach(function(rx) {
    assert.strictEqual(rx.test(code), false, 'Router must not reference ' + rx);
  });
});

test('T1-S2 — the WhatsApp reply path in Webhook.js is untouched (sendReply still gets phone, reply, deliveryOptions only)', function() {
  const code = stripComments(fs.readFileSync(path.join(ROOT, 'Webhook.js'), 'utf8'));
  assert.ok(/MessagingPolicyService\.sendReply\(\s*parsed\.phone,\s*result\.data\.reply,\s*result\.data\.deliveryOptions \|\| null\s*\)/.test(code));
  assert.strictEqual((code.match(/WhatsAppAdapter\.parseIncomingPayload/g) || []).length, 1);
});

test('T1-S3 — the channel gate sits before the idempotency claim (a refused channel never consumes a claim)', function() {
  const code = stripComments(fs.readFileSync(path.join(ROOT, 'Webhook.js'), 'utf8'));
  const gate = code.indexOf('WEBHOOK_CHANNEL_UNSUPPORTED');
  const claim = code.indexOf('ProcessedMessagesService.claim');
  assert.ok(gate > -1 && claim > -1 && gate < claim);
});

test('T1-S4 — Webhook/Router embed no Telegram runtime details (no adapter, no Telegram API/URL, no Script Property); T4 adds only the TelegramWebhook entry', function() {
  ['Webhook.js', 'Core/Router.js'].forEach(function(rel) {
    const code = stripComments(fs.readFileSync(path.join(ROOT, rel), 'utf8'));
    assert.strictEqual(/api\.telegram\.org/i.test(code), false, rel);
    assert.strictEqual(/TelegramAdapter|TELEGRAM_ENABLED|getScriptProperties/.test(code), false, rel);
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
