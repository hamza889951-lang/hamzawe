'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.resolve(__dirname, '..');
const PHONE = '9647001111111';
const OTHER_PHONE = '9647002222222';
const NOW_MS = 1770000000000;
const sandbox = vm.createContext({ console: console });

function load(relativePath, globalName) {
  const source = fs.readFileSync(path.join(ROOT, relativePath), 'utf8');
  vm.runInContext(source + '\nthis.' + globalName + ' = ' + globalName + ';', sandbox, {
    filename: relativePath
  });
}

load('Result.js', 'Result');
load('Config.js', 'Config');
load('StateMachine.js', 'StateMachine');
load('Domain/Validators.js', 'Validators');

let nowMs = NOW_MS;
let ulidCounter = 0;
sandbox.Clock = { now: function() { return new Date(nowMs); } };
sandbox.ULID = { generate: function() { ulidCounter += 1; return 'ULID_' + ulidCounter; } };

let properties = {};
let propertyDeleteFailure = false;
let lockHeld = false;
sandbox.PropertiesService = {
  getScriptProperties: function() {
    return {
      getProperty: function(key) {
        return Object.prototype.hasOwnProperty.call(properties, key) ? properties[key] : null;
      },
      setProperty: function(key, value) {
        properties[key] = value;
      },
      deleteProperty: function(key) {
        if (propertyDeleteFailure) throw new Error('PROPERTY_DELETE_FAILED');
        delete properties[key];
      },
      getProperties: function() {
        return Object.assign({}, properties);
      }
    };
  }
};
sandbox.Lock = {
  runExclusive: function(key, fn) {
    if (lockHeld) return sandbox.Result.fail('LOCK_TIMEOUT', 'locked: ' + key);
    lockHeld = true;
    try { return fn(); } catch (e) { return sandbox.Result.fail('UNEXPECTED_ERROR', e.message, e.stack); }
    finally { lockHeld = false; }
  }
};

let b6Sheets = {};
let lifecycleAppendFailure = false;
let failReleasedCheckpoint = false;
let auditAppendFailure = false;
let auditEnsureFailure = false;
function resetSheets() { b6Sheets = {}; lifecycleAppendFailure = false; failReleasedCheckpoint = false; auditAppendFailure = false; auditEnsureFailure = false; }
function clone(value) { return Object.assign({}, value); }
sandbox.GoogleSheets = {
  getOrCreateSheet: function(name, headers) {
    if (name === 'B6_RECOVERY_AUDIT' && auditEnsureFailure) throw new Error('AUDIT_STORE_UNAVAILABLE');
    if (!b6Sheets[name]) b6Sheets[name] = { headers: headers.slice(), rows: [] };
    return {};
  },
  getHeaders: function(name) {
    if (!b6Sheets[name]) throw new Error('MISSING_SHEET:' + name);
    return b6Sheets[name].headers.slice();
  },
  appendRows: function(name, rows) {
    if ((name === 'B6_LIFECYCLE' && lifecycleAppendFailure) ||
        (name === 'B6_RECOVERY_AUDIT' && auditAppendFailure)) {
      return sandbox.Result.fail('APPEND_FAILED', 'injected append failure');
    }
    if (!b6Sheets[name]) throw new Error('MISSING_SHEET:' + name);
    if (name === 'B6_LIFECYCLE' && failReleasedCheckpoint) {
      const stateIndex = b6Sheets[name].headers.indexOf('lifecycle_state');
      if (rows.some(function(row) { return row[stateIndex] === 'RELEASED'; })) {
        return sandbox.Result.fail('APPEND_FAILED', 'injected RELEASED checkpoint failure');
      }
    }
    rows.forEach(function(row) { b6Sheets[name].rows.push(row.slice()); });
    return sandbox.Result.ok({ inserted: rows.length });
  },
  queryRows: function(name, predicateFn) {
    if (!b6Sheets[name]) throw new Error('MISSING_SHEET:' + name);
    const sheet = b6Sheets[name];
    return sheet.rows.map(function(row, index) {
      const obj = { _rowNumber: index + 2 };
      sheet.headers.forEach(function(header, i) { obj[header] = row[i]; });
      return obj;
    }).filter(predicateFn);
  }
};

let slots = [];
let failEventIdPersistence = false;
let failOldSlotFree = false;
let recoveryInterleave = null;
function slot(id, status, phone) {
  return {
    slot_id: id,
    status: status,
    phone: phone || '',
    patient_name: phone ? 'Patient ' + phone : '',
    calendar_event_id: status === 'CONFIRMED' ? 'OLD_EVENT' : '',
    reserved_until: '',
    reserved_until_unix: '',
    is_available: true,
    sort_key: NOW_MS + (id === 'OLD' ? 7200000 : (id === 'A' ? 10800000 : 14400000)),
    date: '2026/08/20',
    time: '16:00'
  };
}
sandbox.SlotRepository = {
  runBookingRecoveryExclusive: function(fn) {
    return sandbox.Lock.runExclusive('booking-recovery', fn);
  },
  findById: function(slotId) {
    const found = slots.find(function(item) { return item.slot_id === slotId; });
    return found ? clone(found) : null;
  },
  findByPhoneAndStatus: function(phone, status) {
    const found = slots.find(function(item) { return item.phone === phone && item.status === status; });
    return found ? clone(found) : null;
  },
  queryResult: function(predicateFn) {
    return sandbox.Result.ok(slots.filter(predicateFn).map(clone));
  },
  atomicUpdateWithinScriptLock: function(slotId, decisionFn) {
    return sandbox.SlotRepository.atomicUpdate(slotId, decisionFn);
  },
  atomicUpdate: function(slotId, decisionFn) {
    const persisted = slots.find(function(item) { return item.slot_id === slotId; });
    if (!persisted) return sandbox.Result.fail('SLOT_NOT_FOUND', 'missing');
    const decision = decisionFn(clone(persisted));
    if (!decision.ok) return decision;
    if (recoveryInterleave && slotId === 'OLD' && decision.data.status === sandbox.Config.VOCABULARY.STATUS.FREE) {
      const fn = recoveryInterleave;
      recoveryInterleave = null;
      fn();
    }
    if (failEventIdPersistence && slotId !== 'OLD' && decision.data.calendar_event_id) {
      return sandbox.Result.fail('UPDATE_FAILED', 'event id persistence injected failure');
    }
    if (failOldSlotFree && slotId === 'OLD' && decision.data.status === sandbox.Config.VOCABULARY.STATUS.FREE) {
      return sandbox.Result.fail('UPDATE_FAILED', 'old slot free injected failure');
    }
    Object.assign(persisted, decision.data);
    return sandbox.Result.ok(Object.assign({ slotId: slotId }, decision.data));
  },
  // Mock fidelity with the real repository surface (M4-C Continuation §12):
  // reservation decision functions re-verify operational availability on
  // the fresh slot inside atomicUpdate.
  isOperationallyAvailable: function(value) {
    if (value === true) return true;
    if (typeof value === 'string' && value.trim().toUpperCase() === 'TRUE') return true;
    return false;
  }
};
sandbox.SlotSelection = {
  findEarliestBookable: function(excludedIds) {
    const excluded = excludedIds || [];
    const found = slots.find(function(item) {
      return item.status === sandbox.Config.VOCABULARY.STATUS.FREE &&
        item.is_available === true && excluded.indexOf(item.slot_id) === -1;
    });
    return found ? sandbox.Result.ok(clone(found)) : sandbox.Result.fail('NO_SLOT_AVAILABLE', 'none');
  }
};

sandbox.PhoneUtils = { normalize: function(value) { return String(value).replace(/\D/g, ''); } };
sandbox.DateUtils = {
  normalizeDate: function(value) {
    if (typeof value !== 'string') return null;
    var match = /^(\d{4})[/-](\d{1,2})[/-](\d{1,2})$/.exec(value);
    if (!match) return null;
    return match[1] + '-' + ('0' + match[2]).slice(-2) + '-' + ('0' + match[3]).slice(-2);
  },
  formatClinicDate: function(value) {
    var d = value || new Date(nowMs);
    return d.getUTCFullYear() + '-' + ('0' + (d.getUTCMonth() + 1)).slice(-2) + '-' + ('0' + d.getUTCDate()).slice(-2);
  },
  addMinutes: function(date, minutes) { return new Date(date.getTime() + minutes * 60000); },
  fromTimestamp: function(value) { return new Date(value); },
  formatDateDisplay: function(value) { return String(value); },
  formatTimeDisplay: function(value) { return String(value); },
  normalizeTime: function(value) {
    if (typeof value !== 'string') return null;
    var match = /^(\d{1,2}):(\d{2})$/.exec(value.trim());
    if (!match || Number(match[1]) > 23 || Number(match[2]) > 59) return null;
    return (Number(match[1]) < 10 ? '0' : '') + Number(match[1]) + ':' + match[2];
  }
};
sandbox.LegacySlotTimeParser = { toComparableTime: function(value) { return typeof value === 'number' ? value : null; } };
let settingsReadCount = 0;
let settingsReadFailure = false;
sandbox.SettingsRepository = {
  getSettingsResult: function() {
    settingsReadCount++;
    if (settingsReadFailure) return sandbox.Result.fail('SETTINGS_READ_FAILED', 'injected settings read failure');
    return sandbox.Result.ok({ work_start: '08:00', slot_duration_minutes: 30 });
  },
  getSlotDurationInfo: function(settings) {
    return { minutes: Number(settings.slot_duration_minutes), source: 'CONFIGURED' };
  },
  getSlotDurationMinutes: function() { return 30; },
  getAll: function() { return { work_start: '08:00' }; }
};
sandbox.BusNumberCalculator = { fromSlot: function() { return sandbox.Result.ok({ busNumber: 1 }); } };
sandbox.CommandExecutor = { execute: function(command, context, fn) { try { return fn(); } catch (e) { return sandbox.Result.fail('UNEXPECTED_ERROR', e.message, e.stack); } } };

let events = {};
let createFailure = false;
let createAfterEffectFailure = false;
let deleteFailure = false;
let manyMatches = false;
let calendarInterleave = null;
let createdEventCount = 0;
sandbox.CalendarRepository = {
  createLifecycleAppointmentEvent: function(params) {
    if (calendarInterleave) { const fn = calendarInterleave; calendarInterleave = null; fn(); }
    if (createFailure) return sandbox.Result.fail('CALENDAR_CREATE_OUTCOME_UNKNOWN', 'injected create failure');
    const id = 'NEW_EVENT_' + (++createdEventCount);
    events[id] = { eventId: id, operationId: params.operationId, calendarId: 'CAL_DEFAULT' };
    if (createAfterEffectFailure) {
      createAfterEffectFailure = false;
      return sandbox.Result.fail('CALENDAR_CREATE_OUTCOME_UNKNOWN', 'injected post-create tag/response failure');
    }
    return sandbox.Result.ok({ eventId: id, calendarId: 'CAL_DEFAULT', operationId: params.operationId });
  },
  inspectLifecycleAppointmentEvent: function(eventId, calendarId, expectedOperationId) {
    const event = events[eventId];
    if (!event) return sandbox.Result.ok({ status: 'NOT_FOUND', eventId: eventId, calendarId: calendarId || 'CAL_DEFAULT', contextResolved: true });
    if (expectedOperationId && event.operationId !== expectedOperationId) {
      return sandbox.Result.ok({ status: 'CORRELATION_MISMATCH', eventId: eventId, calendarId: event.calendarId });
    }
    return sandbox.Result.ok({ status: 'MATCH', eventId: eventId, calendarId: event.calendarId, operationId: event.operationId || '', contextResolved: true });
  },
  findLifecycleEventsByOperationId: function(operationId, start, end, calendarId) {
    let matches = Object.keys(events).filter(function(id) { return events[id].operationId === operationId; }).map(function(id) { return clone(events[id]); });
    if (manyMatches && matches.length === 1) matches.push({ eventId: 'DUPLICATE_' + operationId, operationId: operationId, calendarId: 'CAL_DEFAULT' });
    return sandbox.Result.ok({ calendarId: calendarId || 'CAL_DEFAULT', operationId: operationId, matches: matches });
  },
  deleteLifecycleAppointmentEvent: function(eventId, calendarId) {
    if (deleteFailure) return sandbox.Result.fail('CALENDAR_ABSENCE_NOT_PROVEN', 'injected delete failure');
    if (!events[eventId]) return sandbox.Result.fail('CALENDAR_ABSENCE_NOT_PROVEN', 'not found');
    delete events[eventId];
    return sandbox.Result.ok({ status: 'ABSENCE_OBSERVED', eventId: eventId, calendarId: calendarId || 'CAL_DEFAULT', deleteConfirmed: true, absenceObserved: true });
  }
};

let alerts = [];
let alertFailure = false;
let logs = [];
sandbox.B6RecoveryAlertRepository = { notifyRecoveryRequired: function(payload) {
  if (alertFailure) return sandbox.Result.fail('ALERT_TRANSPORT_FAILED', 'injected alert failure');
  alerts.push(clone(payload));
  return sandbox.Result.ok({});
} };
sandbox.LogRepository = { write: function(entry) { logs.push(entry); } };
sandbox.ConversationRepository = {
  findByPhone: function() { return { state: sandbox.Config.VOCABULARY.CONVERSATION_STATE.BOOKED }; },
  resetToMenuMain: function() {
    return sandbox.Result.ok({ state: sandbox.Config.VOCABULARY.CONVERSATION_STATE.MENU_MAIN });
  }
};
sandbox.BookingService = {
  handleIncomingMessageFromRouter: function() {
    return sandbox.Result.ok({ _routerDispatch: {
      conversationState: sandbox.Config.VOCABULARY.CONVERSATION_STATE.BOOKED
    }});
  },
  handleBookedFallback: function() { return sandbox.Result.ok({ reply: 'BOOKED_FALLBACK' }); },
  handleUnsupportedRouterState: function() { return sandbox.Result.ok({ reply: 'UNKNOWN_FALLBACK' }); }
};

load('Repositories/B6LifecycleRepository.js', 'B6LifecycleRepository');
load('Repositories/B6RecoveryAuditRepository.js', 'B6RecoveryAuditRepository');
load('AppointmentRepository.js', 'AppointmentRepository');
load('Application/B6LifecycleService.js', 'B6LifecycleService');
load('Changeservice.js', 'ChangeService');
load('Application/CancelService.js', 'CancelService');
load('Core/Router.js', 'Router');

function reset() {
  settingsReadCount = 0;
  settingsReadFailure = false;
  nowMs = NOW_MS;
  ulidCounter = 0;
  properties = {};
  propertyDeleteFailure = false;
  lockHeld = false;
  resetSheets();
  failEventIdPersistence = false;
  failOldSlotFree = false;
  recoveryInterleave = null;
  createFailure = false;
  createAfterEffectFailure = false;
  deleteFailure = false;
  manyMatches = false;
  calendarInterleave = null;
  createdEventCount = 0;
  events = { OLD_EVENT: { eventId: 'OLD_EVENT', operationId: '', calendarId: 'CAL_DEFAULT' } };
  alerts = [];
  alertFailure = false;
  logs = [];
  slots = [
    slot('OLD', sandbox.Config.VOCABULARY.STATUS.CONFIRMED, PHONE),
    slot('A', sandbox.Config.VOCABULARY.STATUS.FREE, ''),
    slot('B', sandbox.Config.VOCABULARY.STATUS.FREE, ''),
    slot('OTHER', sandbox.Config.VOCABULARY.STATUS.CONFIRMED, OTHER_PHONE)
  ];
}
function claim(phone) { return properties['b6_lifecycle_claim:' + phone]; }
function latest(phone) { return sandbox.B6LifecycleRepository.latestByPhone(phone).data; }
function recoveryRows() { return (b6Sheets.B6_RECOVERY_AUDIT || { rows: [] }).rows; }
function publicChange() { return sandbox.ChangeService.changeConfirmedAppointment(PHONE); }
function publicCancel() { return sandbox.Router.dispatch({ phone: PHONE, message: '3' }); }
function confirmed(phone) { return slots.filter(function(item) { return item.phone === phone && item.status === 'CONFIRMED'; }); }
function free(slotId) { return slots.find(function(item) { return item.slot_id === slotId; }); }

const tests = [];
function test(name, fn) { tests.push({ name: name, fn: fn }); }

test('B6-ACTIVE-DATE-1 — historical CONFIRMED row does not block CHANGE or terminal proof', function() {
  reset();
  const historical = slot('HISTORICAL', sandbox.Config.VOCABULARY.STATUS.CONFIRMED, PHONE);
  historical.date = '2025/12/01';
  historical.calendar_event_id = 'HISTORICAL_EVENT';
  slots.push(historical);
  const result = publicChange();
  assert.strictEqual(result.ok, true);
  assert.strictEqual(latest(PHONE).lifecycle_state, 'RELEASED', JSON.stringify(latest(PHONE)));
  assert.strictEqual(free('HISTORICAL').status, 'CONFIRMED',
    'historical Availability evidence must remain untouched');
  assert.strictEqual(confirmed(PHONE).length, 2,
    'historical row and replacement remain stored, while B6 proves exactly one active appointment');
  assert.strictEqual(confirmed(PHONE).filter(function(item) {
    const date = sandbox.DateUtils.normalizeDate(item.date);
    return !date || date >= sandbox.DateUtils.formatClinicDate(sandbox.Clock.now());
  }).length, 1);
});

test('B6-R3-1 — recovery audit store outage does not block normal CHANGE admission or completion', function() {
  reset();
  auditEnsureFailure = true;
  const result = publicChange();
  assert.strictEqual(result.ok, true);
  assert.ok(result.data.reply.indexOf('تم تغيير موعدك بنجاح') !== -1);
  assert.strictEqual(claim(PHONE), undefined);
  assert.strictEqual(confirmed(PHONE).length, 1);
  assert.strictEqual(latest(PHONE).lifecycle_state, 'RELEASED');
});

test('B6-R2-1 — stale CHANGE owner cannot confirm a reserved slot after ownership token changes', function() {
  reset();
  const originalFencedMutation = sandbox.AppointmentRepository.atomicUpdateB6OwnedSlot;
  sandbox.AppointmentRepository.atomicUpdateB6OwnedSlot = function(slotId, phone, operationId, ownerToken, decisionFn) {
    if (slotId === 'A' && free('A').status === 'RESERVED') {
      const current = JSON.parse(claim(phone));
      current.ownerToken = 'B6OWN_NEW_OWNER';
      current.ownershipState = 'HELD_ACTIVE';
      properties['b6_lifecycle_claim:' + phone] = JSON.stringify(current);
    }
    return originalFencedMutation.call(
      sandbox.AppointmentRepository, slotId, phone, operationId, ownerToken, decisionFn);
  };

  publicChange();
  sandbox.AppointmentRepository.atomicUpdateB6OwnedSlot = originalFencedMutation;

  assert.strictEqual(free('A').status, 'RESERVED',
    'the stale owner must not confirm the replacement slot');
  assert.strictEqual(free('A').phone, PHONE);
  assert.strictEqual(createdEventCount, 0,
    'Calendar creation must not start after the fenced confirmation is rejected');
  assert.strictEqual(JSON.parse(claim(PHONE)).ownerToken, 'B6OWN_NEW_OWNER',
    'the newer owner claim must not be overwritten or released by the stale execution');
  assert.strictEqual(free('OLD').status, 'CONFIRMED',
    'the original confirmed appointment must remain protected');
});

test('B6-1 — normal CHANGE owns full lifecycle, proves terminal state, then releases', function() {
  reset();
  const result = publicChange();
  assert.strictEqual(result.ok, true);
  assert.ok(result.data.reply.indexOf('تم تغيير موعدك بنجاح') !== -1);
  assert.strictEqual(claim(PHONE), undefined);
  assert.strictEqual(confirmed(PHONE).length, 1);
  assert.strictEqual(confirmed(PHONE)[0].slot_id, 'A');
  assert.strictEqual(free('OLD').status, 'FREE');
  assert.strictEqual(events.OLD_EVENT, undefined);
  assert.strictEqual(Object.keys(events).length, 1);
  assert.strictEqual(latest(PHONE).lifecycle_state, 'RELEASED');
  assert.strictEqual(settingsReadCount, 1, 'confirmed change reuses one Settings snapshot for display and Calendar duration');
});

test('B6-1A — Settings failure rejects confirmed change before reserving a replacement', function() {
  reset();
  settingsReadFailure = true;
  const result = publicChange();
  assert.strictEqual(result.ok, true);
  assert.ok(result.data.reply.indexOf('تعذّر تغيير موعدك') !== -1);
  assert.strictEqual(settingsReadCount, 1);
  assert.strictEqual(claim(PHONE), undefined, 'no-effect rejection must release B6 ownership');
  assert.strictEqual(confirmed(PHONE).length, 1);
  assert.strictEqual(confirmed(PHONE)[0].slot_id, 'OLD');
  assert.strictEqual(free('A').status, 'FREE');
  assert.strictEqual(free('B').status, 'FREE');
  assert.strictEqual(Object.keys(events).length, 1, 'no replacement Calendar event is created');
});

test('B6-2 — normal CANCEL owns full lifecycle, proves terminal state, then releases', function() {
  reset();
  const result = publicCancel();
  assert.strictEqual(result.ok, true);
  assert.ok(result.data.reply.indexOf('تم إلغاء حجزك بنجاح') !== -1);
  assert.strictEqual(claim(PHONE), undefined);
  assert.strictEqual(confirmed(PHONE).length, 0);
  assert.strictEqual(free('OLD').status, 'FREE');
  assert.strictEqual(events.OLD_EVENT, undefined);
  assert.strictEqual(latest(PHONE).lifecycle_state, 'RELEASED');
});

test('B6-3 — CHANGE vs CHANGE: second public command is blocked before side effects', function() {
  reset();
  let second;
  calendarInterleave = function() { second = publicChange(); };
  const first = publicChange();
  assert.strictEqual(first.ok, true);
  assert.strictEqual(second.ok, true);
  assert.ok(second.data.reply.indexOf('تعذّر تغيير') !== -1);
  assert.strictEqual(createdEventCount, 1);
  assert.strictEqual(confirmed(PHONE).length, 1);
});

test('B6-4 — CHANGE vs CANCEL: Cancel is blocked while Change owns lifecycle', function() {
  reset();
  let second;
  calendarInterleave = function() { second = publicCancel(); };
  const first = publicChange();
  assert.strictEqual(first.ok, true);
  assert.strictEqual(second.ok, true);
  assert.ok(second.data.reply.indexOf('تعذّر إلغاء') !== -1);
  assert.strictEqual(confirmed(PHONE).length, 1);
  assert.strictEqual(confirmed(PHONE)[0].slot_id, 'A');
});

test('B6-5 — CANCEL vs CHANGE: Change is blocked while Cancel owns lifecycle', function() {
  reset();
  const originalDelete = sandbox.CalendarRepository.deleteLifecycleAppointmentEvent;
  let second;
  sandbox.CalendarRepository.deleteLifecycleAppointmentEvent = function() {
    second = publicChange();
    return originalDelete.apply(this, arguments);
  };
  const first = publicCancel();
  sandbox.CalendarRepository.deleteLifecycleAppointmentEvent = originalDelete;
  assert.strictEqual(first.ok, true);
  assert.strictEqual(second.ok, true);
  assert.ok(second.data.reply.indexOf('تعذّر تغيير') !== -1);
  assert.strictEqual(confirmed(PHONE).length, 0);
});

test('B6-6 — CANCEL vs CANCEL: second public command is blocked before side effects', function() {
  reset();
  const originalDelete = sandbox.CalendarRepository.deleteLifecycleAppointmentEvent;
  let second;
  sandbox.CalendarRepository.deleteLifecycleAppointmentEvent = function() {
    second = publicCancel();
    return originalDelete.apply(this, arguments);
  };
  const first = publicCancel();
  sandbox.CalendarRepository.deleteLifecycleAppointmentEvent = originalDelete;
  assert.strictEqual(first.ok, true);
  assert.strictEqual(second.ok, true);
  assert.ok(second.data.reply.indexOf('تعذّر إلغاء') !== -1);
  assert.strictEqual(confirmed(PHONE).length, 0);
});

test('B6-7 — explicit Calendar create failure retains ownership and creates recovery evidence', function() {
  reset();
  createFailure = true;
  const result = publicChange();
  assert.strictEqual(result.ok, true);
  assert.ok(claim(PHONE));
  assert.strictEqual(JSON.parse(claim(PHONE)).ownershipState, 'HELD_UNRESOLVED');
  assert.strictEqual(latest(PHONE).lifecycle_state, 'UNRESOLVED');
  assert.strictEqual(recoveryRows().length, 1);
  assert.strictEqual(alerts.length, 1);
  assert.strictEqual(confirmed(PHONE).length, 2);
});

test('B6-R4-2 — recovery correlates Calendar-created event when tag/response failed before Availability persistence', function() {
  reset();
  createAfterEffectFailure = true;
  publicChange();
  const unresolved = latest(PHONE);
  assert.strictEqual(unresolved.lifecycle_state, 'UNRESOLVED');
  assert.ok(claim(PHONE));
  assert.strictEqual(createdEventCount, 1);
  assert.strictEqual(free('A').status, 'CONFIRMED');
  assert.strictEqual(free('A').calendar_event_id, '');

  const result = sandbox.B6LifecycleService.recoverRecoveryCase(
    unresolved.recovery_case_id,
    { operatorId: 'doctor-1', authorityType: 'DOCTOR' },
    { type: 'RESOLVE_CHANGE' }
  );
  assert.strictEqual(result.ok, true);
  assert.strictEqual(claim(PHONE), undefined);
  assert.strictEqual(confirmed(PHONE).length, 1);
  assert.strictEqual(free('A').calendar_event_id, 'NEW_EVENT_1');
  assert.strictEqual(free('OLD').status, 'FREE');
  assert.strictEqual(events.OLD_EVENT, undefined);
  assert.strictEqual(events.NEW_EVENT_1.operationId, unresolved.operation_id);
  assert.strictEqual(createdEventCount, 1,
    'reconciliation must reuse the already-created event, never create another');
});

test('B6-R6-2 — recovery audit redacts full patient phone from fields and evidence text', function() {
  reset();
  createFailure = true;
  publicChange();
  const sheet = b6Sheets.B6_RECOVERY_AUDIT;
  assert.ok(sheet && sheet.rows.length === 1);
  const phoneIndex = sheet.headers.indexOf('phone');
  const evidenceIndex = sheet.headers.indexOf('evidence_summary');
  const auditRow = sheet.rows[0];
  assert.strictEqual(auditRow[phoneIndex], PHONE.slice(-4));
  assert.strictEqual(String(auditRow[evidenceIndex]).indexOf(PHONE), -1);
  const currentClaim = JSON.parse(claim(PHONE));
  assert.strictEqual(String(auditRow[evidenceIndex]).indexOf(currentClaim.ownerToken), -1);
});

test('B6-R6-1 — recovery alert transport failure does not alter lifecycle safety outcome', function() {
  reset();
  createFailure = true;
  alertFailure = true;
  const result = publicChange();
  assert.strictEqual(result.ok, true);
  assert.ok(claim(PHONE));
  assert.strictEqual(JSON.parse(claim(PHONE)).ownershipState, 'HELD_UNRESOLVED');
  assert.strictEqual(latest(PHONE).lifecycle_state, 'UNRESOLVED');
  assert.strictEqual(confirmed(PHONE).length, 2);
  assert.strictEqual(alerts.length, 0);
});

test('B6-8 — event ID persistence failure retains ownership and does not create a second event on retry', function() {
  reset();
  failEventIdPersistence = true;
  publicChange();
  assert.ok(claim(PHONE));
  assert.strictEqual(createdEventCount, 1);
  const retry = publicChange();
  assert.strictEqual(retry.ok, true);
  assert.strictEqual(createdEventCount, 1);
  assert.strictEqual(latest(PHONE).lifecycle_state, 'UNRESOLVED');
});

test('B6-9 — old Calendar deletion failure retains ownership', function() {
  reset();
  deleteFailure = true;
  publicChange();
  assert.ok(claim(PHONE));
  assert.strictEqual(JSON.parse(claim(PHONE)).ownershipState, 'HELD_UNRESOLVED');
  assert.strictEqual(latest(PHONE).lifecycle_state, 'UNRESOLVED');
  assert.ok(events.OLD_EVENT);
});

test('B6-10 — old Slot free failure retains ownership', function() {
  reset();
  failOldSlotFree = true;
  publicChange();
  assert.ok(claim(PHONE));
  assert.strictEqual(latest(PHONE).lifecycle_state, 'UNRESOLVED');
  assert.strictEqual(free('OLD').status, 'CONFIRMED');
});

test('B6-11 — checkpoint persistence ambiguity retains ownership', function() {
  reset();
  lifecycleAppendFailure = true;
  publicChange();
  assert.ok(claim(PHONE));
  assert.strictEqual(JSON.parse(claim(PHONE)).ownershipState, 'HELD_UNRESOLVED');
  assert.strictEqual(alerts.length, 1);
});

test('B6-12 — more than one confirmed appointment is recovery-required and blocks lifecycle effects', function() {
  reset();
  slots.find(function(item) { return item.slot_id === 'A'; }).status = 'CONFIRMED';
  slots.find(function(item) { return item.slot_id === 'A'; }).phone = PHONE;
  const result = publicChange();
  assert.strictEqual(result.ok, true);
  assert.ok(claim(PHONE));
  assert.strictEqual(JSON.parse(claim(PHONE)).ownershipState, 'HELD_UNRESOLVED');
  assert.strictEqual(createdEventCount, 0);
  assert.strictEqual(latest(PHONE).recovery_state, 'RECOVERY_REQUIRED');
});

test('B6-13 — zero confirmed appointments is REJECTED_NO_EFFECT with no claim, audit, or alert', function() {
  reset();
  slots.find(function(item) { return item.slot_id === 'OLD'; }).status = 'FREE';
  slots.find(function(item) { return item.slot_id === 'OLD'; }).phone = '';
  slots.find(function(item) { return item.slot_id === 'OLD'; }).calendar_event_id = '';
  const changeResult = publicChange();
  const cancelResult = publicCancel();
  assert.strictEqual(changeResult.ok, true);
  assert.strictEqual(cancelResult.ok, true);
  assert.ok(changeResult.data.reply.indexOf('لا يوجد لديك حجز مؤك') !== -1);
  assert.ok(cancelResult.data.reply.indexOf('لا يوجد لديك حجز') !== -1);
  assert.strictEqual(claim(PHONE), undefined);
  assert.strictEqual((b6Sheets.B6_LIFECYCLE || { rows: [] }).rows.length, 0);
  assert.strictEqual(recoveryRows().length, 0);
  assert.strictEqual(alerts.length, 0);
  assert.strictEqual(createdEventCount, 0);
});

test('B6-14 — legacy B4 claim blocks B6 without bypass or destructive migration', function() {
  reset();
  properties['change_claim:' + PHONE] = JSON.stringify({ ownerToken: 'LEGACY', phone: PHONE, oldSlotId: 'OLD', acquiredAtMs: 1 });
  const changeResult = publicChange();
  const cancelResult = publicCancel();
  assert.strictEqual(changeResult.ok, true);
  assert.strictEqual(cancelResult.ok, true);
  assert.ok(properties['change_claim:' + PHONE]);
  assert.strictEqual(claim(PHONE), undefined);
  assert.strictEqual(createdEventCount, 0);
  assert.ok(events.OLD_EVENT);
});

test('B6-15 — old B6 ownership has no TTL or automatic takeover', function() {
  reset();
  properties['b6_lifecycle_claim:' + PHONE] = JSON.stringify({ operation_id: 'B6_OLD', phone: PHONE, ownerToken: 'OLD', ownershipState: 'HELD_UNRESOLVED', acquiredAt: 1 });
  nowMs += 365 * 24 * 60 * 60 * 1000;
  publicChange();
  assert.strictEqual(JSON.parse(claim(PHONE)).ownerToken, 'OLD');
  assert.strictEqual(createdEventCount, 0);
});

test('B6-16 — many operation-tag matches is unresolved, not terminal success', function() {
  reset();
  manyMatches = true;
  publicChange();
  assert.ok(claim(PHONE));
  assert.strictEqual(latest(PHONE).lifecycle_state, 'UNRESOLVED');
});

test('B6-17 — zero operation-tag matches is unresolved, not terminal success', function() {
  reset();
  const originalFind = sandbox.CalendarRepository.findLifecycleEventsByOperationId;
  sandbox.CalendarRepository.findLifecycleEventsByOperationId = function(operationId, start, end, calendarId) {
    return sandbox.Result.ok({ calendarId: calendarId, operationId: operationId, matches: [] });
  };
  publicChange();
  sandbox.CalendarRepository.findLifecycleEventsByOperationId = originalFind;
  assert.ok(claim(PHONE));
  assert.strictEqual(latest(PHONE).lifecycle_state, 'UNRESOLVED');
});

test('B6-18 — Calendar absence ambiguity is unresolved, not terminal cancel', function() {
  reset();
  deleteFailure = true;
  publicCancel();
  assert.ok(claim(PHONE));
  assert.strictEqual(latest(PHONE).lifecycle_state, 'UNRESOLVED');
  assert.strictEqual(free('OLD').status, 'CONFIRMED');
});

test('B6-19 — release failure keeps RELEASE_PENDING ownership after terminal proof', function() {
  reset();
  propertyDeleteFailure = true;
  const result = publicChange();
  assert.strictEqual(result.ok, true);
  assert.ok(claim(PHONE));
  assert.strictEqual(JSON.parse(claim(PHONE)).ownershipState, 'RELEASE_PENDING');
  assert.strictEqual(latest(PHONE).lifecycle_state, 'RELEASE_PENDING');
  assert.ok(latest(PHONE).recovery_case_id);
  assert.strictEqual(recoveryRows().length, 1);
});

test('B6-20 — RESOLVE_CHANGE proves existing replacement, cleans old resources, and releases', function() {
  reset();
  failOldSlotFree = true;
  publicChange();
  const recoveryCaseId = latest(PHONE).recovery_case_id;
  const countBeforeRecovery = createdEventCount;
  failOldSlotFree = false;
  const result = sandbox.B6LifecycleService.recoverRecoveryCase(
    recoveryCaseId,
    { operatorId: 'doctor-1', authorityType: 'DOCTOR' },
    { type: 'RESOLVE_CHANGE' }
  );
  assert.strictEqual(result.ok, true);
  assert.strictEqual(createdEventCount, countBeforeRecovery);
  assert.strictEqual(claim(PHONE), undefined);
  assert.strictEqual(free('OLD').status, 'FREE');
  assert.strictEqual(confirmed(PHONE).length, 1);
  assert.strictEqual(confirmed(PHONE)[0].slot_id, 'A');
  assert.strictEqual(latest(PHONE).lifecycle_state, 'RELEASED');
});

test('B6-21 — RESOLVE_CANCEL proves absence, frees target, and releases', function() {
  reset();
  failOldSlotFree = true;
  publicCancel();
  const recoveryCaseId = latest(PHONE).recovery_case_id;
  failOldSlotFree = false;
  const result = sandbox.B6LifecycleService.recoverRecoveryCase(
    recoveryCaseId,
    { operatorId: 'doctor-1', authorityType: 'DOCTOR' },
    { type: 'RESOLVE_CANCEL' }
  );
  assert.strictEqual(result.ok, true);
  assert.strictEqual(claim(PHONE), undefined);
  assert.strictEqual(free('OLD').status, 'FREE');
  assert.strictEqual(confirmed(PHONE).length, 0);
  assert.strictEqual(latest(PHONE).lifecycle_state, 'RELEASED');
});

test('B6-22 — RESOLVE_CHANGE without a provable replacement event remains recovery-required and creates no event', function() {
  reset();
  createFailure = true;
  publicChange();
  const recoveryCaseId = latest(PHONE).recovery_case_id;
  const countBeforeRecovery = createdEventCount;
  const result = sandbox.B6LifecycleService.recoverRecoveryCase(
    recoveryCaseId,
    { operatorId: 'doctor-1', authorityType: 'DOCTOR' },
    { type: 'RESOLVE_CHANGE' }
  );
  assert.strictEqual(result.ok, false);
  assert.strictEqual(createdEventCount, countBeforeRecovery);
  assert.ok(claim(PHONE));
  assert.strictEqual(JSON.parse(claim(PHONE)).ownershipState, 'HELD_RECOVERY');
  assert.strictEqual(latest(PHONE).lifecycle_state, 'RECOVERY_REQUIRED');
});

test('B6-23 — RELEASE_PENDING journal blocks normal admission until CLOSE_RELEASE_PENDING proves and appends RELEASED', function() {
  reset();
  failReleasedCheckpoint = true;
  publicChange();
  const recoveryCaseId = latest(PHONE).recovery_case_id;
  assert.strictEqual(claim(PHONE), undefined);
  assert.strictEqual(latest(PHONE).lifecycle_state, 'RELEASE_PENDING');
  const blocked = publicCancel();
  assert.strictEqual(blocked.ok, true);
  assert.ok(blocked.data.reply.indexOf('تعذّر إلغاء') !== -1);
  assert.strictEqual(confirmed(PHONE).length, 1);

  failReleasedCheckpoint = false;
  const closed = sandbox.B6LifecycleService.recoverRecoveryCase(
    recoveryCaseId,
    { operatorId: 'doctor-1', authorityType: 'DOCTOR' },
    { type: 'CLOSE_RELEASE_PENDING' }
  );
  assert.strictEqual(closed.ok, true);
  assert.strictEqual(claim(PHONE), undefined);
  assert.strictEqual(latest(PHONE).lifecycle_state, 'RELEASED');
  const allowed = publicCancel();
  assert.strictEqual(allowed.ok, true);
  assert.ok(allowed.data.reply.indexOf('تم إلغاء') !== -1);
});

test('B6-R5-2 — CLOSE_RELEASE_PENDING safely reconciles a matching residual RELEASE_PENDING claim', function() {
  reset();
  propertyDeleteFailure = true;
  const completed = publicChange();
  assert.strictEqual(completed.ok, true);
  const recoveryCaseId = latest(PHONE).recovery_case_id;
  const residualClaim = JSON.parse(claim(PHONE));
  assert.strictEqual(residualClaim.ownershipState, 'RELEASE_PENDING');
  assert.strictEqual(residualClaim.operation_id, latest(PHONE).operation_id);

  propertyDeleteFailure = false;
  const closed = sandbox.B6LifecycleService.recoverRecoveryCase(
    recoveryCaseId,
    { operatorId: 'doctor-1', authorityType: 'DOCTOR' },
    { type: 'CLOSE_RELEASE_PENDING' }
  );
  assert.strictEqual(closed.ok, true);
  assert.strictEqual(closed.data.lifecycleState, 'RELEASED');
  assert.strictEqual(claim(PHONE), undefined);
  assert.strictEqual(free('OLD').status, 'FREE');
  assert.strictEqual(confirmed(PHONE).length, 1);
  assert.strictEqual(latest(PHONE).lifecycle_state, 'RELEASED');
});

test('B6-24 — CLOSE_RELEASE_PENDING requires the recovery execution token on re-entry', function() {
  reset();
  failReleasedCheckpoint = true;
  publicChange();
  const recoveryCaseId = latest(PHONE).recovery_case_id;
  assert.strictEqual(claim(PHONE), undefined);
  assert.strictEqual(latest(PHONE).lifecycle_state, 'RELEASE_PENDING');

  failReleasedCheckpoint = false;
  auditAppendFailure = true;
  const firstClose = sandbox.B6LifecycleService.recoverRecoveryCase(
    recoveryCaseId,
    { operatorId: 'doctor-1', authorityType: 'DOCTOR' },
    { type: 'CLOSE_RELEASE_PENDING' }
  );
  assert.strictEqual(firstClose.ok, false);
  const executionClaim = JSON.parse(claim(PHONE));
  const token = firstClose.error.details.recoveryOwnerToken;
  assert.strictEqual(executionClaim.ownershipState, 'HELD_RECOVERY');
  assert.strictEqual(executionClaim.recoveryOwnerToken, token);
  assert.strictEqual(latest(PHONE).lifecycle_state, 'RELEASE_PENDING');

  const missingToken = sandbox.B6LifecycleService.recoverRecoveryCase(
    recoveryCaseId,
    { operatorId: 'doctor-1', authorityType: 'DOCTOR' },
    { type: 'CLOSE_RELEASE_PENDING' }
  );
  const wrongToken = sandbox.B6LifecycleService.recoverRecoveryCase(
    recoveryCaseId,
    { operatorId: 'doctor-1', authorityType: 'DOCTOR' },
    { type: 'CLOSE_RELEASE_PENDING' },
    'WRONG_TOKEN'
  );
  assert.strictEqual(missingToken.ok, false);
  assert.strictEqual(missingToken.error.code, 'B6_RECOVERY_ALREADY_OWNED');
  assert.strictEqual(wrongToken.ok, false);
  assert.strictEqual(wrongToken.error.code, 'B6_RECOVERY_ALREADY_OWNED');

  auditAppendFailure = false;
  const closed = sandbox.B6LifecycleService.recoverRecoveryCase(
    recoveryCaseId,
    { operatorId: 'doctor-1', authorityType: 'DOCTOR' },
    { type: 'CLOSE_RELEASE_PENDING' },
    token
  );
  assert.strictEqual(closed.ok, true);
  assert.strictEqual(claim(PHONE), undefined);
  assert.strictEqual(latest(PHONE).lifecycle_state, 'RELEASED');
});

test('B6-25 — recovery authorization rejects absent operator and non-Doctor authority', function() {
  reset();
  createFailure = true;
  publicChange();
  const recoveryCaseId = latest(PHONE).recovery_case_id;
  const missingOperator = sandbox.B6LifecycleService.recoverRecoveryCase(
    recoveryCaseId,
    { operatorId: '', authorityType: 'DOCTOR' },
    { type: 'RESOLVE_CHANGE' }
  );
  const wrongAuthority = sandbox.B6LifecycleService.recoverRecoveryCase(
    recoveryCaseId,
    { operatorId: 'operator-1', authorityType: 'ADMIN' },
    { type: 'RESOLVE_CHANGE' }
  );
  const freeFormDecision = sandbox.B6LifecycleService.recoverRecoveryCase(
    recoveryCaseId,
    { operatorId: 'doctor-1', authorityType: 'DOCTOR' },
    { type: 'GUESS_SUCCESS' }
  );
  assert.strictEqual(missingOperator.ok, false);
  assert.strictEqual(wrongAuthority.ok, false);
  assert.strictEqual(freeFormDecision.ok, false);
  assert.ok(claim(PHONE));
});

test('B6-26 — recovery audit ambiguity blocks recovery mutation and retains ownership', function() {
  reset();
  failOldSlotFree = true;
  publicChange();
  const recoveryCaseId = latest(PHONE).recovery_case_id;
  failOldSlotFree = false;
  auditAppendFailure = true;
  const result = sandbox.B6LifecycleService.recoverRecoveryCase(
    recoveryCaseId,
    { operatorId: 'doctor-1', authorityType: 'DOCTOR' },
    { type: 'RESOLVE_CHANGE' }
  );
  assert.strictEqual(result.ok, false);
  assert.ok(claim(PHONE));
  assert.strictEqual(JSON.parse(claim(PHONE)).ownershipState, 'HELD_RECOVERY');
  assert.strictEqual(confirmed(PHONE).length, 2);
  assert.ok(events.OLD_EVENT === undefined);
});

test('B6-27 — ambiguous recovery audit write never releases ownership', function() {
  reset();
  auditAppendFailure = true;
  createFailure = true;
  publicChange();
  assert.ok(claim(PHONE));
  assert.strictEqual(JSON.parse(claim(PHONE)).ownershipState, 'HELD_UNRESOLVED');
});

test('B6-R8-1 — final architecture keeps one B6 lifecycle owner and external effects outside the slot fence', function() {
  const appointmentSource = fs.readFileSync(path.join(ROOT, 'AppointmentRepository.js'), 'utf8');
  const lifecycleSource = fs.readFileSync(path.join(ROOT, 'Application/B6LifecycleService.js'), 'utf8');
  const whatsAppAdapter = fs.readFileSync(path.join(ROOT, 'Infrastructure/WhatsAppAdapter.js'), 'utf8');
  const telegramAdapter = fs.readFileSync(path.join(ROOT, 'Infrastructure/TelegramAdapter.js'), 'utf8');
  const routerSource = fs.readFileSync(path.join(ROOT, 'Core/Router.js'), 'utf8');
  const rescheduleSource = fs.readFileSync(path.join(ROOT, 'Application/PatientRescheduleService.js'), 'utf8');
  const calendarSource = fs.readFileSync(path.join(ROOT, 'Infrastructure/GoogleCalendar.js'), 'utf8');

  const fenceStart = appointmentSource.indexOf('atomicUpdateB6OwnedSlot(');
  const fenceEnd = appointmentSource.indexOf('listB6LifecycleOwnershipClaims()', fenceStart);
  assert.ok(fenceStart >= 0 && fenceEnd > fenceStart);
  const fenceBody = appointmentSource.slice(fenceStart, fenceEnd);
  assert.ok(fenceBody.indexOf('getB6LifecycleOwnershipWithinScriptLock') !== -1);
  assert.ok(fenceBody.indexOf('_matchesB6OwnershipToken') !== -1);
  assert.ok(fenceBody.indexOf('SlotRepository.atomicUpdateWithinScriptLock') !== -1);
  assert.strictEqual(fenceBody.indexOf('CalendarRepository'), -1);
  assert.strictEqual(fenceBody.indexOf('MessagingPolicyService'), -1);
  assert.strictEqual(fenceBody.indexOf('CalendarApp'), -1);

  assert.strictEqual(whatsAppAdapter.indexOf('B6LifecycleService'), -1);
  assert.strictEqual(telegramAdapter.indexOf('B6LifecycleService'), -1);
  assert.strictEqual(whatsAppAdapter.indexOf('ChangeService'), -1);
  assert.strictEqual(telegramAdapter.indexOf('ChangeService'), -1);
  assert.strictEqual(whatsAppAdapter.indexOf('CancelService'), -1);
  assert.strictEqual(telegramAdapter.indexOf('CancelService'), -1);
  assert.ok(routerSource.indexOf('PatientRescheduleService.begin(phone, Config.VOCABULARY.STATUS.CONFIRMED') !== -1);
  assert.ok(routerSource.indexOf('CancelService.cancelAppointment(phone)') !== -1);
  const confirmStart = rescheduleSource.indexOf('_confirm: function(');
  const confirmEnd = rescheduleSource.indexOf('_releaseOriginalAfterReplacement: function(', confirmStart);
  const resumeStart = rescheduleSource.indexOf('_resumeProcessing: function(');
  const resumeEnd = rescheduleSource.indexOf('_reserveSelectedCandidate: function(', resumeStart);
  assert.ok(confirmStart >= 0 && confirmEnd > confirmStart,
    'normal reschedule confirmation boundary must exist');
  assert.ok(resumeStart >= 0 && resumeEnd > resumeStart,
    'RESCHEDULE_PROCESSING re-entry boundary must exist');
  const confirmBody = rescheduleSource.slice(confirmStart, confirmEnd);
  const resumeBody = rescheduleSource.slice(resumeStart, resumeEnd);
  assert.ok(confirmBody.indexOf('ChangeService.changeConfirmedAppointment(phone, {') !== -1 &&
    confirmBody.indexOf('targetSlotId: target.slot_id') !== -1,
    'normal confirmed rescheduling must delegate its selected target to the shared B6 CHANGE application service');
  assert.ok(resumeBody.indexOf('ChangeService.changeConfirmedAppointment(phone, {') !== -1 &&
    resumeBody.indexOf('targetSlotId: session.reschedule_selected_slot_id') !== -1,
    'RESCHEDULE_PROCESSING re-entry must delegate its persisted target to the same B6 CHANGE application service');
  assert.ok(lifecycleSource.indexOf('begin: function(phone, command)') !== -1);
  assert.strictEqual(lifecycleSource.indexOf('class B6LifecycleEngine'), -1);
  assert.strictEqual(calendarSource.indexOf('LockService'), -1);
  assert.strictEqual(calendarSource.indexOf('Lock.runExclusive'), -1);
});

test('B6-28 — structural: dedicated stores, operation tag, and no public recovery entry are present', function() {
  const lifecycleSource = fs.readFileSync(path.join(ROOT, 'Repositories/B6LifecycleRepository.js'), 'utf8');
  const auditSource = fs.readFileSync(path.join(ROOT, 'Repositories/B6RecoveryAuditRepository.js'), 'utf8');
  const calendarSource = fs.readFileSync(path.join(ROOT, 'Infrastructure/GoogleCalendar.js'), 'utf8');
  const serviceSource = fs.readFileSync(path.join(ROOT, 'Application/B6LifecycleService.js'), 'utf8');
  const alertRepositorySource = fs.readFileSync(path.join(ROOT, 'Repositories/B6RecoveryAlertRepository.js'), 'utf8');
  const alertInfrastructureSource = fs.readFileSync(path.join(ROOT, 'Infrastructure/B6RecoveryAlert.js'), 'utf8');
  const webhookSource = fs.readFileSync(path.join(ROOT, 'Webhook.js'), 'utf8');
  assert.ok(lifecycleSource.indexOf("SHEET_NAME: 'B6_LIFECYCLE'") !== -1);
  assert.ok(auditSource.indexOf("SHEET_NAME: 'B6_RECOVERY_AUDIT'") !== -1);
  assert.ok(calendarSource.indexOf("B6_OPERATION_TAG_KEY: 'operation_id'") !== -1);
  assert.ok(calendarSource.indexOf('event.setTag') !== -1);
  assert.ok(calendarSource.indexOf('getEvents(startTime, endTime)') !== -1);
  assert.ok(serviceSource.indexOf('recoverRecoveryCase') !== -1);
  assert.strictEqual(serviceSource.indexOf('PropertiesService'), -1);
  assert.strictEqual(serviceSource.indexOf('WhatsAppAdapter'), -1);
  assert.strictEqual(serviceSource.indexOf('CalendarApp'), -1);
  assert.strictEqual(serviceSource.indexOf('GoogleSheets'), -1);
  assert.ok(alertRepositorySource.indexOf('B6RecoveryAlert.notifyRecoveryRequired') !== -1);
  assert.strictEqual(alertRepositorySource.indexOf('PropertiesService'), -1);
  assert.strictEqual(alertRepositorySource.indexOf('WhatsAppAdapter'), -1);
  assert.ok(alertInfrastructureSource.indexOf('PropertiesService') !== -1);
  assert.strictEqual(alertInfrastructureSource.indexOf('MessagingPolicyService'), -1);
  assert.ok(alertInfrastructureSource.indexOf('sendFn') !== -1);
  assert.ok(serviceSource.indexOf('MessagingPolicyService.sendProactive') !== -1);
  assert.strictEqual(webhookSource.indexOf('recoverRecoveryCase'), -1);
});

test('B6-29 — structural: no TTL/automatic takeover; confirmed lifecycle writes use owner fencing', function() {
  const appointmentSource = fs.readFileSync(path.join(ROOT, 'AppointmentRepository.js'), 'utf8');
  const changeSource = fs.readFileSync(path.join(ROOT, 'Changeservice.js'), 'utf8');
  const cancelSource = fs.readFileSync(path.join(ROOT, 'Application/CancelService.js'), 'utf8');
  const lifecycleSource = fs.readFileSync(path.join(ROOT, 'Application/B6LifecycleService.js'), 'utf8');
  assert.ok(appointmentSource.indexOf("'b6_lifecycle_claim:' + phone") !== -1);
  assert.strictEqual(appointmentSource.indexOf('setTimeout'), -1);
  assert.strictEqual(appointmentSource.indexOf('safeTakeover'), -1);
  assert.ok(appointmentSource.indexOf('atomicUpdateB6OwnedSlot') !== -1);
  assert.ok(changeSource.indexOf('B6LifecycleService.COMMANDS.CHANGE') !== -1);
  assert.ok(cancelSource.indexOf('B6LifecycleService.COMMANDS.CANCEL') !== -1);
  assert.ok(changeSource.indexOf('AppointmentRepository.atomicUpdateB6OwnedSlot') !== -1);
  assert.ok(cancelSource.indexOf('AppointmentRepository.atomicUpdateB6OwnedSlot') !== -1);
  assert.ok(lifecycleSource.indexOf('AppointmentRepository.atomicUpdateB6OwnedSlot') !== -1);
});

test('B6-30 — completed RELEASED lifecycle rejects a second recovery attempt with the same recovery case', function() {
  reset();
  publicChange();
  const completed = latest(PHONE);
  const eventCountBeforeRecovery = createdEventCount;
  const result = sandbox.B6LifecycleService.recoverRecoveryCase(
    completed.recovery_case_id,
    { operatorId: 'doctor-1', authorityType: 'DOCTOR' },
    { type: 'RESOLVE_CHANGE' }
  );
  assert.strictEqual(result.ok, false);
  assert.strictEqual(result.error.code, 'B6_RECOVERY_NOT_ELIGIBLE');
  assert.strictEqual(claim(PHONE), undefined);
  assert.strictEqual(latest(PHONE).lifecycle_state, 'RELEASED');
  assert.strictEqual(createdEventCount, eventCountBeforeRecovery);
});

test('B6-31 — ACTIVE and RESOLVED lifecycle records reject recovery without creating ownership or mutating resources', function() {
  reset();
  const activeRecord = sandbox.B6LifecycleRepository.appendCheckpoint({
    operation_id: 'B6_ACTIVE_CASE',
    phone: PHONE,
    command: 'CANCEL',
    old_slot_id: 'OLD',
    lifecycle_state: 'ACTIVE_POST_EFFECT',
    ownership_state: 'HELD_ACTIVE',
    checkpoint: 'CALENDAR_DELETE_ATTEMPTED',
    recovery_case_id: 'RCV_ACTIVE_CASE'
  });
  const resolvedRecord = sandbox.B6LifecycleRepository.appendCheckpoint({
    operation_id: 'B6_RESOLVED_CASE',
    phone: PHONE,
    command: 'CANCEL',
    old_slot_id: 'OLD',
    lifecycle_state: 'RESOLVED_CANCEL',
    ownership_state: 'RELEASED',
    checkpoint: 'RELEASED',
    recovery_case_id: 'RCV_RESOLVED_CASE'
  });
  assert.strictEqual(activeRecord.ok, true);
  assert.strictEqual(resolvedRecord.ok, true);

  const eventCountBefore = createdEventCount;
  const activeAttempt = sandbox.B6LifecycleService.recoverRecoveryCase(
    'RCV_ACTIVE_CASE',
    { operatorId: 'doctor-1', authorityType: 'DOCTOR' },
    { type: 'RESOLVE_CANCEL' }
  );
  const resolvedAttempt = sandbox.B6LifecycleService.recoverRecoveryCase(
    'RCV_RESOLVED_CASE',
    { operatorId: 'doctor-1', authorityType: 'DOCTOR' },
    { type: 'RESOLVE_CANCEL' }
  );
  assert.strictEqual(activeAttempt.ok, false);
  assert.strictEqual(activeAttempt.error.code, 'B6_RECOVERY_NOT_ELIGIBLE');
  assert.strictEqual(resolvedAttempt.ok, false);
  assert.strictEqual(resolvedAttempt.error.code, 'B6_RECOVERY_NOT_ELIGIBLE');
  assert.strictEqual(claim(PHONE), undefined);
  assert.strictEqual(createdEventCount, eventCountBefore);
  assert.ok(events.OLD_EVENT);
  assert.strictEqual(free('OLD').status, 'CONFIRMED');
});

test('B6-32 — deterministic recovery interleave blocks a second execution and normal lifecycle commands', function() {
  reset();
  failOldSlotFree = true;
  publicChange();
  const recoveryCaseId = latest(PHONE).recovery_case_id;
  failOldSlotFree = false;
  const eventCountBeforeRecovery = createdEventCount;
  let executionBRecovery;
  let executionBChange;
  let executionBCancel;

  recoveryInterleave = function() {
    executionBRecovery = sandbox.B6LifecycleService.recoverRecoveryCase(
      recoveryCaseId,
      { operatorId: 'doctor-A', authorityType: 'DOCTOR' },
      { type: 'RESOLVE_CHANGE' }
    );
    executionBChange = publicChange();
    executionBCancel = publicCancel();
  };

  const doctorA = sandbox.B6LifecycleService.recoverRecoveryCase(
    recoveryCaseId,
    { operatorId: 'doctor-A', authorityType: 'DOCTOR' },
    { type: 'RESOLVE_CHANGE' }
  );

  assert.strictEqual(doctorA.ok, true);
  assert.strictEqual(executionBRecovery.ok, false);
  assert.strictEqual(executionBRecovery.error.code, 'LOCK_TIMEOUT',
    'the non-reentrant ScriptLock must reject an interleaved recovery while a fenced slot write is in progress');
  assert.strictEqual(executionBChange.ok, true);
  assert.strictEqual(executionBCancel.ok, true);
  assert.ok(executionBChange.data.reply.indexOf('تعذّر تغيير') !== -1);
  assert.ok(executionBCancel.data.reply.indexOf('تعذّر إلغاء') !== -1);
  assert.strictEqual(createdEventCount, eventCountBeforeRecovery);
  assert.strictEqual(claim(PHONE), undefined);
  assert.strictEqual(latest(PHONE).lifecycle_state, 'RELEASED');
});

test('B6-33 — same operator re-entry requires the exact recoveryOwnerToken', function() {
  reset();
  createFailure = true;
  publicChange();
  const recoveryCaseId = latest(PHONE).recovery_case_id;

  const first = sandbox.B6LifecycleService.recoverRecoveryCase(
    recoveryCaseId,
    { operatorId: 'doctor-A', authorityType: 'DOCTOR' },
    { type: 'RESOLVE_CHANGE' }
  );
  assert.strictEqual(first.ok, false);
  const token = first.error.details.recoveryOwnerToken;
  const claimAfterFirst = JSON.parse(claim(PHONE));
  assert.strictEqual(claimAfterFirst.ownershipState, 'HELD_RECOVERY');
  assert.strictEqual(claimAfterFirst.recoveryOwnerToken, token);

  const missingToken = sandbox.B6LifecycleService.recoverRecoveryCase(
    recoveryCaseId,
    { operatorId: 'doctor-A', authorityType: 'DOCTOR' },
    { type: 'RESOLVE_CHANGE' }
  );
  const wrongToken = sandbox.B6LifecycleService.recoverRecoveryCase(
    recoveryCaseId,
    { operatorId: 'doctor-A', authorityType: 'DOCTOR' },
    { type: 'RESOLVE_CHANGE' },
    'WRONG_TOKEN'
  );
  const correctToken = sandbox.B6LifecycleService.recoverRecoveryCase(
    recoveryCaseId,
    { operatorId: 'doctor-A', authorityType: 'DOCTOR' },
    { type: 'RESOLVE_CHANGE' },
    token
  );
  assert.strictEqual(missingToken.ok, false);
  assert.strictEqual(missingToken.error.code, 'B6_RECOVERY_ALREADY_OWNED');
  assert.strictEqual(wrongToken.ok, false);
  assert.strictEqual(wrongToken.error.code, 'B6_RECOVERY_ALREADY_OWNED');
  assert.strictEqual(correctToken.ok, false);
  assert.notStrictEqual(correctToken.error.code, 'B6_RECOVERY_ALREADY_OWNED');
  assert.strictEqual(JSON.parse(claim(PHONE)).recoveryOwnerToken, token);
});

test('B6-35 — recovery inspection is doctor-only, read-only, and exposes current ownership/evidence', function() {
  reset();
  failOldSlotFree = true;
  publicChange();
  const recoveryCaseId = latest(PHONE).recovery_case_id;
  assert.ok(recoveryCaseId);
  const beforeRows = b6Sheets.B6_LIFECYCLE.rows.length;
  const beforeAudit = recoveryRows().length;
  const denied = sandbox.B6LifecycleService.inspectRecoveryCase(
    recoveryCaseId, { operatorId: 'patient-1', authorityType: 'PATIENT' }
  );
  assert.strictEqual(denied.ok, false);
  assert.strictEqual(denied.error.code, 'B6_RECOVERY_AUTHORIZATION_REQUIRED');

  const inspected = sandbox.B6LifecycleService.inspectRecoveryCase(
    recoveryCaseId, { operatorId: 'doctor-1', authorityType: 'DOCTOR' }
  );
  assert.strictEqual(inspected.ok, true);
  assert.strictEqual(inspected.data.recoveryCaseId, recoveryCaseId);
  assert.strictEqual(inspected.data.currentOwnership.present, true);
  assert.strictEqual(inspected.data.currentOwnership.ownershipState, 'HELD_UNRESOLVED');
  assert.strictEqual(inspected.data.activeAppointments.length, 2);
  assert.strictEqual(b6Sheets.B6_LIFECYCLE.rows.length, beforeRows,
    'read-only inspection must not append lifecycle checkpoints');
  assert.strictEqual(recoveryRows().length, beforeAudit,
    'read-only inspection must not append recovery audit rows');
});

test('B6-R3-3 — injected initial journal failure leaves a discoverable fenced claim', function() {
  reset();
  lifecycleAppendFailure = true;
  publicChange();
  const raw = claim(PHONE);
  assert.ok(raw, 'claim must survive an ambiguous initial journal append');
  const stored = JSON.parse(raw);
  assert.strictEqual(stored.ownershipState, 'HELD_UNRESOLVED');
  assert.ok(stored.recoveryCaseId);
  assert.strictEqual(b6Sheets.B6_LIFECYCLE.rows.length, 0);

  const listed = sandbox.B6LifecycleService.listRecoveryCases(
    { operatorId: 'doctor-1', authorityType: 'DOCTOR' }
  );
  assert.strictEqual(listed.ok, true);
  const item = listed.data.cases.find(function(row) {
    return row.recoveryCaseId === stored.recoveryCaseId;
  });
  assert.ok(item);
  assert.strictEqual(item.lifecycleState, 'CLAIM_WITHOUT_JOURNAL');
  assert.strictEqual(item.actionable, false);
  assert.strictEqual(item.reconciliationRequired, true);

  lifecycleAppendFailure = false;
  const inspected = sandbox.B6LifecycleService.inspectRecoveryCase(
    stored.recoveryCaseId, { operatorId: 'doctor-1', authorityType: 'DOCTOR' }
  );
  assert.strictEqual(inspected.ok, true);
  assert.strictEqual(inspected.data.currentOwnership.present, true);
  assert.strictEqual(inspected.data.reconciliationRequired, true);
  assert.strictEqual(claim(PHONE), raw,
    'inspection must not release, rotate, or otherwise mutate the original claim');
});

test('B6-R3-2 — claim without lifecycle journal is visible as non-actionable reconciliation work', function() {
  reset();
  sandbox.B6LifecycleRepository.ensureStore();
  properties['b6_lifecycle_claim:' + PHONE] = JSON.stringify({
    operation_id: 'B6_ORPHAN_OPERATION',
    phone: PHONE,
    ownerToken: 'MUST_NOT_LEAK',
    recoveryCaseId: 'RCV_ORPHAN_OPERATION',
    ownershipState: 'HELD_ACTIVE',
    command: 'CHANGE',
    oldSlotId: 'OLD'
  });
  const listed = sandbox.B6LifecycleService.listRecoveryCases(
    { operatorId: 'doctor-1', authorityType: 'DOCTOR' }
  );
  assert.strictEqual(listed.ok, true);
  assert.strictEqual(listed.data.totalCount, 1);
  const item = listed.data.cases[0];
  assert.strictEqual(item.operationId, 'B6_ORPHAN_OPERATION');
  assert.strictEqual(item.lifecycleState, 'CLAIM_WITHOUT_JOURNAL');
  assert.strictEqual(item.command, 'CHANGE');
  assert.strictEqual(item.oldSlotId, 'OLD');
  assert.strictEqual(item.ownershipState, 'HELD_ACTIVE');
  assert.strictEqual(item.phoneSuffix, PHONE.slice(-4));
  assert.strictEqual(item.actionable, false);
  assert.strictEqual(item.reconciliationRequired, true);
  assert.strictEqual(item.inspectable, true);
  const inspected = sandbox.B6LifecycleService.inspectRecoveryCase(
    'RCV_ORPHAN_OPERATION', { operatorId: 'doctor-1', authorityType: 'DOCTOR' }
  );
  assert.strictEqual(inspected.ok, true);
  assert.strictEqual(inspected.data.lifecycleState, 'CLAIM_WITHOUT_JOURNAL');
  assert.strictEqual(inspected.data.reconciliationRequired, true);
  assert.strictEqual(inspected.data.reconciliationStatus, 'NEEDS_RECONCILIATION');
  assert.strictEqual(inspected.data.currentOwnership.present, true);
  assert.strictEqual(inspected.data.oldSlot.phoneMatches, true);
  assert.strictEqual(JSON.stringify(item).indexOf('MUST_NOT_LEAK'), -1);
  assert.strictEqual(JSON.stringify(item).indexOf(PHONE), -1);
});

test('B6-R5-4 — residual claim after terminal CHANGE is cleaned only after live terminal proof', function() {
  reset();
  const completed = publicChange();
  assert.strictEqual(completed.ok, true);
  const terminal = latest(PHONE);
  assert.strictEqual(terminal.lifecycle_state, 'RELEASED');
  properties['b6_lifecycle_claim:' + PHONE] = JSON.stringify({
    operation_id: terminal.operation_id,
    phone: PHONE,
    ownerToken: 'STALE_TERMINAL_OWNER',
    recoveryCaseId: terminal.recovery_case_id,
    ownershipState: 'HELD_ACTIVE',
    command: 'CHANGE',
    oldSlotId: terminal.old_slot_id
  });
  const listed = sandbox.B6LifecycleService.listRecoveryCases(
    { operatorId: 'doctor-1', authorityType: 'DOCTOR' }
  );
  assert.strictEqual(listed.ok, true);
  const item = listed.data.cases.find(function(row) { return row.operationId === terminal.operation_id; });
  assert.ok(item);
  assert.strictEqual(item.lifecycleState, 'CLAIM_WITH_TERMINAL_OR_NONBLOCKING_JOURNAL');
  assert.strictEqual(item.actionable, true);

  const result = sandbox.B6LifecycleService.recoverRecoveryCase(
    terminal.recovery_case_id,
    { operatorId: 'doctor-1', authorityType: 'DOCTOR' },
    { type: 'CLEANUP_TERMINAL_CLAIM' }
  );
  assert.strictEqual(result.ok, true, JSON.stringify(result));
  assert.strictEqual(result.data.terminalClaimCleanup, true);
  assert.strictEqual(claim(PHONE), undefined);
  assert.strictEqual(confirmed(PHONE).length, 1);
  assert.strictEqual(free('OLD').status, 'FREE');
  assert.strictEqual(latest(PHONE).lifecycle_state, 'RELEASED');
  assert.strictEqual(createdEventCount, 1,
    'terminal claim cleanup must not create another Calendar event');
});

test('B6-R5-6 — terminal claim cleanup requires durable pre-release audit', function() {
  reset();
  publicChange();
  const terminal = latest(PHONE);
  properties['b6_lifecycle_claim:' + PHONE] = JSON.stringify({
    operation_id: terminal.operation_id,
    phone: PHONE,
    ownerToken: 'STALE_TERMINAL_OWNER',
    recoveryCaseId: terminal.recovery_case_id,
    ownershipState: 'HELD_ACTIVE',
    command: 'CHANGE',
    oldSlotId: terminal.old_slot_id
  });
  auditAppendFailure = true;
  const result = sandbox.B6LifecycleService.recoverRecoveryCase(
    terminal.recovery_case_id,
    { operatorId: 'doctor-1', authorityType: 'DOCTOR' },
    { type: 'CLEANUP_TERMINAL_CLAIM' }
  );
  assert.strictEqual(result.ok, false);
  assert.strictEqual(result.error.code, 'B6_RECOVERY_AUDIT_PERSISTENCE_UNKNOWN');
  const retained = JSON.parse(claim(PHONE));
  assert.ok(retained, 'claim must remain when the independent decision audit cannot be persisted');
  assert.strictEqual(retained.ownershipState, 'HELD_RECOVERY');
  assert.strictEqual(latest(PHONE).lifecycle_state, 'RELEASED',
    'audit failure must occur before appending RELEASE_PENDING or RELEASED cleanup checkpoints');
});

test('B6-R5-5 — terminal claim cleanup rejects a claim belonging to another operation', function() {
  reset();
  publicChange();
  const terminal = latest(PHONE);
  properties['b6_lifecycle_claim:' + PHONE] = JSON.stringify({
    operation_id: 'B6_DIFFERENT_OPERATION',
    phone: PHONE,
    ownerToken: 'OTHER_OWNER',
    recoveryCaseId: terminal.recovery_case_id,
    ownershipState: 'HELD_ACTIVE',
    command: 'CHANGE',
    oldSlotId: terminal.old_slot_id
  });
  const result = sandbox.B6LifecycleService.recoverRecoveryCase(
    terminal.recovery_case_id,
    { operatorId: 'doctor-1', authorityType: 'DOCTOR' },
    { type: 'CLEANUP_TERMINAL_CLAIM' }
  );
  assert.strictEqual(result.ok, false);
  assert.ok(claim(PHONE));
  assert.strictEqual(JSON.parse(claim(PHONE)).operation_id, 'B6_DIFFERENT_OPERATION');
});

test('B6-R5-1 — active pre-effect lifecycle cases are inspectable but not actionable', function() {
  reset();
  sandbox.B6LifecycleRepository.ensureStore();
  const operationId = 'B6_ACTIVE_OPERATION';
  const recoveryCaseId = 'RCV_ACTIVE_OPERATION';
  properties['b6_lifecycle_claim:' + PHONE] = JSON.stringify({
    operation_id: operationId,
    phone: PHONE,
    ownerToken: 'PRIVATE_ACTIVE_TOKEN',
    recoveryCaseId: recoveryCaseId,
    ownershipState: 'HELD_ACTIVE',
    command: 'CHANGE',
    oldSlotId: 'OLD'
  });
  const appended = sandbox.B6LifecycleRepository.appendCheckpoint({
    operation_id: operationId,
    phone: PHONE,
    command: 'CHANGE',
    old_slot_id: 'OLD',
    new_slot_id: '',
    lifecycle_state: 'ACTIVE_PRE_EFFECT',
    ownership_state: 'HELD_ACTIVE',
    checkpoint: 'OWNERSHIP_ACQUIRED',
    calendar_correlation_id: operationId,
    recovery_case_id: recoveryCaseId
  });
  assert.strictEqual(appended.ok, true);

  const listed = sandbox.B6LifecycleService.listRecoveryCases(
    { operatorId: 'doctor-1', authorityType: 'DOCTOR' }
  );
  assert.strictEqual(listed.ok, true);
  const item = listed.data.cases.find(function(row) { return row.recoveryCaseId === recoveryCaseId; });
  assert.ok(item);
  assert.strictEqual(item.inspectable, true);
  assert.strictEqual(item.actionable, false);

  const beforeRows = b6Sheets.B6_LIFECYCLE.rows.length;
  const inspected = sandbox.B6LifecycleService.inspectRecoveryCase(
    recoveryCaseId, { operatorId: 'doctor-1', authorityType: 'DOCTOR' }
  );
  assert.strictEqual(inspected.ok, true);
  assert.strictEqual(inspected.data.lifecycleState, 'ACTIVE_PRE_EFFECT');
  assert.strictEqual(inspected.data.currentOwnership.present, true);
  assert.strictEqual(inspected.data.oldSlot.phoneMatches, true);
  assert.strictEqual(b6Sheets.B6_LIFECYCLE.rows.length, beforeRows,
    'active inspection is read-only and must not alter lifecycle evidence');
});

test('B6-36 — recovery inventory is doctor-only and reports unresolved cases without exposing full phone', function() {
  reset();
  failOldSlotFree = true;
  publicChange();
  const denied = sandbox.B6LifecycleService.listRecoveryCases(
    { operatorId: 'patient-1', authorityType: 'PATIENT' }
  );
  assert.strictEqual(denied.ok, false);
  const listed = sandbox.B6LifecycleService.listRecoveryCases(
    { operatorId: 'doctor-1', authorityType: 'DOCTOR' }
  );
  assert.strictEqual(listed.ok, true);
  assert.strictEqual(listed.data.totalCount, 1);
  assert.ok(listed.data.cases[0].recoveryCaseId);
  assert.strictEqual(listed.data.cases[0].phoneSuffix, PHONE.slice(-4));
  assert.strictEqual(listed.data.cases[0].phone, undefined);
});

test('B6-34 — GoogleCalendar lifecycle infrastructure preserves the Advanced Calendar Service contract', function() {
  const calendarSource = fs.readFileSync(path.join(ROOT, 'Infrastructure/GoogleCalendar.js'), 'utf8');
  const tagStore = {};
  let deleted = false;
  let apiListCalls = 0;
  let apiListArgs = null;

  const event = {
    getId: function() { return 'INFRA_EVENT@google.com'; },
    setTag: function(key, value) { tagStore[key] = value; return this; },
    getTag: function(key) { return tagStore[key] || ''; },
    deleteEvent: function() { deleted = true; }
  };
  const calendar = {
    getId: function() { return 'INFRA_CAL'; },
    createEvent: function() { deleted = false; return event; },
    getEventById: function(id) { return deleted ? null : (id === 'INFRA_EVENT@google.com' ? event : null); },
    getEvents: function() { return deleted ? [] : [event]; }
  };
  const isolated = vm.createContext({
    CalendarApp: {
      getDefaultCalendar: function() { return calendar; },
      getCalendarById: function() { return calendar; }
    },
    Calendar: {
      Events: {
        list: function(calendarId, args) {
          apiListCalls += 1;
          apiListArgs = { calendarId: calendarId, args: args };
          if (calendarId !== 'INFRA_CAL' || args.iCalUID !== 'INFRA_EVENT@google.com' || args.showDeleted !== false) {
            return { items: [{ id: 'api-event-id', iCalUID: 'INFRA_EVENT@google.com', status: 'confirmed' }] };
          }
          return deleted
            ? { items: [] }
            : { items: [{ id: 'api-event-id', iCalUID: 'INFRA_EVENT@google.com', status: 'confirmed' }] };
        }
      }
    }
  });

  vm.runInContext(calendarSource + '\nthis.GoogleCalendar = GoogleCalendar;', isolated, { filename: 'Infrastructure/GoogleCalendar.js' });
  const created = isolated.GoogleCalendar.createLifecycleEvent({
    title: 't', startTime: new Date(NOW_MS), endTime: new Date(NOW_MS + 60000), description: 'd', operationId: 'B6_INFRA'
  });
  assert.strictEqual(created.eventId, 'INFRA_EVENT@google.com');
  assert.strictEqual(tagStore.operation_id, 'B6_INFRA');
  const matches = isolated.GoogleCalendar.findLifecycleEventsByOperationId('B6_INFRA', new Date(NOW_MS), new Date(NOW_MS + 86400000), 'INFRA_CAL');
  assert.strictEqual(matches.matches.length, 1);

  const deletedResult = isolated.GoogleCalendar.deleteLifecycleEvent('INFRA_EVENT@google.com', 'INFRA_CAL', 'B6_INFRA');
  assert.strictEqual(deletedResult.status, 'ABSENCE_OBSERVED');
  assert.strictEqual(deletedResult.deleteConfirmed, true);
  assert.strictEqual(deletedResult.absenceObserved, true);
  assert.strictEqual(deletedResult.matchingEventCount, 0);
  assert.strictEqual(deletedResult.verificationAttempts, 1);
  assert.strictEqual(apiListCalls, 1);
  assert.strictEqual(apiListArgs.calendarId, 'INFRA_CAL');
  assert.strictEqual(apiListArgs.args.iCalUID, 'INFRA_EVENT@google.com');
  assert.strictEqual(apiListArgs.args.showDeleted, false);
  assert.strictEqual(apiListArgs.args.maxResults, 50);
  assert.strictEqual(deleted, true);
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
