'use strict';

/**
 * ReminderService reliability contract tests.
 * Run with: node tests/ReminderServiceReliability.test.js
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.resolve(__dirname, '..');
const sandbox = vm.createContext({ console: console });
const fixedNow = new Date('2026-10-14T08:00:00.000Z');
const logEntries = [];
let settingsReadCalls = 0;
let busCalculationCalls = 0;
let settingsReadFailure = null;
let busCalculationFailure = null;

sandbox.Result = {
  ok: function(data) { return { ok: true, data: data, error: null }; },
  fail: function(code, message, details) {
    return { ok: false, data: null, error: { code: code, message: message, details: details || null } };
  }
};
sandbox.Clock = { now: function() { return new Date(fixedNow.getTime()); } };
sandbox.DateUtils = {
  addMinutes: function(date, minutes) { return new Date(date.getTime() + minutes * 60000); },
  formatDateDisplay: function(date) { return String(date || 'date'); },
  normalizeTime: function(value) { return value || null; }
};
sandbox.Config = {
  SYSTEM_POLICY: { REMINDER_LEAD_MINUTES: 240 },
  VOCABULARY: { STATUS: { CONFIRMED: 'CONFIRMED' } }
};
sandbox.LegacySlotTimeParser = {
  toComparableTime: function(value) {
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
};
 sandbox.BusNumberCalculator = {
  fromSlot: function(slotValue, settingsSnapshot) {
    busCalculationCalls++;
    if (busCalculationFailure) return busCalculationFailure;
    if (!settingsSnapshot) return sandbox.Result.fail('BUS_CALC_ERROR', 'missing settings snapshot');
    return sandbox.Result.ok({ busNumber: 'B1' });
  }
};
sandbox.SettingsRepository = {
  getSettingsResult: function() {
    settingsReadCalls++;
    if (settingsReadFailure) return settingsReadFailure;
    return sandbox.Result.ok({ work_start: '09:00' });
  }
};
sandbox.SlotRepository = {
  rows: [],
  queryFailure: null,
  queryResult: function(predicate) {
    if (this.queryFailure) return this.queryFailure;
    return sandbox.Result.ok(this.rows.filter(predicate));
  },
  findByIdResult: function(slotId) {
    if (this.revalidationFailure) return this.revalidationFailure;
    const row = this.rows.find(function(item) { return item.slot_id === slotId; });
    return sandbox.Result.ok(row || null);
  },
  isOperationallyAvailable: function(value) { return value === true || value === 'TRUE'; },
  atomicUpdate: function(slotId, decision) {
    if (this.markBehavior) return this.markBehavior(slotId, decision);
    const row = this.rows.find(function(item) { return item.slot_id === slotId; });
    if (!row) return sandbox.Result.fail('SLOT_NOT_FOUND', 'missing');
    const result = decision(row);
    if (result && result.ok && result.data) Object.assign(row, result.data);
    return result;
  },
  markBehavior: null,
  revalidationFailure: null
};
sandbox.ReminderDeliveryRepository = {
  records: {},
  beginExecution: function() {},
  buildIdentity: function(slotValue) {
    if (!slotValue || !slotValue.slot_id || !slotValue.calendar_event_id) {
      return fail('REMINDER_IDENTITY_INCOMPLETE', 'missing identity');
    }
    return ok({ reminderKey: String(slotValue.slot_id) + '|' + String(slotValue.calendar_event_id),
      slotId: String(slotValue.slot_id), calendarEventId: String(slotValue.calendar_event_id),
      reminderKind: 'REMINDER_240M_V1', scheduledForMs: Date.parse(slotValue.sort_key) });
  },
  claim: function(slotId, nowMs) {
    const freshResult = sandbox.SlotRepository.findByIdResult(slotId);
    if (!freshResult || freshResult.ok !== true) return freshResult || fail('SLOT_READ_FAILED', 'read failed');
    const slotValue = freshResult.data;
    if (!slotValue || slotValue.status !== 'CONFIRMED' ||
        !sandbox.SlotRepository.isOperationallyAvailable(slotValue.is_available) ||
        sandbox.ReminderService._isReminderAlreadySent(slotValue.Reminder_sent)) {
      return ok({ claimed: false, reason: 'SLOT_NOT_ELIGIBLE' });
    }
    const identity = this.buildIdentity(slotValue).data;
    const existing = this.records[identity.reminderKey];
    if (existing && !(existing.state === 'FAILED' && existing.retryable === true)) {
      return ok({ claimed: false, state: existing.state, identity: identity });
    }
    const attempt = existing ? existing.attempt + 1 : 1;
    this.records[identity.reminderKey] = { state: 'IN_PROGRESS', retryable: false, attempt: attempt };
    return ok({ claimed: true, identity: identity, attempt: attempt });
  },
  transition: function(key, state, fields) {
    const record = this.records[key];
    if (!record || record.state !== 'IN_PROGRESS' ||
        ['SENT','FAILED','UNKNOWN'].indexOf(state) === -1) {
      return fail('REMINDER_STATE_TRANSITION_INVALID', 'invalid transition');
    }
    Object.assign(record, fields || {}, { state: state });
    return ok({ reminderKey: key, state: state });
  }
};
sandbox.LogRepository = { write: function(entry) { logEntries.push(entry); } };

vm.runInContext(
  fs.readFileSync(path.join(ROOT, 'Reminderservice.js'), 'utf8') +
    '\nthis.ReminderService = ReminderService;',
  sandbox,
  { filename: 'Reminderservice.js' }
);

const service = sandbox.ReminderService;
const ok = sandbox.Result.ok;
const fail = sandbox.Result.fail;

function slot(id, start, extra) {
  return Object.assign({
    slot_id: id,
    phone: 'test-recipient',
    status: 'CONFIRMED',
    is_available: true,
    Reminder_sent: '',
    sort_key: start,
    calendar_event_id: 'event-' + id,
    date: '2026-10-14'
  }, extra || {});
}
let totalTests = 0;
let passedTests = 0;
function run(name, fn) {
  totalTests++;
  try {
    fn();
    passedTests++;
    console.log('PASS', name);
  } catch (e) {
    console.error('FAIL', name);
    console.error(e.stack || e);
    process.exitCode = 1;
  }
}
function reset(rows) {
  sandbox.SlotRepository.rows = rows || [];
  sandbox.ReminderDeliveryRepository.records = {};
  sandbox.SlotRepository.queryResult = function(predicate) {
    if (this.queryFailure) return this.queryFailure;
    return sandbox.Result.ok(this.rows.filter(predicate));
  };
  settingsReadCalls = 0;
  busCalculationCalls = 0;
  settingsReadFailure = null;
  busCalculationFailure = null;
  sandbox.SlotRepository.queryFailure = null;
  sandbox.SlotRepository.markBehavior = null;
  sandbox.SlotRepository.revalidationFailure = null;
  sandbox.SlotRepository.findByIdResult = function(slotId) {
    if (this.revalidationFailure) return this.revalidationFailure;
    const row = this.rows.find(function(item) { return item.slot_id === slotId; });
    return sandbox.Result.ok(row || null);
  };
  logEntries.length = 0;
}

run('query failure is not converted into an empty successful result', function() {
  reset([]);
  sandbox.SlotRepository.queryFailure = fail('AVAILABILITY_QUERY_FAILED', 'read failed');
  const result = service.collectPendingReminders();
  assert.strictEqual(result.ok, false);
  assert.strictEqual(result.error.code, 'AVAILABILITY_QUERY_FAILED');
});

run('eligibility preserves future, availability, sent-marker, and window gates', function() {
  reset([
    slot('eligible', '2026-10-14T11:00:00.000Z'),
    slot('past', '2026-10-14T07:59:00.000Z'),
    slot('at-now', '2026-10-14T08:00:00.000Z'),
    slot('outside-window', '2026-10-14T12:01:00.000Z'),
    slot('closed', '2026-10-14T10:00:00.000Z', { is_available: false }),
    slot('sent-bool', '2026-10-14T10:00:00.000Z', { Reminder_sent: true }),
    slot('sent-text', '2026-10-14T10:00:00.000Z', { Reminder_sent: 'TRUE' }),
    slot('wrong-status', '2026-10-14T10:00:00.000Z', { status: 'CANCELLED' }),
    slot('window-end', '2026-10-14T12:00:00.000Z')
  ]);
  const result = service.collectPendingReminders();
  assert.strictEqual(result.ok, true);
  assert.deepStrictEqual(
    Array.from(result.data, function(job) { return job.slotId; }),
    ['eligible', 'window-end']
  );
});

run('successful send and marker produce completed success', function() {
  reset([slot('one', '2026-10-14T10:00:00.000Z')]);
  const result = service.processPendingReminders(function() { return ok({ providerMessageId: 'wamid.test' }); });
  assert.strictEqual(result.ok, true);
  assert.strictEqual(result.data.sent, 1);
  assert.strictEqual(result.data.total, 1);
  assert.strictEqual(result.data.failed, 0);
});

run('send failure is reported and marker is not attempted', function() {
  reset([slot('one', '2026-10-14T10:00:00.000Z')]);
  let markCalls = 0;
  sandbox.SlotRepository.markBehavior = function() { markCalls++; return ok({ providerMessageId: 'wamid.test', provider: 'META_CLOUD' }); };
  const result = service.processPendingReminders(function() { return fail('WHATSAPP_SEND_FAILED', 'provider rejected'); });
  assert.strictEqual(result.ok, false);
  assert.strictEqual(result.error.code, 'REMINDER_PARTIAL_FAILURE');
  assert.strictEqual(result.error.details.counts.sendFailed, 1);
  assert.strictEqual(markCalls, 0);
  assert.ok(logEntries.some(function(entry) { return entry.command === 'REMINDER_SEND_FAILED'; }));
});

run('thrown send exception does not stop later reminders', function() {
  reset([
    slot('first', '2026-10-14T10:00:00.000Z'),
    slot('second', '2026-10-14T10:30:00.000Z')
  ]);
  let calls = 0;
  const result = service.processPendingReminders(function() {
    calls++;
    if (calls === 1) throw new Error('network timeout');
    return ok({ providerMessageId: 'wamid.test', provider: 'META_CLOUD' });
  });
  assert.strictEqual(calls, 2);
  assert.strictEqual(result.ok, false);
  assert.strictEqual(result.error.details.counts.sendFailed, 1);
  assert.strictEqual(result.error.details.counts.sent, 1);
});

run('send success with marker failure is not reported as completed', function() {
  reset([slot('one', '2026-10-14T10:00:00.000Z')]);
  sandbox.SlotRepository.markBehavior = function() { return fail('UPDATE_FAILED', 'sheet write failed'); };
  const result = service.processPendingReminders(function() { return ok({ providerMessageId: 'wamid.test', provider: 'META_CLOUD' }); });
  assert.strictEqual(result.ok, false);
  assert.strictEqual(result.error.details.counts.sent, 0);
  assert.strictEqual(result.error.details.counts.markFailed, 1);
  assert.ok(logEntries.some(function(entry) { return entry.command === 'REMINDER_MARK_FAILED'; }));
});

run('2xx-like success without provider message id is UNKNOWN and cannot be retried', function() {
  reset([slot('missing-provider-id', '2026-10-14T10:00:00.000Z')]);
  let sends = 0;
  const first = service.processPendingReminders(function() {
    sends++;
    return ok({ provider: 'META_CLOUD', providerMessageId: null });
  });
  assert.strictEqual(first.ok, false);
  assert.strictEqual(first.error.details.counts.unknown, 1);
  const retry = service.processPendingReminders(function() { sends++; return ok({ providerMessageId: 'wamid.late' }); });
  assert.strictEqual(retry.ok, true);
  assert.strictEqual(sends, 1);
});

run('explicit 4xx non-acceptance is terminal FAILED and not automatically retried', function() {
  reset([slot('explicit-reject', '2026-10-14T10:00:00.000Z')]);
  let sends = 0;
  const first = service.processPendingReminders(function() {
    sends++;
    return fail('WHATSAPP_SEND_FAILED', 'rejected', { httpCode: 400 });
  });
  assert.strictEqual(first.ok, false);
  const retry = service.processPendingReminders(function() { sends++; return ok({ providerMessageId: 'wamid.retry' }); });
  assert.strictEqual(retry.ok, true);
  assert.strictEqual(sends, 1);
});

run('HTTP 429 definitive rejection is retryable without duplicating an accepted send', function() {
  reset([slot('rate-limited', '2026-10-14T10:00:00.000Z')]);
  let sends = 0;
  const first = service.processPendingReminders(function() {
    sends++;
    return fail('WHATSAPP_RATE_LIMITED', 'rate limited', { httpCode: 429 });
  });
  assert.strictEqual(first.ok, false);
  const retry = service.processPendingReminders(function() {
    sends++;
    return ok({ providerMessageId: 'wamid.retry', provider: 'META_CLOUD' });
  });
  assert.strictEqual(retry.ok, true);
  assert.strictEqual(sends, 2);
  assert.strictEqual(retry.data.sent, 1);
});

run('slot reuse after provider acceptance cannot receive the old reminder marker', function() {
  const candidate = slot('reused-slot', '2026-10-14T10:00:00.000Z');
  reset([candidate]);
  const result = service.processPendingReminders(function() {
    candidate.calendar_event_id = 'new-event-instance';
    candidate.sort_key = '2026-10-14T10:30:00.000Z';
    return ok({ providerMessageId: 'wamid.old', provider: 'META_CLOUD' });
  });
  assert.strictEqual(result.ok, false);
  assert.strictEqual(result.error.details.counts.markFailed, 1);
  assert.strictEqual(candidate.Reminder_sent, '');
});

run('missing fresh recipient is persisted as non-retryable failure without provider call', function() {
  const candidate = slot('missing-phone', '2026-10-14T10:00:00.000Z', { phone: '' });
  reset([candidate]);
  let sends = 0;
  const result = service.processPendingReminders(function() { sends++; return ok({ providerMessageId: 'wamid.nope' }); });
  assert.strictEqual(result.ok, false);
  assert.strictEqual(result.error.details.counts.sendFailed, 1);
  assert.strictEqual(sends, 0);
  assert.strictEqual(sandbox.ReminderDeliveryRepository.records['missing-phone|event-missing-phone'].retryable, false);
});

run('empty candidate set is successful with zero counts', function() {
  reset([]);
  const result = service.processPendingReminders(function() { throw new Error('must not send'); });
  assert.strictEqual(result.ok, true);
  assert.strictEqual(result.data.total, 0);
  assert.strictEqual(result.data.sent, 0);
});


run('candidate canceled after collection is skipped before provider send', function() {
  const candidate = slot('cancel-before-send', '2026-10-14T10:00:00.000Z');
  reset([candidate]);
  // Simulate another operation canceling the slot after the candidate query
  // has captured it but before processPendingReminders reaches this job.
  const originalFind = sandbox.SlotRepository.findByIdResult;
  sandbox.SlotRepository.findByIdResult = function(slotId) {
    candidate.status = 'CANCELLED';
    return originalFind.call(this, slotId);
  };
  let sendCalls = 0;
  const result = service.processPendingReminders(function() {
    sendCalls++;
    return ok({ providerMessageId: 'wamid.test', provider: 'META_CLOUD' });
  });
  assert.strictEqual(result.ok, true);
  assert.strictEqual(result.data.skipped, 1);
  assert.strictEqual(sendCalls, 0);
});

run('candidate operationally closed or already marked after collection is skipped', function() {
  const candidate = slot('closed-before-send', '2026-10-14T10:00:00.000Z');
  reset([candidate]);
  const originalFind = sandbox.SlotRepository.findByIdResult;
  sandbox.SlotRepository.findByIdResult = function(slotId) {
    candidate.is_available = false;
    return originalFind.call(this, slotId);
  };
  let sendCalls = 0;
  const result = service.processPendingReminders(function() { sendCalls++; return ok({ providerMessageId: 'wamid.test', provider: 'META_CLOUD' }); });
  assert.strictEqual(result.ok, true);
  assert.strictEqual(result.data.skipped, 1);
  assert.strictEqual(sendCalls, 0);
});

run('slot revalidation read failure prevents send and is reported', function() {
  reset([slot('read-failed', '2026-10-14T10:00:00.000Z')]);
  sandbox.SlotRepository.revalidationFailure = fail('SLOT_READ_FAILED', 'read failed');
  let sendCalls = 0;
  const result = service.processPendingReminders(function() { sendCalls++; return ok({ providerMessageId: 'wamid.test', provider: 'META_CLOUD' }); });
  assert.strictEqual(result.ok, false);
  assert.strictEqual(result.error.details.counts.claimFailed, 1);
  assert.strictEqual(sendCalls, 0);
  assert.ok(logEntries.some(function(entry) { return entry.command === 'REMINDER_CLAIM_FAILED'; }));
});


run('delivery uses the freshly revalidated slot owner phone', function() {
  const candidate = slot('fresh-owner', '2026-10-14T10:00:00.000Z', { phone: 'old-recipient' });
  reset([candidate]);
  const originalFind = sandbox.SlotRepository.findByIdResult;
  sandbox.SlotRepository.findByIdResult = function(slotId) {
    candidate.phone = 'fresh-recipient';
    return originalFind.call(this, slotId);
  };
  let deliveredTo = null;
  const result = service.processPendingReminders(function(phone) {
    deliveredTo = phone;
    return ok({ providerMessageId: 'wamid.test', provider: 'META_CLOUD' });
  });
  assert.strictEqual(result.ok, true);
  assert.strictEqual(deliveredTo, 'fresh-recipient');
});


run('marker mutation refuses a slot that is no longer confirmed', function() {
  const canceled = slot('canceled-before-marker', '2026-10-14T10:00:00.000Z', { status: 'CANCELLED' });
  reset([canceled]);
  const result = service.markReminderSent(canceled.slot_id);
  assert.strictEqual(result.ok, false);
  assert.strictEqual(result.error.code, 'REMINDER_SLOT_NOT_ELIGIBLE');
  assert.strictEqual(canceled.Reminder_sent, '');
});


run('already-sent marker observed after collection prevents provider send', function() {
  const candidate = slot('marked-before-send', '2026-10-14T10:00:00.000Z');
  reset([candidate]);
  const originalFind = sandbox.SlotRepository.findByIdResult;
  sandbox.SlotRepository.findByIdResult = function(slotId) {
    candidate.Reminder_sent = 'TRUE';
    return originalFind.call(this, slotId);
  };
  let sendCalls = 0;
  const result = service.processPendingReminders(function() { sendCalls++; return ok({ providerMessageId: 'wamid.test', provider: 'META_CLOUD' }); });
  assert.strictEqual(result.ok, true);
  assert.strictEqual(result.data.skipped, 1);
  assert.strictEqual(sendCalls, 0);
});

run('ledger SENT prevents retry after compatibility marker failure', function() {
  const candidate = slot('marker-retry', '2026-10-14T10:00:00.000Z');
  reset([candidate]);
  let deliveries = 0;
  sandbox.SlotRepository.markBehavior = function() {
    return fail('UPDATE_FAILED', 'marker write failed');
  };
  const first = service.processPendingReminders(function() { deliveries++; return ok({ providerMessageId: 'wamid.test', provider: 'META_CLOUD' }); });
  assert.strictEqual(first.ok, false);
  assert.strictEqual(first.error.details.counts.markFailed, 1);
  sandbox.SlotRepository.markBehavior = null;
  const retry = service.processPendingReminders(function() { deliveries++; return ok({ providerMessageId: 'wamid.test', provider: 'META_CLOUD' }); });
  assert.strictEqual(retry.ok, true);
  assert.strictEqual(deliveries, 1, 'ledger SENT suppresses provider retry despite marker failure');
  assert.strictEqual(candidate.Reminder_sent, 'TRUE', 'the compatibility marker is reconciled without provider delivery');
});

run('nested second invocation observes durable IN_PROGRESS and skips provider send', function() {
  const candidate = slot('overlap', '2026-10-14T10:00:00.000Z');
  reset([candidate]);
  let deliveries = 0;
  let nestedResult = null;
  const outer = service.processPendingReminders(function() {
    deliveries++;
    nestedResult = service.processPendingReminders(function() {
      deliveries++;
      return ok({ providerMessageId: 'wamid.test', provider: 'META_CLOUD' });
    });
    return ok({ providerMessageId: 'wamid.test', provider: 'META_CLOUD' });
  });
  assert.strictEqual(outer.ok, true);
  assert.strictEqual(nestedResult.ok, true);
  assert.strictEqual(deliveries, 1,
    'the nested invocation observes the durable IN_PROGRESS claim and skips');
});

run('unknown provider outcome is never retried automatically', function() {
  const candidate = slot('unknown-send', '2026-10-14T10:00:00.000Z');
  reset([candidate]);
  let providerAccepted = 0;
  const first = service.processPendingReminders(function() {
    providerAccepted++;
    throw new Error('connection lost after provider acceptance');
  });
  assert.strictEqual(first.ok, false);
  assert.strictEqual(first.error.details.counts.sendFailed, 1);
  const retry = service.processPendingReminders(function() {
    providerAccepted++;
    return ok({ providerMessageId: 'wamid.test', provider: 'META_CLOUD' });
  });
  assert.strictEqual(retry.ok, true);
  assert.strictEqual(providerAccepted, 1);
});

run('empty candidate collection does not read Settings', function() {
  reset([]);
  const result = service.collectPendingReminders();
  assert.strictEqual(result.ok, true);
  assert.strictEqual(result.data.length, 0);
  assert.strictEqual(settingsReadCalls, 0);
  assert.strictEqual(busCalculationCalls, 0);
});

run('malformed successful candidate payload fails closed', function() {
  reset([]);
  sandbox.SlotRepository.queryResult = function() { return ok(null); };
  const result = service.collectPendingReminders();
  assert.strictEqual(result.ok, false);
  assert.strictEqual(result.error.code, 'REMINDER_CANDIDATE_RESULT_INVALID');
  assert.strictEqual(settingsReadCalls, 0);
});

run('one Settings snapshot and one bus calculation per candidate feed both renderers', function() {
  reset([
    slot('snapshot-one', '2026-10-14T10:00:00.000Z', { time: 'PRIVATE-TIME-ONE' }),
    slot('snapshot-two', '2026-10-14T10:30:00.000Z', { time: 'PRIVATE-TIME-TWO' })
  ]);
  const result = service.collectPendingReminders();
  assert.strictEqual(result.ok, true);
  assert.strictEqual(settingsReadCalls, 1);
  assert.strictEqual(busCalculationCalls, 2);
  assert.strictEqual(result.data.length, 2);
  result.data.forEach(function(job) {
    assert.strictEqual(job.deliveryOptions.kind, 'REMINDER');
    assert.strictEqual(job.deliveryOptions.templateParameters[1], 'B1');
    assert.ok(job.message.indexOf('رقم الباص: B1') !== -1);
    assert.ok(job.message.indexOf('09:00 صباحًا') !== -1, 'display uses the existing Arabic time formatter');
    assert.ok(job.message.indexOf('PRIVATE-TIME') === -1);
    assert.ok(job.deliveryOptions.templateParameters.indexOf('PRIVATE-TIME-ONE') === -1);
    assert.ok(job.deliveryOptions.templateParameters.indexOf('PRIVATE-TIME-TWO') === -1);
  });
});

run('Settings snapshot failure preserves the no-bus patient-safe fallback', function() {
  reset([slot('settings-failed', '2026-10-14T10:00:00.000Z', { time: 'PRIVATE-EXACT-TIME' })]);
  settingsReadFailure = fail('SETTINGS_READ_FAILED', 'Settings unavailable');
  const result = service.collectPendingReminders();
  assert.strictEqual(result.ok, true);
  assert.strictEqual(settingsReadCalls, 1);
  assert.strictEqual(busCalculationCalls, 0);
  assert.strictEqual(result.data[0].deliveryOptions.kind, 'REMINDER_NO_BUS');
  assert.strictEqual(result.data[0].deliveryOptions.templateParameters.length, 1);
  assert.ok(result.data[0].message.indexOf('PRIVATE-EXACT-TIME') === -1);
});

run('bus calculation failure uses no-bus fallback without exposing exact slot time', function() {
  reset([slot('bus-failed', '2026-10-14T10:00:00.000Z', { time: 'PRIVATE-EXACT-TIME' })]);
  busCalculationFailure = fail('BUS_CALC_ERROR', 'calculation failed');
  const result = service.collectPendingReminders();
  assert.strictEqual(result.ok, true);
  assert.strictEqual(result.data[0].deliveryOptions.kind, 'REMINDER_NO_BUS');
  assert.ok(result.data[0].message.indexOf('PRIVATE-EXACT-TIME') === -1);
});

run('BusNumberCalculator accepts an explicit snapshot and preserves legacy one-argument calls', function() {
  const calculatorSandbox = vm.createContext({});
  let legacyReads = 0;
  calculatorSandbox.Result = sandbox.Result;
  calculatorSandbox.LegacySlotTimeParser = {
    toComparableTime: function(value) { return Date.parse(value); }
  };
  calculatorSandbox.DateUtils = {
    normalizeTime: function(value) {
      if (value && typeof value.getUTCHours === 'function') {
        return String(value.getUTCHours()).padStart(2, '0') + ':' +
          String(value.getUTCMinutes()).padStart(2, '0');
      }
      return value || null;
    }
  };
  calculatorSandbox.SettingsRepository = {
    getAll: function() { legacyReads++; return { work_start: '09:00' }; },
    getSlotDurationMinutes: function() { legacyReads++; return 30; },
    getSlotDurationInfo: function(settings) {
      return { minutes: Number(settings['Slot Duration (min)']) > 0
        ? Number(settings['Slot Duration (min)']) : 30 };
    }
  };
  vm.runInContext(
    fs.readFileSync(path.join(ROOT, 'BusNumberCalculator.js'), 'utf8') +
      '\nthis.Calculator = BusNumberCalculator;',
    calculatorSandbox,
    { filename: 'BusNumberCalculator.js' }
  );
  const slotValue = { sort_key: '2026-10-14T10:00:00.000Z' };
  const snapshotResult = calculatorSandbox.Calculator.fromSlot(slotValue, {
    work_start: '09:00',
    'Slot Duration (min)': 30
  });
  assert.strictEqual(snapshotResult.ok, true);
  assert.strictEqual(snapshotResult.data.busNumber, 3);
  const defaultDurationResult = calculatorSandbox.Calculator.fromSlot(slotValue, {
    work_start: '09:00'
  });
  assert.strictEqual(defaultDurationResult.ok, true);
  assert.strictEqual(defaultDurationResult.data.busNumber, 3,
    'missing configured duration preserves the repository default fallback');
  assert.strictEqual(legacyReads, 0, 'explicit snapshots must not reread Settings');
  const legacyResult = calculatorSandbox.Calculator.fromSlot(slotValue);
  assert.strictEqual(legacyResult.ok, true);
  assert.strictEqual(legacyResult.data.busNumber, 3);
  assert.strictEqual(legacyReads, 2, 'one-argument API retains the legacy Settings reads');
});

if (process.exitCode !== 1) console.log(passedTests + '/' + totalTests + ' PASS');
