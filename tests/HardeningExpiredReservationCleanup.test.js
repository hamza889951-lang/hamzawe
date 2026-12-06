'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

function harness(options) {
  options = options || {};
  const state = { rows: options.rows || [], reads: 0, locks: 0, writes: [], lockHeld: false, writeAttempt: 0, failWriteAt: options.failWriteAt };
  const sandbox = vm.createContext({});
  sandbox.Config = { VOCABULARY: { SHEETS: { AVAILABILITY: 'Availability' }, STATUS: { FREE: 'FREE', RESERVED: 'RESERVED', EXPIRED: 'EXPIRED' } } };
  sandbox.Result = {
    ok: function(data) { return { ok: true, data: data, error: null }; },
    fail: function(code, message, details) { return { ok: false, data: null, error: { code: code, message: message, details: details || null } }; }
  };
  sandbox.Lock = { runExclusive: function(key, fn) {
    state.locks++; state.lockKey = key;
    if (state.lockHeld) throw new Error('nested lock');
    state.lockHeld = true;
    try { return fn(); } finally { state.lockHeld = false; }
  } };
  sandbox.StateMachine = { resolve: function(from, command) {
    return from === 'RESERVED' && command === 'CleanupReservation' ? 'FREE' : null;
  } };
  sandbox.GoogleSheets = {
    getAllRows: function() { assert.strictEqual(state.lockHeld, true, 'fresh snapshot must be read under lock'); state.reads++; if (options.readError) throw new Error('read failed'); return state.rows; },
    updateRowsFieldsByRowNumbers: function(sheet, rowNumbers, fields) {
      assert.strictEqual(state.lockHeld, true, 'write must remain under lock');
      state.writeAttempt++;
      state.writes.push({ sheet: sheet, rows: rowNumbers.slice(), fields: Object.assign({}, fields) });
      if (state.failWriteAt === state.writeAttempt || options.writeError) throw new Error('write failed at stage ' + state.writeAttempt);
      rowNumbers.forEach(function(rowNumber) {
        var target = state.rows.find(function(item) { return item._rowNumber === rowNumber; });
        if (!target) throw new Error('missing row ' + rowNumber);
        Object.keys(fields).forEach(function(key) { target[key] = fields[key]; });
      });
      return { updated: rowNumbers.length, writes: 1 };
    }
  };
  const source = fs.readFileSync(path.join(__dirname, '..', 'Repositories/SlotRepository.js'), 'utf8');
  vm.runInContext(source + '\nthis.SlotRepository = SlotRepository;', sandbox, { filename: 'Repositories/SlotRepository.js' });
  return { api: sandbox.SlotRepository, state: state };
}
function row(id, rowNumber, status, expiry) {
  return { slot_id: id, _rowNumber: rowNumber, status: status, reserved_until_unix: expiry, patient_name: 'patient', phone: '9647', reserved_until: 'later' };
}

(function batchesExpiredRowsFromOneFreshSnapshot() {
  const h = harness({ rows: [
    row('A', 2, 'RESERVED', '10'), row('B', 3, 'RESERVED', '20'),
    row('C', 4, 'RESERVED', '200'), row('D', 5, 'CONFIRMED', '1'),
    row('E', 6, 'RESERVED', 'invalid')
  ] });
  const result = h.api.cleanupExpiredReservations(100);
  assert.strictEqual(result.ok, true);
  assert.deepStrictEqual(JSON.parse(JSON.stringify(result.data)), { cleaned: 2, skipped: 1, writes: 4, staleExpiryMarkersCleared: 0 });
  assert.strictEqual(h.state.reads, 1);
  assert.strictEqual(h.state.locks, 1);
  assert.strictEqual(h.state.writes.length, 4);
  assert.deepStrictEqual(Array.from(h.state.writes[0].rows), [2, 3]);
  assert.deepStrictEqual(JSON.parse(JSON.stringify(h.state.writes[0].fields)), {
    patient_name: '', reserved_until: ''
  });
  assert.deepStrictEqual(JSON.parse(JSON.stringify(h.state.writes[1].fields)), { phone: '' });
  assert.deepStrictEqual(JSON.parse(JSON.stringify(h.state.writes[2].fields)), { status: 'FREE' });
  assert.deepStrictEqual(JSON.parse(JSON.stringify(h.state.writes[3].fields)), { reserved_until_unix: '' });
})();

(function emptyAndMissingExpiryTimestampsAreNeverTreatedAsEpochZero() {
  const h = harness({ rows: [
    row('EMPTY', 2, 'RESERVED', ''),
    row('NULL', 3, 'RESERVED', null),
    row('INVALID', 4, 'RESERVED', 'not-a-timestamp')
  ] });
  const result = h.api.cleanupExpiredReservations(100);
  assert.strictEqual(result.ok, true);
  assert.strictEqual(result.data.cleaned, 0);
  assert.strictEqual(result.data.skipped, 3);
  assert.strictEqual(h.state.writes.length, 0);
})();

(function readFailureDoesNotWrite() {
  const h = harness({ rows: [row('A', 2, 'RESERVED', '10')], readError: true });
  const result = h.api.cleanupExpiredReservations(100);
  assert.strictEqual(result.ok, false);
  assert.strictEqual(result.error.code, 'RESERVATION_CLEANUP_READ_FAILED');
  assert.strictEqual(h.state.writes.length, 0);
})();

(function duplicateIdentityFailsClosedBeforeAnyWrite() {
  const h = harness({ rows: [row('A', 2, 'RESERVED', '10'), row('A', 3, 'RESERVED', '20')] });
  const result = h.api.cleanupExpiredReservations(100);
  assert.strictEqual(result.ok, false);
  assert.strictEqual(result.error.code, 'RESERVATION_CLEANUP_DUPLICATE_SLOT_ID');
  assert.strictEqual(h.state.writes.length, 0);
})();

(function malformedIdentityFailsClosed() {
  const h = harness({ rows: [{ _rowNumber: 2, status: 'RESERVED', reserved_until_unix: '10' }] });
  const result = h.api.cleanupExpiredReservations(100);
  assert.strictEqual(result.ok, false);
  assert.strictEqual(result.error.code, 'RESERVATION_CLEANUP_INVALID_ROW');
  assert.strictEqual(h.state.writes.length, 0);
})();

(function stateMachineRejectionFailsClosed() {
  const h = harness({ rows: [row('A', 2, 'RESERVED', '10')] });
  h.api.cleanupExpiredReservations = undefined;
  // The real implementation is exercised with a StateMachine that rejects the transition.
  const sandbox = vm.createContext({});
  sandbox.Config = { VOCABULARY: { SHEETS: { AVAILABILITY: 'Availability' }, STATUS: { FREE: 'FREE', RESERVED: 'RESERVED' } } };
  sandbox.Result = { ok: d => ({ ok: true, data: d }), fail: (c,m,d) => ({ ok: false, error: { code:c, message:m, details:d } }) };
  sandbox.Lock = { runExclusive: (k,fn) => fn() };
  sandbox.StateMachine = { resolve: () => null };
  sandbox.GoogleSheets = { getAllRows: () => [row('A',2,'RESERVED','10')], updateRowsFieldsByRowNumbers: () => { throw new Error('must not write'); } };
  const src = fs.readFileSync(path.join(__dirname, '..', 'Repositories/SlotRepository.js'), 'utf8');
  vm.runInContext(src + '\nthis.SlotRepository = SlotRepository;', sandbox);
  const result = sandbox.SlotRepository.cleanupExpiredReservations(100);
  assert.strictEqual(result.ok, false);
  assert.strictEqual(result.error.code, 'RESERVATION_CLEANUP_INVALID_TRANSITION');
})();

(function writeFailureIsVisible() {
  const h = harness({ rows: [row('A', 2, 'RESERVED', '10')], failWriteAt: 1 });
  const result = h.api.cleanupExpiredReservations(100);
  assert.strictEqual(result.ok, false);
  assert.strictEqual(result.error.code, 'RESERVATION_CLEANUP_PARTIAL_WRITE');
  assert.strictEqual(result.error.details.stage, 'CLEAR_NON_OWNER_FIELDS');
  assert.strictEqual(result.error.details.retryable, true);
})();


(function eachStageFailureCanBeRetriedAgainstPersistedRows() {
  for (var failedStage = 1; failedStage <= 4; failedStage++) {
    var patient = row('A', 2, 'RESERVED', '10');
    var h = harness({ rows: [patient], failWriteAt: failedStage });
    var failed = h.api.cleanupExpiredReservations(100);
    assert.strictEqual(failed.ok, false, 'stage ' + failedStage + ' must surface its failure');
    assert.strictEqual(failed.error.code, 'RESERVATION_CLEANUP_PARTIAL_WRITE');
    assert.strictEqual(failed.error.details.stage, [
      'CLEAR_NON_OWNER_FIELDS', 'CLEAR_OWNER_PHONE',
      'RELEASE_RESERVATION', 'CLEAR_EXPIRY_MARKER'
    ][failedStage - 1]);

    if (failedStage <= 2) {
      assert.strictEqual(patient.status, 'RESERVED', 'slot remains RESERVED before release');
      assert.strictEqual(patient.phone, '9647', 'owner key remains until its dedicated stage succeeds');
    } else if (failedStage === 3) {
      assert.strictEqual(patient.status, 'RESERVED', 'failed release must not publish FREE');
      assert.strictEqual(patient.phone, '', 'phone may be cleared only after non-owner fields');
    } else {
      assert.strictEqual(patient.status, 'FREE', 'release succeeded before marker failure');
      assert.strictEqual(patient.reserved_until_unix, '10', 'failed final stage leaves marker for reconciliation');
    }

    // A new invocation obtains a fresh snapshot from the mutated persisted
    // mock rows. No call-history-only assertion is used as retry evidence.
    h.api.cleanupExpiredReservations = h.api.cleanupExpiredReservations.bind(h.api);
    h.state.writeAttempt = 0;
    h.state.failWriteAt = null;
    // Disable the injected one-time failure and retry the exact same operation.
    var original = h.api.cleanupExpiredReservations;
    var retryHarness = h;
    retryHarness.state.rows = [patient];
    var retryResult = original(100);
    assert.strictEqual(retryResult.ok, true, 'retry must complete after stage ' + failedStage);
    assert.strictEqual(patient.status, 'FREE');
    assert.strictEqual(patient.patient_name, '');
    assert.strictEqual(patient.phone, '');
    assert.strictEqual(patient.reserved_until, '');
    assert.strictEqual(patient.reserved_until_unix, '');
    if (failedStage === 4) {
      assert.strictEqual(retryResult.data.cleaned, 0, 'already released slot is not cleaned twice');
      assert.strictEqual(retryResult.data.staleExpiryMarkersCleared, 1);
    } else {
      assert.strictEqual(retryResult.data.cleaned, 1);
    }
  }
})();

(function staleExpiryMarkerOnFreeSlotIsReconciledOnNextRun() {
  var freeSlot = row('FREE-STALE', 2, 'FREE', '10');
  var h = harness({ rows: [freeSlot] });
  var result = h.api.cleanupExpiredReservations(100);
  assert.strictEqual(result.ok, true);
  assert.strictEqual(result.data.cleaned, 0);
  assert.strictEqual(result.data.staleExpiryMarkersCleared, 1);
  assert.strictEqual(freeSlot.status, 'FREE');
  assert.strictEqual(freeSlot.reserved_until_unix, '');
  assert.strictEqual(freeSlot.phone, '9647', 'reconciliation must not alter unrelated ownership fields');
})();

(function legacySingleSlotAPIDelegatesToTheSameStagedCleanup() {
  var expired = row('LEGACY-A', 2, 'RESERVED', '10');
  var h = harness({ rows: [expired] });
  var result = h.api.cleanupExpiredReservation('LEGACY-A', 100);
  assert.strictEqual(result.ok, true);
  assert.strictEqual(result.data.status, 'CLEANED');
  assert.strictEqual(h.state.reads, 1);
  assert.strictEqual(h.state.locks, 1);
  assert.strictEqual(h.state.writes.length, 4);
  assert.strictEqual(expired.status, 'FREE');
  assert.strictEqual(expired.patient_name, '');
  assert.strictEqual(expired.phone, '');
  assert.strictEqual(expired.reserved_until, '');
  assert.strictEqual(expired.reserved_until_unix, '');
})();

(function legacySingleSlotAPIDoesNotMutateNonReservedRows() {
  var confirmed = row('LEGACY-CONFIRMED', 2, 'CONFIRMED', '10');
  var h = harness({ rows: [confirmed] });
  var result = h.api.cleanupExpiredReservation('LEGACY-CONFIRMED', 100);
  assert.strictEqual(result.ok, true);
  assert.strictEqual(result.data.status, 'SKIPPED_STATE');
  assert.strictEqual(confirmed.status, 'CONFIRMED');
  assert.strictEqual(h.state.writes.length, 0);
})();

console.log('Expired reservation cleanup repository tests passed.');
