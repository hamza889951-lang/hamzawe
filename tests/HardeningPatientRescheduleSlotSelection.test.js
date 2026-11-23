'use strict';
/** Run: node tests/HardeningPatientRescheduleSlotSelection.test.js */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const ROOT = path.resolve(__dirname, '..');
const sandbox = vm.createContext({ console: console });
const now = new Date('2026-11-23T06:00:00.000Z');
sandbox.Result = {
  ok: data => ({ ok: true, data: data, error: null }),
  fail: (code, message, details) => ({ ok: false, data: null, error: { code, message, details: details || null } })
};
sandbox.Config = { VOCABULARY: { STATUS: { FREE: 'FREE' } }, SYSTEM_POLICY: { MIN_BOOKING_LEAD_MINUTES: 60 } };
sandbox.Clock = { now: () => new Date(now.getTime()) };
sandbox.DateUtils = {
  normalizeDate: value => typeof value === 'string' && /^\d{4}[-/]\d{2}[-/]\d{2}$/.test(value) ? value.replace(/\//g, '-') : null,
  addMinutes: (date, minutes) => new Date(date.getTime() + minutes * 60000),
  fromTimestamp: ms => new Date(ms),
  formatClinicDate: date => {
    const d = new Date(date.getTime() + 180 * 60000);
    return d.getUTCFullYear() + '-' + String(d.getUTCMonth() + 1).padStart(2, '0') + '-' + String(d.getUTCDate()).padStart(2, '0');
  }
};
sandbox.LegacySlotTimeParser = {
  toComparableTime: value => {
    if (typeof value !== 'string' || !/^\d{12}$/.test(value)) return null;
    return Date.UTC(Number(value.slice(0, 4)), Number(value.slice(4, 6)) - 1, Number(value.slice(6, 8)), Number(value.slice(8, 10)) - 3, Number(value.slice(10, 12)));
  }
};
let rows = [], readFailure = false;
sandbox.SlotRepository = {
  queryResult: predicate => readFailure
    ? sandbox.Result.fail('UNEXPECTED_ERROR', 'injected read failure')
    : sandbox.Result.ok(rows.filter(predicate).map(row => Object.assign({}, row)))
};
vm.runInContext(fs.readFileSync(path.join(ROOT, 'Slotselection.js'), 'utf8') + '\nthis.SlotSelection = SlotSelection;', sandbox);
function slot(id, key, extra) {
  return Object.assign({ slot_id: id, sort_key: key, status: 'FREE', is_available: true }, extra || {});
}
let failures = 0;
function test(name, fn) {
  try { fn(); console.log('PASS:', name); }
  catch (error) { failures++; console.error('FAIL:', name); console.error(error.stack || error.message); }
}

test('multiple candidates are chronologically and deterministically ordered', function() {
  rows = [slot('B', '202611241100'), slot('C', '202611241000'), slot('A', '202611241000')];
  const r = sandbox.SlotSelection.findBookableCandidates({});
  assert.deepStrictEqual(r.data.items.map(x => x.slot_id), ['A', 'C', 'B']);
  assert.strictEqual(r.data.total, 3);
});
test('exact clinic date filter', function() {
  rows = [slot('A', '202611241000'), slot('B', '202611251000')];
  assert.deepStrictEqual(sandbox.SlotSelection.findBookableCandidates({ date: '2026-11-24' }).data.items.map(x => x.slot_id), ['A']);
});
test('inclusive/exclusive date range filter', function() {
  rows = [slot('A', '202611241000'), slot('B', '202611251000'), slot('C', '202611261000')];
  const r = sandbox.SlotSelection.findBookableCandidates({ startDate: '2026-11-24', endDateExclusive: '2026-11-26' });
  assert.deepStrictEqual(r.data.items.map(x => x.slot_id), ['A', 'B']);
});
test('existing status, availability, lead-time and exclusion rules are retained', function() {
  rows = [slot('OK', '202611241000'), slot('RES', '202611241100', { status: 'RESERVED' }),
    slot('OFF', '202611241200', { is_available: false }), slot('SOON', '202611230930'), slot('EX', '202611241300')];
  assert.deepStrictEqual(sandbox.SlotSelection.findBookableCandidates({ excludedSlotIds: ['EX'] }).data.items.map(x => x.slot_id), ['OK']);
});
test('empty candidate set is a successful empty page', function() {
  rows = [];
  const r = sandbox.SlotSelection.findBookableCandidates({});
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.data.items.length, 0);
});
test('pagination respects ten-row cap and hasMore', function() {
  rows = [];
  for (let i = 0; i < 12; i++) rows.push(slot('S' + i, '20261124' + String(1000 + i * 10)));
  const a = sandbox.SlotSelection.findBookableCandidates({ limit: 10, offset: 0 });
  const b = sandbox.SlotSelection.findBookableCandidates({ limit: 10, offset: 10 });
  assert.strictEqual(a.data.items.length, 10);
  assert.strictEqual(a.data.hasMore, true);
  assert.strictEqual(b.data.items.length, 2);
  assert.strictEqual(b.data.hasMore, false);
});
test('invalid dates, ranges and page sizes fail closed', function() {
  assert.strictEqual(sandbox.SlotSelection.findBookableCandidates({ date: 'not-a-date' }).error.code, 'INVALID_CANDIDATE_DATE');
  assert.strictEqual(sandbox.SlotSelection.findBookableCandidates({ startDate: '2026-11-25', endDateExclusive: '2026-11-24' }).error.code, 'INVALID_CANDIDATE_DATE_RANGE');
  assert.strictEqual(sandbox.SlotSelection.findBookableCandidates({ limit: 11 }).error.code, 'INVALID_CANDIDATE_PAGE');
});
test('storage failure is not collapsed into an empty candidate list', function() {
  rows = [];
  readFailure = true;
  const r = sandbox.SlotSelection.findBookableCandidates({});
  assert.strictEqual(r.ok, false);
  assert.strictEqual(r.error.code, 'UNEXPECTED_ERROR');
  readFailure = false;
});
if (failures) process.exit(1);
console.log('Patient rescheduling SlotSelection tests: 8/8 PASS');
