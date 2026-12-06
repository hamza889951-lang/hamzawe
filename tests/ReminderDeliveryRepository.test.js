'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const root = path.resolve(__dirname, '..');
const headers = [
  'reminder_key', 'record_type', 'slot_id', 'calendar_event_id',
  'reminder_kind', 'scheduled_for_ms', 'state', 'attempt_count',
  'claimed_at_ms', 'updated_at_ms', 'provider', 'provider_message_id',
  'error_code', 'retryable', 'schema_version', 'cutover_at_ms'
];
const rows = [];
let failAppend = false;
let headerReadCalls = 0;
let failUpdate = false;
let failStateWrite = false;
const nowMs = Date.parse('2026-10-14T08:00:00.000Z');

const sandbox = vm.createContext({});
sandbox.Result = {
  ok: function(data) { return { ok: true, data: data, error: null }; },
  fail: function(code, message, details) {
    return { ok: false, data: null, error: { code: code, message: message, details: details || null } };
  }
};
sandbox.Clock = { now: function() { return new Date(nowMs); } };
sandbox.Config = {
  SYSTEM_POLICY: { REMINDER_LEAD_MINUTES: 240 },
  VOCABULARY: { STATUS: { CONFIRMED: 'CONFIRMED' }, SHEETS: { REMINDER_DELIVERIES: 'ReminderDeliveries' } }
};
sandbox.LegacySlotTimeParser = { toComparableTime: function(value) { return Date.parse(value); } };
sandbox.ReminderService = { _isReminderAlreadySent: function(value) {
  return value === true || String(value || '').toUpperCase() === 'TRUE';
} };
sandbox.SlotRepository = {
  slot: null,
  findByIdResult: function(id) {
    return this.slot && this.slot.slot_id === id
      ? sandbox.Result.ok(this.slot)
      : sandbox.Result.ok(null);
  },
  isOperationallyAvailable: function(value) { return value === true || value === 'TRUE'; }
};
sandbox.Lock = { runExclusive: function(key, fn) {
  try { return fn(); } catch (e) { return sandbox.Result.fail('LOCK_TEST_ERROR', e.message); }
} };
sandbox.Utilities = {
  DigestAlgorithm: { SHA_256: 'SHA_256' },
  Charset: { UTF_8: 'UTF_8' },
  computeDigest: function(algorithm, value) {
    // Deterministic test digest; production uses Apps Script SHA-256.
    let hash = 2166136261;
    for (let i = 0; i < value.length; i++) hash = Math.imul(hash ^ value.charCodeAt(i), 16777619);
    return Array.from({ length: 32 }, function(_, i) { return (hash >>> ((i % 4) * 8)) & 255; });
  }
};
sandbox.GoogleSheets = {
  getHeaders: function() { headerReadCalls++; return headers.slice(); },
  getAllRows: function() { return rows.map(function(row, index) {
    return Object.assign({ _rowNumber: index + 2 }, row);
  }); },
  findRowsByColumnValue: function(sheet, column, value, cap) {
    const matches = rows.filter(function(row) { return String(row[column]) === String(value); });
    return { rows: matches.slice(0, cap), truncated: matches.length > cap };
  },
  appendRow: function(sheet, row) {
    if (failAppend) throw new Error('append injected failure');
    rows.push(Object.assign({}, row));
  },
  updateRowByColumn: function(sheet, column, value, fields) {
    if (failUpdate || (failStateWrite && Object.prototype.hasOwnProperty.call(fields, 'state'))) throw new Error('update injected failure');
    const row = rows.find(function(item) { return String(item[column]) === String(value); });
    if (!row) return false;
    Object.assign(row, fields);
    return true;
  }
};

vm.runInContext(
  fs.readFileSync(path.join(root, 'Repositories/ReminderDeliveryRepository.js'), 'utf8') +
    '\nthis.Repository = ReminderDeliveryRepository;',
  sandbox,
  { filename: 'ReminderDeliveryRepository.js' }
);
const repoApi = sandbox.Repository;
let total = 0, passed = 0;
function test(name, fn) {
  total++;
  try { fn(); passed++; console.log('PASS', name); }
  catch (e) { console.error('FAIL', name); console.error(e.stack || e); process.exitCode = 1; }
}
function reset() {
  rows.length = 0;
  failAppend = false;
  headerReadCalls = 0;
  repoApi.beginExecution();
  failUpdate = false;
  failStateWrite = false;
  rows.push({
    reminder_key: '__META__', record_type: 'META', state: 'READY',
    schema_version: '1', cutover_at_ms: String(nowMs - 24 * 60 * 60 * 1000)
  });
  sandbox.SlotRepository.slot = {
    slot_id: 'slot-1', calendar_event_id: 'event-1',
    sort_key: '2026-10-14T10:00:00.000Z',
    status: 'CONFIRMED', is_available: true, Reminder_sent: ''
  };
}

test('identity is stable and binds slot, event, reminder kind and appointment instant', function() {
  reset();
  const first = repoApi.buildIdentity(sandbox.SlotRepository.slot);
  const again = repoApi.buildIdentity(Object.assign({}, sandbox.SlotRepository.slot, { phone: 'changed' }));
  assert.strictEqual(first.ok, true);
  assert.strictEqual(first.data.reminderKey, again.data.reminderKey);
  const changedEvent = repoApi.buildIdentity(Object.assign({}, sandbox.SlotRepository.slot, { calendar_event_id: 'event-2' }));
  assert.notStrictEqual(first.data.reminderKey, changedEvent.data.reminderKey);
  const changedTime = repoApi.buildIdentity(Object.assign({}, sandbox.SlotRepository.slot, { sort_key: '2026-10-14T10:30:00.000Z' }));
  assert.notStrictEqual(first.data.reminderKey, changedTime.data.reminderKey);
});

test('missing ledger metadata fails closed', function() {
  reset();
  rows.shift();
  const result = repoApi.claim('slot-1', nowMs);
  assert.strictEqual(result.ok, false);
  assert.strictEqual(result.error.code, 'REMINDER_LEDGER_NOT_READY');
});

test('missing schema header fails closed', function() {
  reset();
  const original = sandbox.GoogleSheets.getHeaders;
  sandbox.GoogleSheets.getHeaders = function() { return headers.filter(function(h) { return h !== 'calendar_event_id'; }); };
  const result = repoApi.claim('slot-1', nowMs);
  sandbox.GoogleSheets.getHeaders = original;
  assert.strictEqual(result.ok, false);
  assert.strictEqual(result.error.code, 'REMINDER_LEDGER_SCHEMA_INVALID');
});

test('future cutover timestamp fails closed before any delivery claim', function() {
  reset();
  rows[0].cutover_at_ms = String(nowMs + 60 * 60 * 1000);
  const result = repoApi.claim('slot-1', nowMs);
  assert.strictEqual(result.ok, false);
  assert.strictEqual(result.error.code, 'REMINDER_LEDGER_CUTOVER_IN_FUTURE');
  assert.strictEqual(rows.filter(function(row) { return row.record_type === 'DELIVERY'; }).length, 0);
});

test('legacy appointment eligible at cutover is suppressed even without a seed row', function() {
  reset();
  rows[0].cutover_at_ms = String(nowMs - 60 * 60 * 1000);
  const result = repoApi.claim('slot-1', nowMs);
  assert.strictEqual(result.ok, true);
  assert.strictEqual(result.data.claimed, false);
  assert.strictEqual(result.data.state, 'LEGACY_UNKNOWN');
  const legacy = rows.find(function(row) { return row.record_type === 'DELIVERY'; });
  assert.strictEqual(legacy.state, 'LEGACY_UNKNOWN');
  assert.strictEqual(legacy.error_code, 'LEGACY_CUTOVER_WINDOW');
  assert.strictEqual(repoApi.claim('slot-1', nowMs + 60000).data.claimed, false);
  assert.strictEqual(rows.filter(function(row) { return row.record_type === 'DELIVERY'; }).length, 1);
});

test('first claim persists IN_PROGRESS and a repeated claim is suppressed', function() {
  reset();
  const first = repoApi.claim('slot-1', nowMs);
  const second = repoApi.claim('slot-1', nowMs);
  assert.strictEqual(first.ok, true);
  assert.strictEqual(first.data.claimed, true);
  assert.strictEqual(second.ok, true);
  assert.strictEqual(second.data.claimed, false);
  assert.strictEqual(rows.filter(function(r) { return r.record_type === 'DELIVERY'; }).length, 1);
  assert.strictEqual(rows[1].state, 'IN_PROGRESS');
});

test('schema validation is cached only within one reminder execution', function() {
  reset();
  const claim = repoApi.claim('slot-1', nowMs);
  assert.strictEqual(claim.ok, true);
  assert.strictEqual(headerReadCalls, 1);
  repoApi.transition(claim.data.identity.reminderKey, 'UNKNOWN');
  assert.strictEqual(headerReadCalls, 1);
  repoApi.beginExecution();
  repoApi.claim('slot-1', nowMs);
  assert.strictEqual(headerReadCalls, 2);
});

test('append failure prevents provider claim', function() {
  reset();
  failAppend = true;
  const result = repoApi.claim('slot-1', nowMs);
  assert.strictEqual(result.ok, false);
  assert.strictEqual(result.error.code, 'REMINDER_CLAIM_WRITE_FAILED');
  assert.strictEqual(rows.length, 1);
});

test('UNKNOWN is terminal and cannot be claimed again', function() {
  reset();
  const claim = repoApi.claim('slot-1', nowMs);
  assert.strictEqual(claim.data.claimed, true);
  assert.strictEqual(repoApi.transition(claim.data.identity.reminderKey, 'UNKNOWN').ok, true);
  const retry = repoApi.claim('slot-1', nowMs + 60000);
  assert.strictEqual(retry.ok, true);
  assert.strictEqual(retry.data.claimed, false);
  assert.strictEqual(retry.data.state, 'UNKNOWN');
});

test('SENT is terminal and cannot be claimed again', function() {
  reset();
  const claim = repoApi.claim('slot-1', nowMs);
  const key = claim.data.identity.reminderKey;
  assert.strictEqual(repoApi.transition(key, 'SENT', { provider_message_id: 'wamid.1' }).ok, true);
  assert.strictEqual(repoApi.claim('slot-1', nowMs).data.claimed, false);
});

test('only retryable FAILED may be reclaimed', function() {
  reset();
  const claim = repoApi.claim('slot-1', nowMs);
  const key = claim.data.identity.reminderKey;
  assert.strictEqual(repoApi.transition(key, 'FAILED', { retryable: false }).ok, true);
  assert.strictEqual(repoApi.claim('slot-1', nowMs + 1000).data.claimed, false);
  // Recreate a distinct operation whose failure was positively classified retryable.
  rows.pop();
  const retryableClaim = repoApi.claim('slot-1', nowMs);
  const retryableKey = retryableClaim.data.identity.reminderKey;
  assert.strictEqual(repoApi.transition(retryableKey, 'FAILED', { retryable: true }).ok, true);
  const retried = repoApi.claim('slot-1', nowMs + 2000);
  assert.strictEqual(retried.ok, true);
  assert.strictEqual(retried.data.claimed, true);
  assert.strictEqual(retried.data.attempt, 2);
});

test('stale IN_PROGRESS remains non-retryable regardless of age', function() {
  reset();
  const claim = repoApi.claim('slot-1', nowMs);
  const retry = repoApi.claim('slot-1', nowMs + 60 * 60 * 1000);
  assert.strictEqual(retry.data.claimed, false);
  assert.strictEqual(retry.data.state, 'IN_PROGRESS');
});

test('duplicate reminder keys fail closed', function() {
  reset();
  const claim = repoApi.claim('slot-1', nowMs);
  rows.push(Object.assign({}, rows[1]));
  const duplicate = repoApi.claim('slot-1', nowMs);
  assert.strictEqual(duplicate.ok, false);
  assert.strictEqual(duplicate.error.code, 'REMINDER_LEDGER_DUPLICATE_KEY');
});

test('provider state write failure leaves IN_PROGRESS as a suppression barrier', function() {
  reset();
  const claim = repoApi.claim('slot-1', nowMs);
  failUpdate = true;
  const transition = repoApi.transition(claim.data.identity.reminderKey, 'SENT', {
    provider_message_id: 'wamid.1'
  });
  failUpdate = false;
  assert.strictEqual(transition.ok, false);
  const retry = repoApi.claim('slot-1', nowMs + 1000);
  assert.strictEqual(retry.data.claimed, false);
  assert.strictEqual(retry.data.state, 'IN_PROGRESS');
});

test('terminal state is written last so partial evidence writes retain IN_PROGRESS', function() {
  reset();
  const claim = repoApi.claim('slot-1', nowMs);
  failStateWrite = true;
  const transition = repoApi.transition(claim.data.identity.reminderKey, 'SENT', {
    provider: 'META_CLOUD', provider_message_id: 'wamid.1', retryable: false
  });
  failStateWrite = false;
  assert.strictEqual(transition.ok, false);
  const record = rows.find(function(row) { return row.record_type === 'DELIVERY'; });
  assert.strictEqual(record.state, 'IN_PROGRESS');
  assert.strictEqual(record.provider_message_id, 'wamid.1');
  assert.strictEqual(repoApi.claim('slot-1', nowMs + 1000).data.claimed, false);
});

test('canceled or rescheduled slot cannot be claimed', function() {
  reset();
  sandbox.SlotRepository.slot.status = 'CANCELLED';
  assert.strictEqual(repoApi.claim('slot-1', nowMs).data.claimed, false);
  sandbox.SlotRepository.slot.status = 'CONFIRMED';
  sandbox.SlotRepository.slot.sort_key = '2026-10-14T11:00:00.000Z';
  assert.strictEqual(repoApi.claim('slot-1', nowMs).data.claimed, true);
});

if (process.exitCode !== 1) console.log(passed + '/' + total + ' PASS');
