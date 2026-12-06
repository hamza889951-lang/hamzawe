'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

function harness(options) {
  options = options || {};
  const state = { locked: 0, reads: 0, writes: [], rows: options.rows || [] };
  const sandbox = vm.createContext({});
  sandbox.Config = { VOCABULARY: { SHEETS: { AVAILABILITY: 'Availability' }, STATUS: { FREE: 'FREE', RESERVED: 'RESERVED', BOOKED: 'BOOKED', EXPIRED: 'EXPIRED' } } };
  sandbox.Result = {
    ok: function(data) { return { ok: true, data: data, error: null }; },
    fail: function(code, message, details) { return { ok: false, data: null, error: { code: code, message: message, details: details || null } }; }
  };
  sandbox.Lock = { runExclusive: function(key, fn) { state.locked++; state.lockKey = key; return fn(); } };
  sandbox.LegacySlotTimeParser = { toComparableTime: function(value) {
    if (value === 'past') return 10;
    if (value === 'future') return 200;
    return null;
  } };
  sandbox.GoogleSheets = {
    getAllRows: function() {
      state.reads++;
      if (options.readError) throw new Error('read failed');
      return state.rows;
    },
    updateColumnValuesByRowNumbers: function(sheet, column, rows, value) {
      state.writes.push({ sheet: sheet, column: column, rows: rows.slice(), value: value });
      if (options.writeError) throw new Error('write failed');
      return { updated: rows.length, writes: 1 };
    }
  };
  const source = fs.readFileSync(path.join(__dirname, '..', 'Repositories/SlotRepository.js'), 'utf8');
  vm.runInContext(source + '\nthis.SlotRepository = SlotRepository;', sandbox, { filename: 'Repositories/SlotRepository.js' });
  return { api: sandbox.SlotRepository, state: state };
}

function row(id, rowNumber, status, sortKey) {
  return { slot_id: id, _rowNumber: rowNumber, status: status, sort_key: sortKey };
}

(function expiresOnlyFreshFreePassedRowsUnderLock() {
  const h = harness({ rows: [
    row('A', 2, 'FREE', 'past'),
    row('B', 3, 'RESERVED', 'past'),
    row('C', 4, 'BOOKED', 'past'),
    row('D', 5, 'FREE', 'future'),
    row('E', 6, 'FREE', 'malformed')
  ] });
  const result = h.api.expirePassedFreeSlots(100);
  assert.strictEqual(result.ok, true);
  assert.deepStrictEqual(JSON.parse(JSON.stringify(result.data)), { expired: 1, writes: 1 });
  assert.strictEqual(h.state.locked, 1, 'operation must own the repository script lock');
  assert.strictEqual(h.state.reads, 1, 'one fresh Availability snapshot is read inside the lock');
  assert.deepStrictEqual(Array.from(h.state.writes[0].rows), [2]);
  assert.strictEqual(h.state.writes[0].column, 'status');
  assert.strictEqual(h.state.writes[0].value, 'EXPIRED');
})();

(function readFailureFailsClosed() {
  const h = harness({ readError: true, rows: [row('A', 2, 'FREE', 'past')] });
  const result = h.api.expirePassedFreeSlots(100);
  assert.strictEqual(result.ok, false);
  assert.strictEqual(result.error.code, 'SLOT_EXPIRATION_READ_FAILED');
  assert.strictEqual(h.state.writes.length, 0);
})();

(function duplicateIdsFailClosed() {
  const h = harness({ rows: [row('A', 2, 'FREE', 'past'), row('A', 3, 'FREE', 'past')] });
  const result = h.api.expirePassedFreeSlots(100);
  assert.strictEqual(result.ok, false);
  assert.strictEqual(result.error.code, 'SLOT_EXPIRATION_DUPLICATE_SLOT_ID');
  assert.strictEqual(h.state.writes.length, 0);
})();

(function emptyCandidatesDoNotWrite() {
  const h = harness({ rows: [row('A', 2, 'RESERVED', 'past')] });
  const result = h.api.expirePassedFreeSlots(100);
  assert.strictEqual(result.ok, true);
  assert.strictEqual(result.data.expired, 0);
  assert.strictEqual(h.state.writes.length, 0);
})();

(function writeFailureIsReported() {
  const h = harness({ writeError: true, rows: [row('A', 2, 'FREE', 'past')] });
  const result = h.api.expirePassedFreeSlots(100);
  assert.strictEqual(result.ok, false);
  assert.strictEqual(result.error.code, 'SLOT_EXPIRATION_WRITE_FAILED');
})();

console.log('Slot expiration repository tests passed.');
