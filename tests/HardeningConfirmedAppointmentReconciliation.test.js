'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.resolve(__dirname, '..');
const TODAY = '2026-11-23';
const PHONE = '9647001111111';

function load(sandbox, relativePath, globalName) {
  const source = fs.readFileSync(path.join(ROOT, relativePath), 'utf8');
  vm.runInContext(source + '\nthis.' + globalName + ' = ' + globalName + ';', sandbox, { filename: relativePath });
}

function baseSandbox() {
  const sandbox = vm.createContext({ console });
  sandbox.Result = {
    ok: data => ({ ok: true, data: data === undefined ? null : data }),
    fail: (code, message, details) => ({ ok: false, error: { code, message, details: details || null } })
  };
  sandbox.Config = { VOCABULARY: {
    SHEETS: { AVAILABILITY: 'Availability', CONVERSATIONS: 'Conversations' },
    STATUS: { CONFIRMED: 'CONFIRMED', COMPLETED: 'COMPLETED' },
    CONVERSATION_STATE: { BOOKED: 'BOOKED', MENU_MAIN: 'MENU_MAIN' }
  } };
  sandbox.Clock = { now: () => new Date('2026-11-23T09:00:00.000Z') };
  sandbox.DateUtils = { formatClinicDate: () => TODAY, normalizeDate: value => {
    if (typeof value !== 'string') return null;
    const m = value.match(/^(\d{4})[-/](\d{2})[-/](\d{2})$/);
    return m ? m[1] + '-' + m[2] + '-' + m[3] : null;
  } };
  return sandbox;
}

function repositoryHarness(options = {}) {
  const sandbox = baseSandbox();
  const state = {
    appointments: options.appointments || [],
    conversation: options.conversation || { phone: PHONE, state: 'BOOKED' },
    writes: 0,
    lockCalls: 0,
    updateOk: options.updateOk !== false,
    verifyOk: options.verifyOk !== false
  };
  sandbox.Lock = { runExclusive: (key, fn, timeout) => {
    state.lockCalls++;
    assert.equal(timeout, 1000);
    return fn();
  } };
  sandbox.GoogleSheets = {
    findRowsByColumnValue: () => ({
      rows: state.appointments.map(row => ({ ...row })),
      truncated: !!options.truncated
    }),
    findRowByColumn: (sheet, column, value) => {
      if (sheet === 'Conversations') {
        if (state.verifyOk === false && state.writes > 0) return { ...state.conversation, state: 'BOOKED' };
        return { ...state.conversation };
      }
      return null;
    },
    updateRowByColumn: (sheet, column, value, fields) => {
      state.writes++;
      if (!state.updateOk) return false;
      Object.assign(state.conversation, fields);
      return true;
    }
  };
  load(sandbox, 'Repositories/ConfirmedAppointmentReconciliationRepository.js', 'ConfirmedAppointmentReconciliationRepository');
  return { sandbox, state };
}

function serviceHarness(rows, options = {}) {
  const sandbox = baseSandbox();
  const state = { cursor: options.cursor || '2', scanArgs: null, reconciled: [], nowCalls: 0 };
  sandbox.Clock = { now: () => { state.nowCalls++; return new Date('2026-11-23T09:00:00.000Z'); } };
  sandbox.PropertiesService = { getScriptProperties: () => ({
    getProperty: () => state.cursor,
    setProperty: (key, value) => { state.cursor = String(value); }
  }) };
  sandbox.GoogleSheets = { findRowsByColumnValueWindow: (sheet, column, value, start, window, limit) => {
    state.scanArgs = { sheet, column, value, start, window, limit };
    return {
      rows: rows,
      lastRow: options.lastRow || 2000,
      windowEndRow: options.windowEndRow || 501,
      truncated: !!options.truncated
    };
  } };
  sandbox.ConfirmedAppointmentReconciliationRepository = {
    reconcileBookedConversation: (phone, today) => {
      state.reconciled.push({ phone, today });
      return sandbox.Result.ok(options.repoReset === false
        ? { reset: false, reason: 'ACTIVE_CONFIRMED_APPOINTMENT' }
        : { reset: true, historicalConfirmedCount: 1, reason: 'ONLY_HISTORICAL_CONFIRMED' });
    }
  };
  load(sandbox, 'Application/ConfirmedAppointmentReconciliationService.js', 'ConfirmedAppointmentReconciliationService');
  return { sandbox, state };
}

const tests = [];
function testCase(name, fn) { tests.push({ name, fn }); }

testCase('repository resets BOOKED when all remaining CONFIRMED rows are historical', () => {
  const h = repositoryHarness({ appointments: [
    { status: 'CONFIRMED', date: '2026/11/22' },
    { status: 'COMPLETED', date: '2026/11/24' }
  ] });
  const result = h.sandbox.ConfirmedAppointmentReconciliationRepository.reconcileBookedConversation(PHONE, TODAY);
  assert.equal(result.ok, true);
  assert.equal(result.data.reset, true);
  assert.equal(result.data.historicalConfirmedCount, 1);
  assert.equal(h.state.conversation.state, 'MENU_MAIN');
  assert.equal(h.state.writes, 1);
  assert.equal(h.state.lockCalls, 1);
});

testCase('repository resets BOOKED when old appointment has already been archived from Availability', () => {
  const h = repositoryHarness({ appointments: [] });
  const result = h.sandbox.ConfirmedAppointmentReconciliationRepository.reconcileBookedConversation(PHONE, TODAY);
  assert.equal(result.ok, true);
  assert.equal(result.data.reset, true);
  assert.equal(result.data.reason, 'NO_ACTIVE_CONFIRMED_ROWS');
  assert.equal(result.data.historicalConfirmedCount, 0);
  assert.equal(h.state.conversation.state, 'MENU_MAIN');
  assert.equal(h.state.writes, 1);
});

testCase('repository preserves BOOKED when another same-day/future CONFIRMED appointment exists', () => {
  const h = repositoryHarness({ appointments: [
    { status: 'CONFIRMED', date: '2026/11/22' },
    { status: 'CONFIRMED', date: '2026/11/24' }
  ] });
  const result = h.sandbox.ConfirmedAppointmentReconciliationRepository.reconcileBookedConversation(PHONE, TODAY);
  assert.equal(result.ok, true);
  assert.equal(result.data.reason, 'ACTIVE_CONFIRMED_APPOINTMENT');
  assert.equal(h.state.writes, 0);
});

testCase('repository keeps a same-day CONFIRMED appointment active until clinic day ends', () => {
  const h = repositoryHarness({ appointments: [{ status: 'CONFIRMED', date: '2026/11/23' }] });
  const result = h.sandbox.ConfirmedAppointmentReconciliationRepository.reconcileBookedConversation(PHONE, TODAY);
  assert.equal(result.ok, true);
  assert.equal(result.data.reason, 'ACTIVE_CONFIRMED_APPOINTMENT');
  assert.equal(h.state.writes, 0);
});

testCase('repository preserves BOOKED for missing or invalid date evidence', () => {
  const h = repositoryHarness({ appointments: [{ status: 'CONFIRMED', date: 'bad-date' }] });
  const result = h.sandbox.ConfirmedAppointmentReconciliationRepository.reconcileBookedConversation(PHONE, TODAY);
  assert.equal(result.ok, true);
  assert.equal(result.data.reason, 'UNKNOWN_DATE_CONFIRMED_APPOINTMENT');
  assert.equal(h.state.writes, 0);
});

testCase('repository never resets a conversation that is no longer BOOKED', () => {
  const h = repositoryHarness({ appointments: [{ status: 'CONFIRMED', date: '2026/11/22' }], conversation: { phone: PHONE, state: 'WAITING_NAME' } });
  const result = h.sandbox.ConfirmedAppointmentReconciliationRepository.reconcileBookedConversation(PHONE, TODAY);
  assert.equal(result.ok, true);
  assert.equal(result.data.reason, 'CONVERSATION_NOT_BOOKED');
  assert.equal(h.state.writes, 0);
});

testCase('repository fails closed when matching Availability history exceeds its cap', () => {
  const h = repositoryHarness({ appointments: [], truncated: true });
  const result = h.sandbox.ConfirmedAppointmentReconciliationRepository.reconcileBookedConversation(PHONE, TODAY);
  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'CONFIRMED_RECONCILIATION_TOO_MANY_ROWS');
  assert.equal(h.state.writes, 0);
});

testCase('service scans a bounded BOOKED-conversation window, not all Availability rows', () => {
  const h = serviceHarness([{ _rowNumber: 2, phone: PHONE, state: 'BOOKED' }]);
  const result = h.sandbox.ConfirmedAppointmentReconciliationService.run();
  assert.equal(result.ok, true);
  assert.deepEqual(h.state.scanArgs, {
    sheet: 'Conversations', column: 'state', value: 'BOOKED',
    start: 2, window: 500, limit: 20
  });
  assert.equal(h.state.reconciled.length, 1);
  assert.equal(result.data.resetCount, 1);
  assert.equal(h.state.cursor, '502');
});

testCase('service revalidates each phone once and records active-booking skips', () => {
  const h = serviceHarness([
    { _rowNumber: 2, phone: PHONE, state: 'BOOKED' },
    { _rowNumber: 3, phone: PHONE, state: 'BOOKED' },
    { _rowNumber: 4, phone: '9647002222222', state: 'BOOKED' }
  ], { repoReset: false });
  const result = h.sandbox.ConfirmedAppointmentReconciliationService.run();
  assert.equal(result.ok, true);
  assert.equal(h.state.reconciled.length, 2);
  assert.equal(result.data.skippedActiveBooking, 2);
});

testCase('service resumes after the last matched row when the match cap truncates the window', () => {
  const h = serviceHarness([
    { _rowNumber: 2, phone: '9647001111111', state: 'BOOKED' },
    { _rowNumber: 7, phone: '9647002222222', state: 'BOOKED' }
  ], { truncated: true });
  const result = h.sandbox.ConfirmedAppointmentReconciliationService.run();
  assert.equal(result.ok, true);
  assert.equal(h.state.cursor, '8');
});

testCase('service wraps the persisted cursor only after the final sheet row', () => {
  const h = serviceHarness([], { cursor: '1500', lastRow: 1500, windowEndRow: 1500 });
  const result = h.sandbox.ConfirmedAppointmentReconciliationService.run();
  assert.equal(result.ok, true);
  assert.equal(h.state.cursor, '2');
});

testCase('service defers an oversized patient history and continues to later candidates', () => {
  const h = serviceHarness([
    { _rowNumber: 2, phone: '9647001111111', state: 'BOOKED' },
    { _rowNumber: 3, phone: '9647002222222', state: 'BOOKED' }
  ], { truncated: true });
  h.sandbox.ConfirmedAppointmentReconciliationRepository.reconcileBookedConversation = (phone, today) => {
    h.state.reconciled.push({ phone, today });
    return phone === '9647001111111'
      ? h.sandbox.Result.fail('CONFIRMED_RECONCILIATION_TOO_MANY_ROWS', 'capped')
      : h.sandbox.Result.ok({ reset: true, historicalConfirmedCount: 0, reason: 'NO_ACTIVE_CONFIRMED_ROWS' });
  };
  const result = h.sandbox.ConfirmedAppointmentReconciliationService.run();
  assert.equal(result.ok, true);
  assert.equal(result.data.deferred, 1);
  assert.equal(result.data.resetCount, 1);
  assert.equal(h.state.reconciled.length, 2);
  assert.equal(h.state.cursor, '4');
});

testCase('GoogleSheets bounded TextFinder lookup reads only capped matching rows', () => {
  const sandbox = baseSandbox();
  const headers = ['phone', 'state', 'updated_at'];
  const data = [
    ['p1', 'MENU_MAIN', '2026/11/20'],
    ['p2', 'BOOKED', '2026/11/21'],
    ['p3', 'BOOKED', '2026/11/22'],
    ['p4', 'MENU_MAIN', '2026/11/24'],
    ['p5', 'BOOKED', '2026/11/25']
  ];
  const reads = [];
  const ranges = [];
  const sheet = {
    getLastRow: () => data.length + 1,
    getLastColumn: () => headers.length,
    getRange: (row, col, numRows, numCols) => {
      ranges.push({ row, col, numRows, numCols });
      return {
      getValues: () => {
        reads.push({ row, col, numRows, numCols });
        if (row === 1) return [headers.slice(col - 1, col - 1 + numCols)];
        return data.slice(row - 2, row - 2 + numRows).map(item => item.slice(col - 1, col - 1 + numCols));
      },
      createTextFinder: needle => {
        let offset = 0;
        const options = { entire: false, matchCase: false, formula: true, regex: true };
        const finder = {
          matchEntireCell: value => { options.entire = value; return finder; },
          matchCase: value => { options.matchCase = value; return finder; },
          matchFormulaText: value => { options.formula = value; return finder; },
          useRegularExpression: value => { options.regex = value; return finder; },
          findNext: () => {
            while (offset < numRows) {
              const current = row + offset++;
              if (String(data[current - 2][col - 1]) === String(needle)) return { getRow: () => current };
            }
            return null;
          }
        };
        return finder;
      }
    };
    }
  };
  sandbox.PropertiesService = { getScriptProperties: () => ({ getProperty: () => null }) };
  sandbox.SpreadsheetApp = { getActiveSpreadsheet: () => ({ getSheetByName: () => sheet }) };
  load(sandbox, 'Infrastructure/GoogleSheets.js', 'GoogleSheets');
  const result = sandbox.GoogleSheets.findRowsByColumnValueWindow('Conversations', 'state', 'BOOKED', 2, 5, 1);
  assert.equal(result.rows.length, 1);
  assert.equal(result.rows[0]._rowNumber, 3);
  assert.equal(result.truncated, true);
  assert.equal(reads.filter(read => read.row > 1).length, 1, 'only one matching row is transferred');
  assert.ok(ranges.some(range => range.row === 2 && range.numRows === 5 && range.col === 2),
    'TextFinder searches only the requested state-column window');
});

testCase('service stops starting patient work after its 1.5s internal budget and preserves cursor', () => {
  const h = serviceHarness([
    { _rowNumber: 9, phone: PHONE, state: 'BOOKED' }
  ], { truncated: true });
  let tick = Date.parse('2026-11-23T09:00:00.000Z');
  h.sandbox.Clock.now = () => {
    tick += 1000;
    return new Date(tick);
  };
  const result = h.sandbox.ConfirmedAppointmentReconciliationService.run();
  assert.equal(result.ok, true);
  assert.equal(h.state.reconciled.length, 0, 'no patient lookup starts after budget exhaustion');
  assert.equal(h.state.cursor, '9', 'unstarted candidate remains for the next Scheduler run');
});

testCase('service caps full patient revalidation lookups and resumes at the next candidate', () => {
  const rows = [];
  for (let i = 0; i < 22; i++) {
    rows.push({ _rowNumber: 2 + i, phone: '964700' + String(i + 1).padStart(6, '0'), state: 'BOOKED' });
  }
  const h = serviceHarness(rows, { truncated: true });
  const result = h.sandbox.ConfirmedAppointmentReconciliationService.run();
  assert.equal(result.ok, true);
  assert.equal(h.state.reconciled.length, 20);
  assert.equal(h.state.cursor, '22', '21st candidate remains the next cursor position');
});

for (const item of tests) {
  item.fn();
  console.log('PASS', item.name);
}
console.log('HardeningConfirmedAppointmentReconciliation: ' + tests.length + '/' + tests.length + ' PASS');
