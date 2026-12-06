'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.resolve(__dirname, '..');
const SOURCE = fs.readFileSync(path.join(ROOT, 'ConversationRepository.js'), 'utf8');

function createRepository(options) {
  const state = {
    headers: ['phone', 'state', 'updated_at', 'temp_name', 'slot_id'],
    updateCalls: [],
    updateResult: true,
    updateError: null,
    now: new Date('2026-12-05T12:00:00Z')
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
          WAITING_NAME: 'WAITING_NAME',
          WAITING_CONFIRMATION: 'WAITING_CONFIRMATION',
          BOOKED: 'BOOKED',
          MENU_MAIN: 'MENU_MAIN'
        }
      }
    },
    Clock: { now: function() { return state.now; } },
    GoogleSheets: {
      getHeaders: function(sheet) {
        assert.strictEqual(sheet, 'Conversations');
        return state.headers.slice();
      },
      updateRowByColumn: function(sheet, column, phone, fields) {
        state.updateCalls.push({ sheet: sheet, column: column, phone: phone, fields: fields });
        if (state.updateError) throw state.updateError;
        return state.updateResult;
      }
    }
  };

  vm.runInNewContext(SOURCE + '\nthis.repository = ConversationRepository;', sandbox, {
    filename: 'ConversationRepository.js'
  });
  return { repository: sandbox.repository, state: state };
}

const tests = [];
function test(name, fn) { tests.push({ name: name, fn: fn }); }

test('CSP-01 — successful named transition returns Result.ok with persisted state', function() {
  const env = createRepository();
  const result = env.repository.moveToWaitingName('9647000000001');
  assert.strictEqual(result.ok, true);
  assert.deepStrictEqual(JSON.parse(JSON.stringify(result.data)), {
    phone: '9647000000001',
    state: 'WAITING_NAME'
  });
  assert.strictEqual(env.state.updateCalls.length, 1);
  assert.strictEqual(env.state.updateCalls[0].fields.state, 'WAITING_NAME');
  assert.ok(env.state.updateCalls[0].fields.updated_at instanceof Date);
});

test('CSP-02 — missing target row is a failed Result, never silent success', function() {
  const env = createRepository({ updateResult: false });
  const result = env.repository.moveToBooked('9647000000001');
  assert.strictEqual(result.ok, false);
  assert.strictEqual(result.error.code, 'CONVERSATION_NOT_FOUND');
});

test('CSP-03 — thrown Sheets write becomes a sanitized failed Result', function() {
  const env = createRepository({ updateError: new Error('SHEETS_DOWN') });
  const result = env.repository.resetToMenuMain('9647000000001');
  assert.strictEqual(result.ok, false);
  assert.strictEqual(result.error.code, 'CONVERSATION_STATE_WRITE_FAILED');
  assert.strictEqual(result.error.details.message, 'SHEETS_DOWN');
});

test('CSP-04 — missing explicit transition column fails closed before writing', function() {
  const env = createRepository({ headers: ['phone', 'state', 'updated_at'] });
  const result = env.repository.moveToWaitingConfirmation(
    '9647000000001', 'Patient Name', 'slot-1'
  );
  assert.strictEqual(result.ok, false);
  assert.strictEqual(result.error.code, 'CONVERSATION_SCHEMA_MISSING');
  assert.deepStrictEqual(Array.from(result.error.details.missing), ['temp_name', 'slot_id']);
  assert.strictEqual(env.state.updateCalls.length, 0);
});

test('CSP-05 — invalid identity is rejected before Sheets access', function() {
  const env = createRepository();
  const result = env.repository.moveToWaitingName('');
  assert.strictEqual(result.ok, false);
  assert.strictEqual(result.error.code, 'INVALID_CONVERSATION_PHONE');
  assert.strictEqual(env.state.updateCalls.length, 0);
});

test('CSP-06 — all named transition methods propagate the internal Result', function() {
  const env = createRepository({ updateResult: false });
  [
    env.repository.moveToWaitingName('9647000000001'),
    env.repository.moveToWaitingConfirmation('9647000000001', 'Patient', 'slot-1'),
    env.repository.moveToBooked('9647000000001'),
    env.repository.resetToMenuMain('9647000000001')
  ].forEach(function(result) {
    assert.strictEqual(result.ok, false);
    assert.strictEqual(result.error.code, 'CONVERSATION_NOT_FOUND');
  });
  assert.strictEqual(env.state.updateCalls.length, 4);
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
process.stdout.write('\n' + (tests.length - failures) + '/' + tests.length + ' conversation persistence tests passed\n');
if (failures) process.exitCode = 1;
