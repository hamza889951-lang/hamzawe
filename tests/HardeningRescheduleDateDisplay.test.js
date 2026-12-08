'use strict';
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const sandbox = vm.createContext({ console: console });
sandbox.Result = {
  ok: data => ({ ok: true, data: data, error: null }),
  fail: (code, message) => ({ ok: false, error: { code: code, message: message } })
};
sandbox.Clock = { now: () => new Date('2026-12-08T22:00:00.000Z') };
const source = fs.readFileSync(path.resolve(__dirname, '../Utils/DateUtils.js'), 'utf8');
vm.runInContext(source + '\nthis.__DateUtils = DateUtils;', sandbox);
const dates = sandbox.__DateUtils;

assert.strictEqual(dates.formatClinicWeekdayDateDisplay('2026-12-09'), 'الأربعاء 09-12-2026');
assert.strictEqual(
  dates.formatClinicWeekdayDateDisplay(new Date('2026-12-08T22:00:00.000Z')),
  'الأربعاء 09-12-2026',
  'Date objects are interpreted in Asia/Baghdad, not the host timezone'
);
assert.strictEqual(dates.formatClinicWeekdayDateDisplay('2026-02-30'), '');
assert.strictEqual(dates.formatDateDisplay('2026-12-09'), '2026-12-09',
  'the existing canonical date display contract remains unchanged');

const rolling = dates.clinicRollingDaysRange(new Date('2026-12-08T22:00:00.000Z'), 7);
assert.strictEqual(rolling.ok, true);
assert.deepStrictEqual(JSON.parse(JSON.stringify(rolling.data)), {
  startDate: '2026-12-09',
  endDateExclusive: '2026-12-16'
});
const yearBoundary = dates.clinicRollingDaysRange(new Date('2026-12-29T22:00:00.000Z'), 7);
assert.deepStrictEqual(JSON.parse(JSON.stringify(yearBoundary.data)), {
  startDate: '2026-12-30',
  endDateExclusive: '2027-01-06'
});
const leapBoundary = dates.clinicRollingDaysRange(new Date('2024-02-28T21:30:00.000Z'), 7);
assert.deepStrictEqual(JSON.parse(JSON.stringify(leapBoundary.data)), {
  startDate: '2024-02-29',
  endDateExclusive: '2024-03-07'
});
assert.strictEqual(dates.clinicRollingDaysRange(new Date('2026-12-09T00:00:00.000Z'), 0).ok, false);
console.log('PASS: clinic-local rolling seven-day range and Arabic weekday/date display');
