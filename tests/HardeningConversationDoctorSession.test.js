'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const SOURCE = fs.readFileSync(path.resolve(__dirname, '../ConversationRepository.js'), 'utf8');
const PHONE = '9647001111111';
const BASE_FIELDS = [
  'doctor_draft_kind', 'doctor_draft_days', 'doctor_draft_window',
  'doctor_draft_effective_from', 'doctor_draft_effective_to',
  'doctor_draft_target_change_id', 'doctor_draft_command_id'
];
const UX_FIELDS = [
  'doctor_ux_step', 'doctor_ux_close_mode', 'doctor_ux_start_date',
  'doctor_ux_start_time', 'doctor_ux_end_date', 'doctor_ux_end_time'
];
const HEADERS = ['phone', 'conversation_id', 'state', 'temp_name', 'slot_id', 'updated_at']
  .concat(BASE_FIELDS, UX_FIELDS);

function createEnv(options) {
  const state = {
    headers: HEADERS.slice(),
    row: Object.assign({
      phone: PHONE,
      conversation_id: 'CONV-1',
      state: 'DOCTOR_AWAITING_INPUT',
      temp_name: '',
      slot_id: '',
      updated_at: new Date('2026-12-05T10:00:00Z')
    }, Object.fromEntries(BASE_FIELDS.concat(UX_FIELDS).map(function(key) { return [key, '']; }))),
    headerReads: 0,
    pointReads: 0,
    writes: 0,
    lockKeys: [],
    locked: false,
    failWrite: false,
    failReadBack: false,
    onFind: null,
    interleaveResult: null
  };
  Object.assign(state, options || {});

  const sandbox = {
    Result: {
      ok: function(data) { return { ok: true, data: data === undefined ? null : data, error: null }; },
      fail: function(code, message, details) {
        return { ok: false, data: null, error: { code: code, message: message, details: details || null } };
      }
    },
    Config: {
      VOCABULARY: {
        SHEETS: { CONVERSATIONS: 'Conversations' },
        CONVERSATION_STATE: {
          MENU_MAIN: 'MENU_MAIN',
          WAITING_NAME: 'WAITING_NAME',
          WAITING_CONFIRMATION: 'WAITING_CONFIRMATION',
          BOOKED: 'BOOKED',
          DOCTOR_MENU: 'DOCTOR_MENU',
          DOCTOR_AWAITING_INPUT: 'DOCTOR_AWAITING_INPUT',
          DOCTOR_AWAITING_CONFIRMATION: 'DOCTOR_AWAITING_CONFIRMATION'
        }
      }
    },
    Clock: { now: function() { return new Date('2026-12-05T12:00:00Z'); } },
    IdGenerator: { generateConversationId: function() { return 'CONV-NEW'; } },
    Lock: {
      runExclusive: function(key, fn) {
        state.lockKeys.push(key);
        if (state.locked) return sandbox.Result.fail('LOCK_TIMEOUT', 'injected lock contention');
        state.locked = true;
        try { return fn(); }
        catch (e) { return sandbox.Result.fail('UNEXPECTED_ERROR', e.message, e.stack); }
        finally { state.locked = false; }
      }
    },
    GoogleSheets: {
      getHeaders: function(sheet) {
        assert.strictEqual(sheet, 'Conversations');
        state.headerReads++;
        return state.headers.slice();
      },
      findRowByColumn: function(sheet, column, value) {
        state.pointReads++;
        if (state.onFind) {
          const hook = state.onFind;
          state.onFind = null;
          hook();
        }
        if (state.failReadBack && state.pointReads > 1) return null;
        if (sheet !== 'Conversations' || column !== 'phone' || !state.row || state.row.phone !== value) return null;
        return Object.assign({}, state.row);
      },
      updateRowByColumn: function(sheet, column, value, fields) {
        state.writes++;
        if (state.failWrite) return false;
        if (!state.row || state.row.phone !== value) return false;
        Object.assign(state.row, fields);
        return true;
      },
      appendRow: function(sheet, record) {
        state.writes++;
        state.row = Object.assign({}, record);
      }
    }
  };

  vm.runInNewContext(SOURCE + '\nthis.repository = ConversationRepository;', sandbox, {
    filename: 'ConversationRepository.js'
  });
  return { repository: sandbox.repository, state: state, sandbox: sandbox };
}

const tests = [];
function test(name, fn) { tests.push({ name: name, fn: fn }); }

test('DCU-01 — UX session retrieval uses one schema read and one conversation point-read', function() {
  const env = createEnv();
  const result = env.repository.getDoctorControlUxSession(PHONE);
  assert.strictEqual(result.ok, true);
  assert.strictEqual(result.data.exists, true);
  assert.strictEqual(env.state.headerReads, 1);
  assert.strictEqual(env.state.pointReads, 1);
  assert.deepStrictEqual(env.state.lockKeys, ['doctor-session:' + PHONE]);
});

test('DCU-02 — missing union-schema field fails closed before the conversation point-read', function() {
  const env = createEnv({ headers: HEADERS.filter(function(h) { return h !== 'doctor_ux_end_time'; }) });
  const result = env.repository.getDoctorControlUxSession(PHONE);
  assert.strictEqual(result.ok, false);
  assert.strictEqual(result.error.code, 'DOCTOR_CONTROL_UX_SCHEMA_MISSING');
  assert.strictEqual(env.state.headerReads, 1);
  assert.strictEqual(env.state.pointReads, 0);
});

test('DCU-03 — UX patch merges against one fresh snapshot and verifies the persisted row', function() {
  const env = createEnv();
  env.state.row.doctor_draft_kind = 'RECURRING';
  env.state.row.doctor_ux_step = 'DAYS';

  const result = env.repository.updateDoctorControlUxSession(
    PHONE, 'DOCTOR_AWAITING_INPUT',
    { doctor_ux_step: 'START_TIME', doctor_ux_start_time: '09:00' }
  );

  assert.strictEqual(result.ok, true);
  assert.strictEqual(env.state.row.doctor_draft_kind, 'RECURRING');
  assert.strictEqual(env.state.row.doctor_ux_step, 'START_TIME');
  assert.strictEqual(env.state.row.doctor_ux_start_time, '09:00');
  assert.strictEqual(env.state.headerReads, 1);
  assert.strictEqual(env.state.pointReads, 2, 'one fresh snapshot plus one read-back verification');
  assert.strictEqual(env.state.writes, 1);
});

test('DCU-04 — deterministic interleaving cannot lose either independent patch', function() {
  const env = createEnv();
  let competingResult = null;
  env.state.onFind = function() {
    competingResult = env.repository.updateDoctorControlUxSession(
      PHONE, 'DOCTOR_AWAITING_INPUT',
      { doctor_ux_end_date: '2026-12-07' }
    );
  };

  const first = env.repository.updateDoctorControlUxSession(
    PHONE, 'DOCTOR_AWAITING_INPUT',
    { doctor_ux_start_date: '2026-12-06' }
  );
  assert.strictEqual(first.ok, true);
  assert.strictEqual(competingResult.ok, false);
  assert.strictEqual(competingResult.error.code, 'LOCK_TIMEOUT');

  // The contending operation retries after the first critical section ends;
  // its fresh merge must retain the first operation's committed field.
  const retry = env.repository.updateDoctorControlUxSession(
    PHONE, 'DOCTOR_AWAITING_INPUT',
    { doctor_ux_end_date: '2026-12-07' }
  );
  assert.strictEqual(retry.ok, true);
  assert.strictEqual(env.state.row.doctor_ux_start_date, '2026-12-06');
  assert.strictEqual(env.state.row.doctor_ux_end_date, '2026-12-07');
  assert.ok(env.state.lockKeys.every(function(key) { return key === 'doctor-session:' + PHONE; }));
});

test('DCU-05 — lock timeout prevents doctor session read-modify-write', function() {
  const env = createEnv({ locked: true });
  const result = env.repository.updateDoctorControlUxSession(
    PHONE, 'DOCTOR_AWAITING_INPUT', { doctor_ux_step: 'DATE' }
  );
  assert.strictEqual(result.ok, false);
  assert.strictEqual(result.error.code, 'LOCK_TIMEOUT');
  assert.strictEqual(env.state.headerReads, 0);
  assert.strictEqual(env.state.pointReads, 0);
  assert.strictEqual(env.state.writes, 0);
});

test('DCU-06 — failed write and failed read-back are not reported as successful UX updates', function() {
  const writeFailure = createEnv({ failWrite: true });
  const failedWrite = writeFailure.repository.updateDoctorControlUxSession(
    PHONE, 'DOCTOR_AWAITING_INPUT', { doctor_ux_step: 'DATE' }
  );
  assert.strictEqual(failedWrite.ok, false);
  assert.strictEqual(failedWrite.error.code, 'DOCTOR_SESSION_WRITE_FAILED');

  const readBackFailure = createEnv({ failReadBack: true });
  const failedVerification = readBackFailure.repository.updateDoctorControlUxSession(
    PHONE, 'DOCTOR_AWAITING_INPUT', { doctor_ux_step: 'DATE' }
  );
  assert.strictEqual(failedVerification.ok, false);
  assert.strictEqual(failedVerification.error.code, 'DOCTOR_SESSION_PERSISTENCE_FAILED');
});

test('DCU-07 — base and UX doctor session writers share the same serialization boundary', function() {
  const env = createEnv();
  const base = env.repository.setDoctorControlSession(
    PHONE, 'DOCTOR_MENU', { doctor_draft_kind: 'RECURRING' }
  );
  const ux = env.repository.setDoctorControlUxSession(
    PHONE, 'DOCTOR_AWAITING_INPUT', { doctor_draft_kind: 'RECURRING', doctor_ux_step: 'DAYS' }
  );
  assert.strictEqual(base.ok, true);
  assert.strictEqual(ux.ok, true);
  assert.deepStrictEqual(env.state.lockKeys, [
    'doctor-session:' + PHONE,
    'doctor-session:' + PHONE
  ]);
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
process.stdout.write('\n' + (tests.length - failures) + '/' + tests.length + ' doctor session tests passed\n');
if (failures) process.exitCode = 1;
