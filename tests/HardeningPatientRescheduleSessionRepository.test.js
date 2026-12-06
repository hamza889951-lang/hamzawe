'use strict';
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const source = fs.readFileSync(path.resolve(__dirname, '../ConversationRepository.js'), 'utf8');
const fields = [
  'reschedule_phase', 'reschedule_source_slot_id', 'reschedule_source_status',
  'reschedule_search_mode', 'reschedule_selected_date', 'reschedule_selected_slot_id',
  'reschedule_candidate_ids', 'reschedule_page', 'reschedule_started_at',
  'reschedule_expires_at', 'reschedule_operation_id'
];
let headers = ['phone', 'state', 'updated_at'].concat(fields);
let row = { phone: '9647000000000', state: 'BOOKED', temp_name: 'Patient', slot_id: 'SOURCE-1' };
let updateFails = false;
let readFails = false;
let corruptReadback = false;
let headerReads = 0;
let pointReads = 0;
let writes = 0;
const context = {
  Result: {
    ok: data => ({ ok: true, data: data }),
    fail: (code, message, details) => ({ ok: false, data: null, error: { code, message, details: details || null } })
  },
  Config: {
    VOCABULARY: {
      SHEETS: { CONVERSATIONS: 'Conversations' },
      CONVERSATION_STATE: {
        MENU_MAIN: 'MENU_MAIN', WAITING_NAME: 'WAITING_NAME',
        WAITING_CONFIRMATION: 'WAITING_CONFIRMATION', BOOKED: 'BOOKED',
        WAITING_DISRUPTION_CONFIRMATION: 'WAITING_DISRUPTION_CONFIRMATION'
      }
    }
  },
  GoogleSheets: {
    getHeaders: () => { headerReads++; return headers.slice(); },
    findRowByColumn: () => {
      pointReads++;
      if (readFails) throw new Error('read failure');
      return row ? Object.assign({}, row) : null;
    },
    updateRowByColumn: (sheet, column, value, patch) => {
      writes++;
      if (updateFails) return false;
      if (!row || row.phone !== value) return false;
      Object.assign(row, patch);
      if (corruptReadback) row.reschedule_operation_id = 'CORRUPTED';
      return true;
    },
    appendRow: () => { writes++; },
    queryRows: () => []
  },
  Lock: { runExclusive: (key, fn) => fn() },
  Clock: { now: () => new Date('2026-11-23T10:00:00Z') },
  IdGenerator: { generateConversationId: () => 'CONV-NEW' },
  console
};
vm.runInNewContext(source + '\nthis.__repo = ConversationRepository;', context);
const repo = context.__repo;

function validDraft() {
  return {
    reschedule_source_slot_id: 'SOURCE-1',
    reschedule_source_status: 'CONFIRMED',
    reschedule_search_mode: 'THIS_WEEK',
    reschedule_selected_date: '2026-11-24',
    reschedule_selected_slot_id: 'CAND-1',
    reschedule_candidate_ids: ['CAND-1', 'CAND-2'],
    reschedule_page: 0,
    reschedule_started_at: 1795430000000,
    reschedule_expires_at: 1795431800000,
    reschedule_operation_id: 'RS-OP-1'
  };
}
function reset() {
  headers = ['phone', 'state', 'updated_at'].concat(fields);
  row = { phone: '9647000000000', state: 'BOOKED', temp_name: 'Patient', slot_id: 'SOURCE-1' };
  updateFails = false; readFails = false; corruptReadback = false;
  headerReads = 0; pointReads = 0; writes = 0;
}

reset();
let saved = repo.setPatientRescheduleSession(row.phone, 'RESCHEDULE_BUS_SELECTION', validDraft());
assert.strictEqual(saved.ok, true);
assert.strictEqual(row.state, 'RESCHEDULE_BUS_SELECTION');
assert.strictEqual(row.slot_id, 'SOURCE-1', 'original appointment slot must remain untouched');
assert.deepStrictEqual(JSON.parse(row.reschedule_candidate_ids), ['CAND-1', 'CAND-2']);
let loaded = repo.getPatientRescheduleSession(row.phone);
assert.strictEqual(loaded.ok, true);
assert.strictEqual(loaded.data.session.reschedule_source_slot_id, 'SOURCE-1');
assert.strictEqual(loaded.data.session.reschedule_operation_id, 'RS-OP-1');
console.log('PASS: bounded session write/read and original appointment preservation');

reset();
assert.strictEqual(repo.setPatientRescheduleSession(row.phone, 'UNKNOWN', validDraft()).error.code, 'INVALID_RESCHEDULE_PHASE');
assert.strictEqual(repo.setPatientRescheduleSession(row.phone, 'RESCHEDULE_MENU', Object.assign(validDraft(), { unexpected: 'x' })).error.code, 'INVALID_RESCHEDULE_FIELD');
assert.strictEqual(repo.setPatientRescheduleSession(row.phone, 'RESCHEDULE_MENU', Object.assign(validDraft(), { reschedule_selected_slot_id: 'NOT-IN-CANDIDATES' })).error.code, 'INVALID_RESCHEDULE_SELECTION');
assert.strictEqual(repo.setPatientRescheduleSession(row.phone, 'RESCHEDULE_MENU', Object.assign(validDraft(), { reschedule_expires_at: 1 })).error.code, 'INVALID_RESCHEDULE_SESSION');
console.log('PASS: invalid phase, unknown field, stale candidate and invalid expiry rejected');

reset();
headers = headers.filter(h => h !== 'reschedule_operation_id');
assert.strictEqual(repo.getPatientRescheduleSession(row.phone).error.code, 'RESCHEDULE_SCHEMA_MISSING');
console.log('PASS: missing sheet schema fails closed');

reset();
updateFails = true;
assert.strictEqual(repo.setPatientRescheduleSession(row.phone, 'RESCHEDULE_MENU', validDraft()).error.code, 'RESCHEDULE_SESSION_WRITE_FAILED');
assert.strictEqual(row.state, 'BOOKED');
console.log('PASS: update failure leaves source appointment and state unchanged');

reset();
corruptReadback = true;
assert.strictEqual(repo.setPatientRescheduleSession(row.phone, 'RESCHEDULE_MENU', validDraft()).error.code, 'RESCHEDULE_SESSION_PERSISTENCE_FAILED');
console.log('PASS: persistence read-back mismatch is surfaced');

reset();
readFails = true;
assert.strictEqual(repo.getPatientRescheduleSession(row.phone).error.code, 'RESCHEDULE_SESSION_READ_FAILED');
readFails = false;
row = null;
assert.strictEqual(repo.getPatientRescheduleSession('missing').data.exists, false);
assert.strictEqual(repo.setPatientRescheduleSession('missing', 'RESCHEDULE_MENU', validDraft()).error.code, 'CONVERSATION_NOT_FOUND');
console.log('PASS: read failures and missing conversation are distinguished');

reset();
repo.setPatientRescheduleSession(row.phone, 'RESCHEDULE_CONFIRMATION', validDraft());
const cleared = repo.clearPatientRescheduleSession(row.phone, 'BOOKED');
assert.strictEqual(cleared.ok, true);
assert.strictEqual(row.state, 'BOOKED');
fields.forEach(field => assert.strictEqual(row[field], ''));
assert.strictEqual(repo.clearPatientRescheduleSession(row.phone, 'RESCHEDULE_MENU').error.code, 'INVALID_RESCHEDULE_CLEAR_STATE');
console.log('PASS: clear resets bounded session only and rejects non-patient destination');

reset();
repo.setPatientRescheduleSession(row.phone, 'RESCHEDULE_BUS_SELECTION', validDraft());
headerReads = 0; pointReads = 0; writes = 0;
const updated = repo.updatePatientRescheduleSession(row.phone, 'RESCHEDULE_CONFIRMATION', {
  reschedule_selected_slot_id: 'CAND-2',
  reschedule_candidate_ids: ['CAND-1', 'CAND-2']
});
assert.strictEqual(updated.ok, true);
assert.strictEqual(row.state, 'RESCHEDULE_CONFIRMATION');
assert.strictEqual(row.reschedule_selected_slot_id, 'CAND-2');
assert.strictEqual(row.reschedule_source_slot_id, 'SOURCE-1');
assert.strictEqual(headerReads, 1, 'update validates the schema once');
assert.strictEqual(pointReads, 2, 'one locked source snapshot plus one persistence read-back');
assert.strictEqual(writes, 1, 'one consolidated row update');
console.log('PASS: read-modify-write reuses one locked source snapshot and preserves source identity');

reset();
assert.strictEqual(repo.setPatientRescheduleSession(row.phone, 'RESCHEDULE_MENU',
  Object.assign(validDraft(), { reschedule_candidate_ids: Array(11).fill('C') })).error.code,
  'INVALID_RESCHEDULE_CANDIDATES');
console.log('PASS: candidate page persistence is capped at ten unique IDs');
console.log('Patient rescheduling ConversationRepository tests: 9/9 PASS');
