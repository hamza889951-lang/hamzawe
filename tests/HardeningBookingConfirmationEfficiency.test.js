'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const source = fs.readFileSync(path.join(__dirname, '..', 'Application/BookingService.js'), 'utf8');
const sandbox = {
  Result: {
    ok: function(data) { return { ok: true, data: data }; },
    fail: function(code, message, details) { return { ok: false, error: { code: code, message: message, details: details } }; }
  },
  Config: {
    VOCABULARY: {
      COMMANDS: { CONFIRM_RESERVATION: 'ConfirmReservation' },
      STATUS: { CONFIRMED: 'CONFIRMED' }
    }
  },
  CommandExecutor: { execute: function(name, input, fn) { return fn(); } },
  SettingsRepository: {
    reads: 0,
    getSettingsResult: function() {
      this.reads++;
      assert.strictEqual(lockHeld, false, 'Settings Sheets read must occur outside ScriptLock');
      return { ok: true, data: { work_start: '08:30', 'Slot Duration (min)': '25' } };
    },
    getSlotDurationInfo: function(settings) {
      assert.strictEqual(this.reads, 1, 'duration must use the same operation snapshot');
      return { minutes: Number(settings['Slot Duration (min)']), source: 'CONFIGURED' };
    }
  },
  Clock: { now: function() { return new Date('2026-12-04T06:00:00Z'); } },
  Validators: {
    validateTransition: function(status, command) {
      assert.strictEqual(status, 'RESERVED');
      assert.strictEqual(command, 'ConfirmReservation');
      return { ok: true, data: true };
    }
  },
  BusNumberCalculator: { fromSlot: function() { return { ok: true, data: { busNumber: 4 } }; } },
  LegacySlotTimeParser: { toComparableTime: function() { return Date.parse('2026-12-05T13:00:00Z'); } },
  DateUtils: {
    fromTimestamp: function(ms) { return new Date(ms); },
    normalizeTime: function(value) { return value; },
    addMinutes: function(date, minutes) { durationUsed = minutes; return new Date(date.getTime() + minutes * 60000); },
    formatTimeDisplay: function(date) { return '15:00'; }
  },
  CalendarRepository: {
    createAppointmentEvent: function(event) {
      assert.strictEqual(event.endTime.getTime() - event.startTime.getTime(), 25 * 60000);
      return { ok: true, data: { eventId: 'EVT_1' } };
    }
  }
};
let lockHeld = false;
let durationUsed = null;
const slot = {
  slot_id: 'SLT_1', phone: '964700000001', status: 'RESERVED',
  sort_key: '202612051500', date: '2026/12/05', time: '15:00',
  patient_name: 'Test Patient', calendar_event_id: ''
};
let atomicCalls = 0;
sandbox.SlotRepository = {
  atomicUpdate: function(id, decision) {
    assert.strictEqual(id, 'SLT_1');
    lockHeld = true;
    try {
      const decisionResult = decision(Object.assign({}, slot));
      if (!decisionResult.ok) return decisionResult;
      Object.assign(slot, decisionResult.data);
      atomicCalls++;
      return { ok: true, data: Object.assign({ slotId: id }, decisionResult.data) };
    } finally {
      lockHeld = false;
    }
  },
  findById: function(id) { return Object.assign({}, slot); }
};
sandbox.DateUtils.formatDateDisplay = function(value) { return value; };
vm.createContext(sandbox);
vm.runInContext(source + '\nthis.BookingService = BookingService;', sandbox, { filename: 'Application/BookingService.js' });

const result = sandbox.BookingService.confirmReservedSlot('964700000001', 'SLT_1');
assert.strictEqual(result.ok, true);
assert.strictEqual(sandbox.SettingsRepository.reads, 1, 'confirmation must read Settings once');
assert.strictEqual(durationUsed, 25, 'configured duration must be reused');
assert.strictEqual(atomicCalls, 2, 'confirmation and calendar_event_id persistence remain separate checked mutations');
assert.strictEqual(slot.status, 'CONFIRMED');
assert.strictEqual(slot.calendar_event_id, 'EVT_1');
assert.strictEqual(result.data.calendarEventId, 'EVT_1');

console.log('PASS: booking confirmation uses one operation-scoped Settings read outside ScriptLock; confirmation and Calendar persistence semantics remain intact.');
