'use strict';
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const source = fs.readFileSync(path.resolve(__dirname, '../Application/PatientRescheduleService.js'), 'utf8');
let nowMs = Date.parse('2026-11-23T09:00:00.000Z');
const phone = '9647000000000';
let session = null;
let conversationStateOverride = null;
let sourceSlot = { slot_id: 'SOURCE', phone: phone, status: 'RESERVED', patient_name: 'Patient', date: '2026-11-23' };
let historicalSlots = [];
let targetSlot = {
  slot_id: 'TARGET_1', phone: '', status: 'FREE', is_available: true,
  date: '2026-11-25', sort_key: '20261125T120000'
};
let searched = 0;
let confirmed = 0;
let released = 0;
let failReleaseOnce = false;
let failReserveOnce = false;
let stealTargetOnReserve = false;
let cleared = 0;
let changed = 0;

const sandbox = vm.createContext({ console: console });
sandbox.Result = {
  ok: data => ({ ok: true, data: data, error: null }),
  fail: (code, message, details) => ({ ok: false, error: { code, message, details: details || null } })
};
sandbox.Config = {
  VOCABULARY: {
    STATUS: { FREE: 'FREE', RESERVED: 'RESERVED', CONFIRMED: 'CONFIRMED' },
    COMMANDS: { RESERVE_SLOT: 'ReserveSlot' },
    CONVERSATION_STATE: { WAITING_CONFIRMATION: 'WAITING_CONFIRMATION', BOOKED: 'BOOKED' }
  },
  SYSTEM_POLICY: { RESERVATION_TIMEOUT_MINUTES: 5, MIN_BOOKING_LEAD_MINUTES: 60 }
};
sandbox.Clock = { now: () => new Date(nowMs) };
sandbox.PhoneUtils = { normalize: v => String(v) };
sandbox.IdGenerator = { generatePatientRescheduleOperationId: () => 'RSC_TEST' };
sandbox.DateUtils = {
  normalizeDate: v => /^\d{4}-\d{2}-\d{2}$/.test(String(v)) ? String(v) : null,
  formatClinicDate: () => '2026-11-23',
  fromTimestamp: () => new Date(nowMs),
  addMinutes: (d, m) => new Date(d.getTime() + m * 60000),
  clinicWeekRange: () => sandbox.Result.ok({ startDate: '2026-11-30', endDateExclusive: '2026-12-07' }),
  clinicRollingDaysRange: () => sandbox.Result.ok({ startDate: '2026-11-23', endDateExclusive: '2026-11-30' }),
  formatClinicWeekdayDateDisplay: v => 'الأربعاء ' + String(v).split('-').reverse().join('-'),
  formatDateDisplay: v => String(v)
};
sandbox.ConversationRepository = {
  getPatientRescheduleSession: () => sandbox.Result.ok({
    exists: true,
    state: conversationStateOverride || (session ? session.reschedule_phase :
      (sourceSlot.status === 'RESERVED' ? 'WAITING_CONFIRMATION' : 'BOOKED')),
    session: session ? Object.assign({}, session, {
      reschedule_candidate_ids: Array.isArray(session.reschedule_candidate_ids)
        ? JSON.stringify(session.reschedule_candidate_ids) : session.reschedule_candidate_ids
    }) : null
  }),
  setPatientRescheduleSession: (p, phase, fields) => {
    session = Object.assign({}, fields, { reschedule_phase: phase });
    return sandbox.Result.ok({ phone: p, state: phase, session: session });
  },
  updatePatientRescheduleSession: (p, phase, patch) => {
    session = Object.assign({}, session, patch, { reschedule_phase: phase });
    return sandbox.Result.ok({ session: Object.assign({}, session) });
  },
  clearPatientRescheduleSession: (p, state) => {
    cleared += 1;
    session = null;
    return sandbox.Result.ok({ cleared: true, state: state });
  }
};
sandbox.SlotRepository = {
  queryResult: predicate => sandbox.Result.ok([sourceSlot].concat(historicalSlots).filter(predicate)),
  findByIdResult: id => sandbox.Result.ok((id === sourceSlot.slot_id) ? sourceSlot : (id === targetSlot.slot_id ? targetSlot : null)),
  isOperationallyAvailable: value => value === true,
  atomicUpdate: (id, fn) => {
    if (failReserveOnce) {
      failReserveOnce = false;
      return sandbox.Result.fail('INJECTED_RESERVE_FAILURE', 'reservation did not mutate the slot');
    }
    if (stealTargetOnReserve) {
      stealTargetOnReserve = false;
      targetSlot = Object.assign({}, targetSlot, {
        status: 'RESERVED', phone: '9647009999999'
      });
    }
    const fresh = Object.assign({}, targetSlot);
    const result = fn(fresh);
    if (result.ok) targetSlot = Object.assign({}, targetSlot, result.data);
    return result;
  }
};
sandbox.AppointmentRepository = {
  getActiveConfirmedAppointments: p => sandbox.Result.ok(
    [sourceSlot].concat(historicalSlots).filter(slot => {
      if (slot.phone !== p || slot.status !== 'CONFIRMED') return false;
      const date = sandbox.DateUtils.normalizeDate(slot.date);
      return !date || date >= sandbox.DateUtils.formatClinicDate(sandbox.Clock.now());
    })
  )
};
sandbox.LegacySlotTimeParser = { toComparableTime: () => null };
sandbox.SlotSelection = {
  findBookableCandidates: options => {
    searched += 1;
    return sandbox.Result.ok({
      items: [Object.assign({}, targetSlot)],
      offset: options.offset, limit: options.limit, total: 1, hasMore: false
    });
  }
};
sandbox.BusNumberCalculator = { fromSlot: () => sandbox.Result.ok({ busNumber: 7 }) };
sandbox.CommandExecutor = { execute: (command, args, fn) => fn() };
sandbox.Validators = { validateTransition: () => sandbox.Result.ok({}) };
sandbox.BookingService = {
  confirmReservedSlot: (p, id) => {
    confirmed += 1;
    targetSlot.status = 'CONFIRMED';
    targetSlot.phone = phone;
    targetSlot.calendar_event_id = 'EVENT_1';
    return sandbox.Result.ok({ slotId: id, calendarEventId: 'EVENT_1' });
  }
};
sandbox.PatientDisruptionService = {
  _releaseOriginalReservation: (p, id) => {
    released += 1;
    if (failReleaseOnce) {
      failReleaseOnce = false;
      return sandbox.Result.fail('INJECTED_RELEASE_FAILURE', 'retry release');
    }
    sourceSlot.status = 'FREE';
    sourceSlot.phone = '';
    return sandbox.Result.ok({ released: true });
  }
};
sandbox.ChangeService = {
  changeReservation: () => sandbox.Result.ok({ reply: 'NO_RESERVED_SOURCE' }),
  changeConfirmedAppointment: (p, options) => {
    changed += 1;
    assert.strictEqual(options.targetSlotId, targetSlot.slot_id);
    assert.strictEqual(targetSlot.status, 'RESERVED', 'B6 receives the selected target only after reservation');
    targetSlot.status = 'CONFIRMED';
    targetSlot.phone = phone;
    targetSlot.calendar_event_id = 'EVENT_B6';
    sourceSlot.status = 'FREE';
    sourceSlot.phone = '';
    return sandbox.Result.ok({ status: 'CHANGED', reply: 'B6_CHANGED' });
  }
};

const stateMachineSource = fs.readFileSync(path.resolve(__dirname, '../StateMachine.js'), 'utf8');
const validatorsSource = fs.readFileSync(path.resolve(__dirname, '../Domain/Validators.js'), 'utf8');
vm.runInContext(stateMachineSource + '\n' + validatorsSource, sandbox);

vm.runInContext(source + '\nthis.__service = PatientRescheduleService;', sandbox);
const service = sandbox.__service;

const telegramMenu = service._menuReply(session, 'TELEGRAM');
assert.strictEqual(telegramMenu.data.reply, 'اختر طريقة البحث عن موعد بديل:');
assert.strictEqual(telegramMenu.data.deliveryOptions.interactiveButtons.length, 5);
assert.deepStrictEqual(JSON.parse(JSON.stringify(telegramMenu.data.deliveryOptions.interactiveButtons.map(x => x.id))), [
  'RESCHEDULE_NEAREST', 'RESCHEDULE_THIS_WEEK', 'RESCHEDULE_NEXT_WEEK',
  'RESCHEDULE_CUSTOM_DATE', 'RESCHEDULE_CANCEL'
]);
const whatsappMenu = service._menuReply(session, 'WHATSAPP');
assert.deepStrictEqual(
  JSON.parse(JSON.stringify(whatsappMenu.data.deliveryOptions.interactiveList.sections[0].rows.map(x => x.id))),
  ['RESCHEDULE_NEAREST', 'RESCHEDULE_THIS_WEEK', 'RESCHEDULE_NEXT_WEEK', 'RESCHEDULE_CUSTOM_DATE', 'RESCHEDULE_CANCEL']
);

const telegramPage = service._candidateReply(session, {
  items: [targetSlot], offset: 0, hasMore: true
}, { channel: 'TELEGRAM' });
assert.strictEqual(telegramPage.data.deliveryOptions.interactiveButtons.length, 4);
assert.deepStrictEqual(
  JSON.parse(JSON.stringify(telegramPage.data.deliveryOptions.interactiveButtons.map(function(x) { return x.id; }))),
  ['RESCHEDULE_SELECT_SLOT:TARGET_1', 'RESCHEDULE_NEXT_PAGE', 'RESCHEDULE_BACK', 'RESCHEDULE_CANCEL']
);
assert.strictEqual(telegramPage.data.deliveryOptions.interactiveButtons[0].title, 'الأربعاء 25-11-2026');
assert.strictEqual(telegramPage.data.deliveryOptions.interactiveButtons[0].description, 'الباص رقم 7');
const whatsappPage = service._candidateReply(session, { items: [targetSlot], offset: 0, hasMore: false }, { channel: 'WHATSAPP' });
const whatsappRow = whatsappPage.data.deliveryOptions.interactiveList.sections[0].rows[0];
assert.strictEqual(whatsappRow.title, 'الأربعاء 25-11-2026');
assert.ok(whatsappRow.title.length <= 24, 'WhatsApp list title stays within Meta\'s 24-character limit');
assert.strictEqual(whatsappRow.description, 'الباص رقم 7');
assert.strictEqual(service._parseIntent('تاريخ مخصص').intent, 'RESCHEDULE_CUSTOM_DATE');
assert.strictEqual(service._parseIntent('إلغاء').intent, 'RESCHEDULE_CANCEL');
assert.strictEqual(service._parseIntent('رجوع').intent, 'RESCHEDULE_BACK');

conversationStateOverride = 'BOOKED';
const staleBegin = service.begin(phone, 'RESERVED', 'WHATSAPP');
assert.strictEqual(staleBegin.ok, false);
assert.strictEqual(staleBegin.error.code, 'RESCHEDULE_SOURCE_STATE_STALE');
conversationStateOverride = null;

const started = service.begin(phone, 'RESERVED', 'WHATSAPP');
assert.strictEqual(started.ok, true);
assert.strictEqual(session.reschedule_phase, 'RESCHEDULE_MENU');
assert.strictEqual(session.reschedule_source_slot_id, 'SOURCE');

const searchedReply = service.handleIncomingMessage(phone, 'RESCHEDULE_THIS_WEEK', { channel: 'WHATSAPP' });
assert.strictEqual(searchedReply.ok, true);
assert.strictEqual(session.reschedule_phase, 'RESCHEDULE_DATE_SELECTION');
assert.strictEqual(JSON.stringify(session.reschedule_candidate_ids), '["2026-11-25"]');

const chosenDate = service.handleIncomingMessage(phone, 'RESCHEDULE_SELECT_DATE:2026-11-25', { channel: 'WHATSAPP' });
assert.strictEqual(chosenDate.ok, true);
assert.strictEqual(session.reschedule_phase, 'RESCHEDULE_BUS_SELECTION');
assert.strictEqual(JSON.stringify(session.reschedule_candidate_ids), '["TARGET_1"]');

const stale = service.handleIncomingMessage(phone, 'RESCHEDULE_SELECT_SLOT:STALE', { channel: 'WHATSAPP' });
assert.strictEqual(stale.ok, false);
assert.strictEqual(stale.error.code, 'RESCHEDULE_STALE_SELECTION');

const selected = service.handleIncomingMessage(phone, 'RESCHEDULE_SELECT_SLOT:TARGET_1', { channel: 'WHATSAPP' });
assert.strictEqual(selected.ok, true);
assert.strictEqual(session.reschedule_phase, 'RESCHEDULE_CONFIRMATION');

const done = service.handleIncomingMessage(phone, 'RESCHEDULE_CONFIRM', { channel: 'WHATSAPP' });
assert.strictEqual(done.ok, true);
assert.strictEqual(confirmed, 1);
assert.strictEqual(released, 1);
assert.strictEqual(cleared, 1);
assert.strictEqual(session, null);
assert.strictEqual(targetSlot.status, 'CONFIRMED');
assert.strictEqual(sourceSlot.status, 'FREE');

// Reservation failure leaves the source untouched. PROCESSING retry must
// re-read the same FREE candidate, reserve it, and continue without choosing
// or creating a different replacement.
sourceSlot = { slot_id: 'SOURCE_RESERVE_RETRY', phone: phone, status: 'RESERVED', patient_name: 'Patient' };
targetSlot = { slot_id: 'TARGET_RESERVE_RETRY', phone: '', status: 'FREE', is_available: true, date: '2026-11-26', sort_key: '20261126T120000' };
const reserveRetryStart = service.begin(phone, 'RESERVED', 'WHATSAPP');
assert.strictEqual(reserveRetryStart.ok, true);
const reserveRetrySearch = service.handleIncomingMessage(phone, 'RESCHEDULE_NEAREST', { channel: 'WHATSAPP' });
assert.strictEqual(reserveRetrySearch.ok, true);
const reserveRetrySelect = service.handleIncomingMessage(phone, 'RESCHEDULE_SELECT_SLOT:TARGET_RESERVE_RETRY', { channel: 'WHATSAPP' });
assert.strictEqual(reserveRetrySelect.ok, true);
failReserveOnce = true;
const reserveRetryFirst = service.handleIncomingMessage(phone, 'RESCHEDULE_CONFIRM', { channel: 'WHATSAPP' });
assert.strictEqual(reserveRetryFirst.ok, false);
assert.strictEqual(targetSlot.status, 'FREE');
assert.strictEqual(sourceSlot.status, 'RESERVED');
assert.strictEqual(session.reschedule_phase, 'RESCHEDULE_CONFIRMATION',
  'failed reservation must not strand the patient in PROCESSING');
const reserveRetryDone = service.handleIncomingMessage(phone, 'RESCHEDULE_CONFIRM', { channel: 'WHATSAPP' });
assert.strictEqual(reserveRetryDone.ok, true);
assert.strictEqual(targetSlot.status, 'CONFIRMED');
assert.strictEqual(sourceSlot.status, 'FREE');

// Atomic reservation race: another patient claims the candidate after the
// confirmation read but before the atomic state transition. The source stays
// RESERVED and the session remains cancellable in CONFIRMATION, not PROCESSING.
sourceSlot = { slot_id: 'SOURCE_RACE', phone: phone, status: 'RESERVED', patient_name: 'Patient' };
targetSlot = { slot_id: 'TARGET_RACE', phone: '', status: 'FREE', is_available: true, date: '2026-11-26', sort_key: '20261126T120000' };
const raceStart = service.begin(phone, 'RESERVED', 'WHATSAPP');
assert.strictEqual(raceStart.ok, true);
assert.strictEqual(service.handleIncomingMessage(phone, 'RESCHEDULE_NEAREST', { channel: 'WHATSAPP' }).ok, true);
assert.strictEqual(service.handleIncomingMessage(phone, 'RESCHEDULE_SELECT_SLOT:TARGET_RACE', { channel: 'WHATSAPP' }).ok, true);
stealTargetOnReserve = true;
const raceConfirm = service.handleIncomingMessage(phone, 'RESCHEDULE_CONFIRM', { channel: 'WHATSAPP' });
assert.strictEqual(raceConfirm.ok, false);
assert.strictEqual(targetSlot.status, 'RESERVED');
assert.strictEqual(targetSlot.phone, '9647009999999', 'concurrent owner must not be overwritten');
assert.strictEqual(sourceSlot.status, 'RESERVED', 'original appointment must remain intact');
assert.strictEqual(session.reschedule_phase, 'RESCHEDULE_CONFIRMATION',
  'failed atomic reservation must leave the session recoverable');
const raceCancel = service.handleIncomingMessage(phone, 'RESCHEDULE_CANCEL', { channel: 'WHATSAPP' });
assert.strictEqual(raceCancel.ok, true);
assert.strictEqual(session, null, 'patient must be able to cancel after the race');
assert.strictEqual(sourceSlot.status, 'RESERVED');
console.log('PASS: atomic replacement race preserves original and keeps session cancellable');

// A failed original-reservation release keeps PROCESSING durable. Even after
// the browse-session expiry, the same replacement is resumed; no new slot is
// selected and the original is released only after the replacement is proven.
sourceSlot = { slot_id: 'SOURCE_PENDING', phone: phone, status: 'RESERVED', patient_name: 'Patient' };
targetSlot = { slot_id: 'TARGET_PENDING', phone: '', status: 'FREE', is_available: true, date: '2026-11-26', sort_key: '20261126T120000' };
failReleaseOnce = true;
const pendingStart = service.begin(phone, 'RESERVED', 'WHATSAPP');
assert.strictEqual(pendingStart.ok, true);
const pendingSearch = service.handleIncomingMessage(phone, 'RESCHEDULE_NEAREST', { channel: 'WHATSAPP' });
assert.strictEqual(pendingSearch.ok, true);
const pendingSelect = service.handleIncomingMessage(phone, 'RESCHEDULE_SELECT_SLOT:TARGET_PENDING', { channel: 'WHATSAPP' });
assert.strictEqual(pendingSelect.ok, true);
const pendingConfirm = service.handleIncomingMessage(phone, 'RESCHEDULE_CONFIRM', { channel: 'WHATSAPP' });
assert.strictEqual(pendingConfirm.ok, true);
assert.strictEqual(pendingConfirm.data.cleanupPending, true);
assert.strictEqual(pendingConfirm.data.status, 'CLEANUP_PENDING');
assert.strictEqual(session.reschedule_phase, 'RESCHEDULE_PROCESSING');
assert.strictEqual(sourceSlot.status, 'RESERVED', 'original must remain until cleanup retry succeeds');
nowMs += 60 * 60 * 1000;
const resumed = service.handleIncomingMessage(phone, 'RESCHEDULE_CANCEL', { channel: 'WHATSAPP' });
assert.strictEqual(resumed.ok, true);
assert.strictEqual(session, null);
assert.strictEqual(targetSlot.status, 'CONFIRMED');
assert.strictEqual(sourceSlot.status, 'FREE');

// CONFIRMED source: reserve the selected candidate first, then delegate the
// confirmed-appointment transition to the existing ChangeService/B6 boundary.
sourceSlot = { slot_id: 'SOURCE_2', phone: phone, status: 'CONFIRMED', patient_name: 'Patient', calendar_event_id: 'OLD_EVENT', date: '2026-11-26' };
historicalSlots = [{ slot_id: 'SOURCE_PAST', phone: phone, status: 'CONFIRMED', patient_name: 'Patient', date: '2026-11-21' }];
targetSlot = { slot_id: 'TARGET_2', phone: '', status: 'FREE', is_available: true, date: '2026-11-28', sort_key: '20261128T120000' };
const confirmedStart = service.begin(phone, 'CONFIRMED', 'TELEGRAM');
assert.strictEqual(confirmedStart.ok, true);
assert.strictEqual(session.reschedule_source_slot_id, 'SOURCE_2',
  'historical CONFIRMED row must not make active source selection ambiguous');
assert.strictEqual(session.reschedule_source_status, 'CONFIRMED');
const confirmedSearch = service.handleIncomingMessage(phone, 'RESCHEDULE_NEAREST', { channel: 'TELEGRAM' });
assert.strictEqual(confirmedSearch.ok, true);
const confirmedSelect = service.handleIncomingMessage(phone, 'RESCHEDULE_SELECT_SLOT:TARGET_2', { channel: 'TELEGRAM' });
assert.strictEqual(confirmedSelect.ok, true);
const confirmedDone = service.handleIncomingMessage(phone, 'RESCHEDULE_CONFIRM', { channel: 'TELEGRAM' });
assert.strictEqual(confirmedDone.ok, true);
assert.strictEqual(changed, 1);
assert.strictEqual(targetSlot.status, 'CONFIRMED');
assert.strictEqual(sourceSlot.status, 'FREE');
assert.strictEqual(cleared, 5);

// An expired browse session must not guess WAITING_CONFIRMATION from the
// old source status. Keep the durable browse evidence until ADR-017 inspects
// the authoritative Availability state through the shared recovery command.
sourceSlot = { slot_id: 'SOURCE_EXPIRED', phone: phone, status: 'RESERVED', patient_name: 'Patient' };
targetSlot = { slot_id: 'TARGET_EXPIRED', phone: '', status: 'FREE', is_available: true, date: '2026-11-27', sort_key: '20261127T120000' };
const expiredStart = service.begin(phone, 'RESERVED', 'WHATSAPP');
assert.strictEqual(expiredStart.ok, true);
nowMs += 60 * 60 * 1000;
const expiredReply = service.handleIncomingMessage(phone, 'RESCHEDULE_NEAREST', { channel: 'WHATSAPP' });
assert.strictEqual(expiredReply.ok, true);
assert.strictEqual(expiredReply.data.deliveryOptions.interactiveButtons[0].id, 'HAMZAWE_RECOVER_BOOKING');
assert.ok(session, 'expired browse-session evidence remains until shared recovery verifies Availability');
assert.strictEqual(cleared, 5, 'expiry must not clear or rewrite Conversation before authoritative recovery');
assert.strictEqual(sourceSlot.status, 'RESERVED', 'expiry must not release the source appointment by assumption');

console.log('PASS: patient rescheduling menu, stale action rejection, RESERVED replacement, and CONFIRMED/B6 handoff');
console.log('PASS: patient rescheduling menu, stale action rejection, RESERVED replacement, and CONFIRMED/B6 handoff');


// UX parity contract: rolling seven-day dates are listed together, and
// invalid input exposes phase-appropriate navigation plus the shared recovery action.
const dateOptionsBefore = sandbox.SlotSelection.findBookableCandidates;
const sevenAvailableDates = [
  '2026-11-23', '2026-11-24', '2026-11-25', '2026-11-26',
  '2026-11-27', '2026-11-28', '2026-11-29'
];
sandbox.SlotSelection.findBookableCandidates = function(options) {
  return sandbox.Result.ok({
    items: sevenAvailableDates.map(function(date, index) {
      return { slot_id: 'DATE_' + index, date: date, sort_key: '' };
    }),
    offset: options.offset, limit: options.limit, total: 7, hasMore: false
  });
};
const rollingRange = service._dateRange('THIS_WEEK', '');
assert.deepStrictEqual(
  JSON.parse(JSON.stringify(rollingRange.data)),
  { startDate: '2026-11-23', endDateExclusive: '2026-11-30' }
);
const dateList = service._searchDates(phone, {
  reschedule_source_slot_id: 'SOURCE_EXPIRED',
  reschedule_source_status: 'RESERVED',
  reschedule_candidate_ids: '[]'
}, 'THIS_WEEK', { channel: 'TELEGRAM' }, 0);
assert.strictEqual(dateList.ok, true);
assert.strictEqual(dateList.data.deliveryOptions.interactiveButtons.length, 9);
assert.deepStrictEqual(
  JSON.parse(JSON.stringify(dateList.data.deliveryOptions.interactiveButtons.slice(0, 7).map(function(x) { return x.id; }))),
  sevenAvailableDates.map(function(date) { return 'RESCHEDULE_SELECT_DATE:' + date; })
);
assert.deepStrictEqual(
  JSON.parse(JSON.stringify(dateList.data.deliveryOptions.interactiveButtons.slice(7).map(function(x) { return x.id; }))),
  ['RESCHEDULE_BACK', 'RESCHEDULE_CANCEL']
);
const whatsappDateList = service._searchDates(phone, session, 'THIS_WEEK', { channel: 'WHATSAPP' }, 0);
assert.strictEqual(whatsappDateList.ok, true);
assert.deepStrictEqual(
  JSON.parse(JSON.stringify(whatsappDateList.data.deliveryOptions.interactiveList.sections[0].rows.map(function(x) { return x.id; }))),
  sevenAvailableDates.map(function(date) { return 'RESCHEDULE_SELECT_DATE:' + date; }).concat(['RESCHEDULE_BACK', 'RESCHEDULE_CANCEL'])
);
const invalidDateList = service._invalidReply(session, { channel: 'TELEGRAM' });
assert.strictEqual(invalidDateList.data.deliveryOptions.interactiveButtons.length, 10);
assert.strictEqual(invalidDateList.data.deliveryOptions.interactiveButtons[9].id, 'HAMZAWE_RECOVER_BOOKING');

const customDateStep = service._handleMenu(phone, { reschedule_phase: 'RESCHEDULE_MENU' },
  { intent: 'RESCHEDULE_CUSTOM_DATE' }, { channel: 'TELEGRAM' });
assert.strictEqual(customDateStep.ok, true);
assert.strictEqual(customDateStep.data.reply, 'أرسل التاريخ المطلوب بالصيغة YYYY-MM-DD.');
assert.deepStrictEqual(
  JSON.parse(JSON.stringify(customDateStep.data.deliveryOptions.interactiveButtons.map(function(x) { return x.id; }))),
  ['RESCHEDULE_BACK', 'RESCHEDULE_CANCEL', 'HAMZAWE_RECOVER_BOOKING']
);
assert.strictEqual(session.reschedule_search_mode, 'CUSTOM_DATE');
assert.strictEqual(session.reschedule_candidate_ids.length, 0);
const invalidCustomDate = service._invalidReply(session, { channel: 'TELEGRAM' });
assert.deepStrictEqual(
  JSON.parse(JSON.stringify(invalidCustomDate.data.deliveryOptions.interactiveButtons.map(function(x) { return x.id; }))),
  ['RESCHEDULE_BACK', 'RESCHEDULE_CANCEL', 'HAMZAWE_RECOVER_BOOKING']
);
const invalidConfirmation = service._invalidReply({
  reschedule_phase: 'RESCHEDULE_CONFIRMATION'
}, { channel: 'TELEGRAM' });
assert.deepStrictEqual(
  JSON.parse(JSON.stringify(invalidConfirmation.data.deliveryOptions.interactiveButtons.map(function(x) { return x.id; }))),
  ['RESCHEDULE_CONFIRM', 'RESCHEDULE_BACK', 'RESCHEDULE_CANCEL', 'HAMZAWE_RECOVER_BOOKING']
);
const processingInvalid = service._invalidReply({
  reschedule_phase: 'RESCHEDULE_PROCESSING'
}, { channel: 'TELEGRAM' });
assert.strictEqual(processingInvalid.data.deliveryOptions, null,
  'recovery is never offered while a reschedule operation is processing');
assert.ok(processingInvalid.data.reply.indexOf('انتظر') !== -1);
sandbox.SlotSelection.findBookableCandidates = dateOptionsBefore;
console.log('PASS: rolling seven-day reschedule list, custom-date navigation and phase-aware recovery options');
