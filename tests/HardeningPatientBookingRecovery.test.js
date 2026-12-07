'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const env = {
  conversation: null, slots: [], ownership: null, legacyClaim: null, journal: [], logs: [],
  journalFailure: null, slotReadFailure: false, preflightFailure: false, conversationWriteFailure: false,
  mutateOwnerOnAtomic: false, lockAcquireFailure: false, slotWrites: 0, lockHeld: false
};
const sandbox = vm.createContext({});
const ok = data => ({ ok: true, data: data });
const fail = (code, message) => ({ ok: false, error: { code: code, message: message } });

sandbox.Result = { ok: ok, fail: fail };
sandbox.PhoneUtils = { normalize: value => String(value || '').replace(/\D/g, '') };
sandbox.Validators = {
  validatePhone: phone => /^964[0-9]{8,12}$/.test(phone) ? ok(phone) : fail('INVALID_PHONE', 'invalid'),
  validateTransition: (status, command) =>
    status === 'RESERVED' && command === 'CleanupReservation'
      ? ok(true) : fail('INVALID_TRANSITION', 'invalid transition')
};
sandbox.Config = {
  VOCABULARY: {
    CONVERSATION_STATE: {
      MENU_MAIN: 'MENU_MAIN', WAITING_NAME: 'WAITING_NAME',
      WAITING_CONFIRMATION: 'WAITING_CONFIRMATION', BOOKED: 'BOOKED',
      WAITING_DISRUPTION_CONFIRMATION: 'WAITING_DISRUPTION_CONFIRMATION'
    },
    STATUS: { RESERVED: 'RESERVED', CONFIRMED: 'CONFIRMED', FREE: 'FREE' },
    COMMANDS: { CLEANUP_RESERVATION: 'CleanupReservation' }
  }
};
sandbox.Clock = { now: () => new Date('2026-12-06T10:00:00.000Z') };
sandbox.SlotRepository = {
  runBookingRecoveryExclusive: function(fn) {
    if (env.lockAcquireFailure) return fail('LOCK_ACQUIRE_FAILED', 'lock timeout');
    if (env.lockHeld) return fail('LOCK_REENTRY', 'lock reentry');
    env.lockHeld = true;
    try { return fn(); } finally { env.lockHeld = false; }
  },
  queryResult: function(predicate) {
    if (env.slotReadFailure) return fail('SLOT_READ_FAILED', 'read failed');
    return ok(env.slots.filter(predicate).map(row => Object.assign({}, row)));
  },
  atomicUpdateWithinScriptLock: function(slotId, decisionFn) {
    assert.strictEqual(env.lockHeld, true, 'slot mutation must run inside the recovery lock');
    const row = env.slots.find(slot => slot.slot_id === slotId);
    if (!row) return fail('SLOT_NOT_FOUND', 'missing');
    if (env.mutateOwnerOnAtomic) row.phone = '9647000000002';
    const decision = decisionFn(Object.assign({}, row));
    if (!decision.ok) return decision;
    Object.assign(row, decision.data);
    env.slotWrites += 1;
    return ok({ slotId: slotId });
  },
  findByIdResult: function(slotId) {
    const row = env.slots.find(slot => slot.slot_id === slotId);
    return ok(row ? Object.assign({}, row) : null);
  }
};
sandbox.ConversationRepository = {
  RESCHEDULE_FIELDS: [
    'reschedule_phase', 'reschedule_source_slot_id', 'reschedule_source_status',
    'reschedule_search_mode', 'reschedule_selected_date', 'reschedule_selected_slot_id',
    'reschedule_candidate_ids', 'reschedule_page', 'reschedule_started_at',
    'reschedule_expires_at', 'reschedule_operation_id'
  ],
  RESCHEDULE_STATES: [
    'RESCHEDULE_MENU', 'RESCHEDULE_DATE_SELECTION', 'RESCHEDULE_BUS_SELECTION',
    'RESCHEDULE_CONFIRMATION', 'RESCHEDULE_PROCESSING'
  ],
  DISRUPTION_FIELDS: [
    'disruption_original_slot_id', 'disruption_proposal_slot_id', 'disruption_kind',
    'disruption_created_at_ms', 'disruption_expires_at_ms', 'disruption_proposal_id',
    'disruption_notification_status'
  ],
  findByPhone: function(phone) {
    return env.conversation && env.conversation.phone === phone
      ? Object.assign({}, env.conversation) : null;
  },
  validatePatientBookingRecoveryWithinScriptLock: function(phone) {
    assert.strictEqual(env.lockHeld, true, 'Conversation preflight must share the recovery lock');
    if (env.preflightFailure) return fail('BOOKING_RECOVERY_READ_FAILED', 'preflight failed');
    const row = env.conversation && env.conversation.phone === phone
      ? Object.assign({}, env.conversation) : null;
    return ok({ exists: !!row, conversation: row });
  },
  restoreBookedSessionWithinScriptLock: function(phone, slotId, patientName) {
    assert.strictEqual(env.lockHeld, true, 'Missing confirmed Conversation repair must share the recovery lock');
    if (env.conversationWriteFailure) return fail('BOOKED_SESSION_REPAIR_FAILED', 'write failed');
    if (env.conversation) return fail('CONVERSATION_ALREADY_EXISTS', 'unexpected existing row');
    env.conversation = {
      conversation_id: 'CONV_REPAIRED', phone: phone, state: 'BOOKED',
      temp_name: String(patientName || ''), slot_id: slotId,
      last_inbound_message_id: '', reschedule_phase: '', disruption_proposal_id: ''
    };
    return ok({ state: 'BOOKED', slotId: slotId, created: true });
  },
  recoverPatientBookingSessionWithinScriptLock: function(phone, nextState, slotId, patientName) {
    assert.strictEqual(env.lockHeld, true, 'Conversation write must share the recovery lock');
    if (env.conversationWriteFailure) return fail('BOOKING_RECOVERY_WRITE_FAILED', 'write failed');
    if (!env.conversation || env.conversation.phone !== phone) return fail('CONVERSATION_NOT_FOUND', 'missing');
    if (env.conversation.state === 'RESCHEDULE_PROCESSING' ||
        env.conversation.reschedule_phase === 'RESCHEDULE_PROCESSING') {
      return fail('BOOKING_RECOVERY_OPERATION_ACTIVE', 'processing');
    }
    env.conversation.state = nextState;
    env.conversation.temp_name = nextState === 'BOOKED' ? String(patientName || '') : '';
    env.conversation.slot_id = nextState === 'BOOKED' ? String(slotId || '') : '';
    this.RESCHEDULE_FIELDS.forEach(field => { env.conversation[field] = ''; });
    env.conversation.updated_at = sandbox.Clock.now();
    return ok({ state: nextState });
  }
};
sandbox.AppointmentRepository = {
  getB6LifecycleOwnershipWithinScriptLock: function() {
    assert.strictEqual(env.lockHeld, true, 'B6 fence read must share the recovery lock');
    return ok(env.ownership);
  },
  getChangeClaimWithinScriptLock: function() {
    assert.strictEqual(env.lockHeld, true, 'legacy B4 fence read must share the recovery lock');
    return ok(env.legacyClaim);
  }
};
sandbox.B6LifecycleRepository = {
  queryResult: function(predicate) {
    if (env.journalFailure) return env.journalFailure;
    return ok(env.journal.filter(predicate));
  }
};
sandbox.LogRepository = {
  write: function(entry) { env.logs.push(Object.assign({}, entry)); }
};

const source = fs.readFileSync(path.join(__dirname, '..', 'Application/PatientBookingRecoveryService.js'), 'utf8');
vm.runInContext(source + '\nthis.PatientBookingRecoveryService = PatientBookingRecoveryService;', sandbox);

function reset(state) {
  env.conversation = {
    conversation_id: 'CONV_1', phone: '9647000000001', state: state || 'WAITING_CONFIRMATION',
    temp_name: 'مريض', slot_id: 'S1', last_inbound_message_id: 'wamid.KEEP',
    reschedule_phase: '', disruption_proposal_id: ''
  };
  env.slots = [];
  env.ownership = null;
  env.legacyClaim = null;
  env.journal = [];
  env.logs = [];
  env.journalFailure = null;
  env.slotReadFailure = false;
  env.preflightFailure = false;
  env.conversationWriteFailure = false;
  env.mutateOwnerOnAtomic = false;
  env.lockAcquireFailure = false;
  env.slotWrites = 0;
}
function slot(status, phone, extra) {
  return Object.assign({
    slot_id: 'S1', status: status, phone: phone || '', patient_name: 'مريض',
    calendar_event_id: status === 'CONFIRMED' ? 'EVT_1' : '',
    reserved_until: '', reserved_until_unix: ''
  }, extra || {});
}
function recover() { return sandbox.PatientBookingRecoveryService.recover('9647000000001'); }
function assertBlocked(result) {
  assert.strictEqual(result.ok, true);
  assert.strictEqual(result.data.recoveryBlocked, true);
}

reset();
env.slots = [slot('FREE', '')];
let result = recover();
assert.strictEqual(env.conversation.state, 'MENU_MAIN');
assert.strictEqual(env.conversation.slot_id, '');
assert.strictEqual(env.conversation.last_inbound_message_id, 'wamid.KEEP');
assert.strictEqual(env.conversation.conversation_id, 'CONV_1');
assert.strictEqual(env.slotWrites, 0);

reset();
env.slots = []; // referenced slot no longer exists
result = recover();
assert.strictEqual(env.conversation.state, 'MENU_MAIN');

reset();
env.slots = [slot('EXPIRED', '9647000000001')];
result = recover();
assertBlocked(result);
assert.strictEqual(env.conversation.state, 'WAITING_CONFIRMATION',
  'an unexpected referenced slot state must not be silently treated as FREE');

reset();
env.slots = [slot('RESERVED', '9647000000001')];
result = recover();
assert.strictEqual(env.slots[0].status, 'FREE');
assert.strictEqual(env.slots[0].phone, '');
assert.strictEqual(env.conversation.state, 'MENU_MAIN');
assert.strictEqual(env.slotWrites, 1);

reset();
env.slots = [slot('RESERVED', '9647000000002')]; // another patient owns the slot
result = recover();
assert.strictEqual(env.slots[0].status, 'RESERVED');
assert.strictEqual(env.slots[0].phone, '9647000000002');
assert.strictEqual(env.slotWrites, 0);
assert.strictEqual(env.conversation.state, 'MENU_MAIN');

reset();
env.conversation.slot_id = 'OLD_SLOT';
env.slots = [slot('RESERVED', '9647000000001')];
result = recover();
assertBlocked(result);
assert.strictEqual(env.slots[0].status, 'RESERVED',
  'a different active reservation must not be released merely because it is the only one');

reset('MENU_MAIN');
env.conversation.slot_id = '';
env.slots = [slot('RESERVED', '9647000000001')];
result = recover();
assertBlocked(result);
assert.strictEqual(env.slots[0].status, 'RESERVED',
  'a MENU_MAIN conversation cannot authorize release of an unlinked active hold');

reset();
env.slots = [slot('RESERVED', '9647000000001')];
env.mutateOwnerOnAtomic = true;
result = recover();
assertBlocked(result);
assert.strictEqual(env.slots[0].status, 'RESERVED');
assert.strictEqual(env.slots[0].phone, '9647000000002');
assert.strictEqual(env.slotWrites, 0);

reset();
env.slots = [slot('RESERVED', '9647000000001', { calendar_event_id: 'UNEXPECTED_EVENT' })];
result = recover();
assertBlocked(result);
assert.strictEqual(env.slots[0].status, 'RESERVED');
assert.strictEqual(env.slots[0].calendar_event_id, 'UNEXPECTED_EVENT');
assert.strictEqual(env.slotWrites, 0);

reset();
env.slots = [slot('CONFIRMED', '9647000000001')];
result = recover();
assert.strictEqual(env.slots[0].status, 'CONFIRMED');
assert.strictEqual(env.conversation.state, 'BOOKED');
assert.strictEqual(env.conversation.slot_id, 'S1');
assert.strictEqual(env.slotWrites, 0);

reset();
env.slots = [slot('CONFIRMED', '9647000000001', { calendar_event_id: '' })];
result = recover();
assertBlocked(result);
assert.strictEqual(env.conversation.state, 'WAITING_CONFIRMATION');
assert.strictEqual(env.slots[0].status, 'CONFIRMED');

reset();
env.slots = [slot('RESERVED', '9647000000001'), slot('CONFIRMED', '9647000000001', { slot_id: 'S2' })];
result = recover();
assertBlocked(result);
assert.strictEqual(env.slotWrites, 0);

reset('RESCHEDULE_PROCESSING');
env.conversation.reschedule_phase = 'RESCHEDULE_PROCESSING';
env.slots = [slot('RESERVED', '9647000000001')];
result = recover();
assertBlocked(result);
assert.strictEqual(env.slots[0].status, 'RESERVED');

reset('RESCHEDULE_MENU');
env.conversation.reschedule_phase = 'RESCHEDULE_MENU';
env.conversation.reschedule_operation_id = 'RS_1';
env.slots = [slot('CONFIRMED', '9647000000001')];
result = recover();
assert.strictEqual(result.ok, true);
assert.strictEqual(env.conversation.state, 'BOOKED');
assert.strictEqual(env.conversation.reschedule_operation_id, '');

reset('WAITING_DISRUPTION_CONFIRMATION');
env.conversation.disruption_proposal_id = 'DISRUPTION_1';
env.slots = [slot('RESERVED', '9647000000001')];
result = recover();
assertBlocked(result);
assert.strictEqual(env.slots[0].status, 'RESERVED');

reset();
env.ownership = { ownershipState: 'HELD_UNRESOLVED' };
env.slots = [slot('RESERVED', '9647000000001')];
result = recover();
assertBlocked(result);

reset();
env.legacyClaim = { ownerToken: 'CHG_ACTIVE', oldSlotId: 'S1' };
env.slots = [slot('CONFIRMED', '9647000000001')];
result = recover();
assertBlocked(result);
assert.strictEqual(env.conversation.state, 'WAITING_CONFIRMATION');

reset();
env.journal = [{ _rowNumber: 2, phone: '9647000000001', lifecycle_state: 'RELEASE_PENDING', ownership_state: 'RELEASE_PENDING' }];
env.slots = [slot('RESERVED', '9647000000001')];
result = recover();
assertBlocked(result);

reset();
env.journalFailure = fail('B6_LIFECYCLE_READ_FAILED', 'schema/read unavailable');
env.slots = [slot('RESERVED', '9647000000001')];
result = recover();
assertBlocked(result);

reset();
env.preflightFailure = true;
env.slots = [slot('RESERVED', '9647000000001')];
result = recover();
assertBlocked(result);
assert.strictEqual(env.slots[0].status, 'RESERVED');
assert.strictEqual(env.slotWrites, 0, 'schema/read preflight must happen before any slot release');

reset();
env.conversation = null;
env.slots = [slot('RESERVED', '9647000000001')];
result = recover();
assertBlocked(result);
assert.strictEqual(env.slots[0].status, 'RESERVED',
  'a missing Conversation with an active reservation must not release or orphan it');

reset();
env.conversation = null;
env.slots = [slot('CONFIRMED', '9647000000001', { patient_name: 'مريض مؤكد' })];
result = recover();
assert.strictEqual(result.ok, true);
assert.strictEqual(env.conversation.state, 'BOOKED',
  'a missing Conversation may be reconstructed only from a proven confirmed appointment');
assert.strictEqual(env.conversation.slot_id, 'S1');
assert.strictEqual(env.slots[0].status, 'CONFIRMED',
  'repairing the Conversation must never mutate the confirmed Availability row');

reset();
env.slotReadFailure = true;
result = recover();
assertBlocked(result);
assert.strictEqual(env.conversation.state, 'WAITING_CONFIRMATION');

reset();
env.slots = [slot('RESERVED', '9647000000001')];
env.conversationWriteFailure = true;
result = recover();
assert.strictEqual(result.ok, true);
assert.strictEqual(result.data.deliveryOptions.interactiveButtons[0].id, 'HAMZAWE_RECOVER_BOOKING');
assert.strictEqual(env.logs.length, 1);
assert.strictEqual(env.logs[0].command, 'PATIENT_BOOKING_RECOVERY_PARTIAL');
assert.strictEqual(env.logs[0].phone, '');
assert.strictEqual(env.logs[0].slotId, '');
assert.strictEqual(env.slots[0].status, 'FREE');
assert.strictEqual(env.conversation.state, 'WAITING_CONFIRMATION');
env.conversationWriteFailure = false;
result = recover();
assert.strictEqual(env.conversation.state, 'MENU_MAIN');
assert.strictEqual(env.slotWrites, 1, 'retry must not release the same slot twice');

reset();
env.slots = [slot('RESERVED', '9647000000001')];
result = recover();
const writesAfterFirst = env.slotWrites;
result = recover();
assert.strictEqual(env.slotWrites, writesAfterFirst, 'duplicate recovery is idempotent');

reset();
env.conversation.reschedule_phase = 'UNRECOGNIZED_PHASE';
env.slots = [slot('RESERVED', '9647000000001')];
result = recover();
assertBlocked(result);
assert.strictEqual(env.slots[0].status, 'RESERVED');

reset('UNKNOWN_DURABLE_STATE');
env.slots = [slot('RESERVED', '9647000000001')];
result = recover();
assertBlocked(result);
assert.strictEqual(env.slots[0].status, 'RESERVED');

reset();
env.lockAcquireFailure = true;
env.slots = [slot('RESERVED', '9647000000001')];
result = recover();
assert.strictEqual(result.ok, true);
assert.strictEqual(result.data.recoveryBlocked, true);
assert.ok(result.data.reply.indexOf('لم يتم إجراء أي تغيير') !== -1);
assert.strictEqual(env.slots[0].status, 'RESERVED');

console.log('Patient booking recovery matrix: 27 safety, persistence, B6, M4-F, and idempotency checks PASS.');
