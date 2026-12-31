'use strict';

/**
 * Google Sheets I/O for GoogleSheets.appendRow / getHeaders (P1-A) and the
 * execution-local memo of Spreadsheet / Sheet / header row (P1-B).
 *
 * Deterministic L1 proof (no timing, no live service):
 *   1. appendRow/getHeaders read ONLY the header row (never getDataRange()).
 *   2. The final sheet state is identical to the pre-P1 implementation for a
 *      wide set of rows (strings, ISO-like strings, digit strings, numbers,
 *      booleans, Dates, null, missing keys, empty sheet, wide sheets).
 *   3. Text format is applied BEFORE setValues, only to string cells, in one
 *      RangeList call; adapters without RangeList (or a RangeList failure) keep
 *      the original per-cell path and end in the same state.
 *   4. The public GoogleSheets surface is frozen.
 *   5. Service-call counter, before vs after, for the SYSTEM_LOG write.
 *   6. (P1-B) The Spreadsheet, the Sheet objects and the header row are
 *      memoized for ONE execution only; every function that can change a
 *      header or a sheet invalidates the memo; failures and empty sheets are
 *      never memoized; the final state equals the baseline for mixed
 *      sequences executed inside a single execution.
 *
 * Counter definition (pinned here, reused by later P1 items): every function
 * call on PropertiesService, Properties, SpreadsheetApp, Spreadsheet, Sheet,
 * Range and RangeList counts once. Property reads are not free of cost, so the
 * Properties object is counted as well.
 *
 * tests/fixtures/GoogleSheets.baseline.txt is a byte-exact frozen copy of
 * Infrastructure/GoogleSheets.js at the baseline (main @ 91bf7c1, identical at
 * ce95df5). It is the oracle for every "before" number and every equivalence
 * check; its SHA-256 is pinned below.
 */

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const SOURCE = fs.readFileSync(
  path.join(__dirname, '..', 'Infrastructure', 'GoogleSheets.js'),
  'utf8'
);

const BASELINE_FIXTURE = path.join(__dirname, 'fixtures', 'GoogleSheets.baseline.txt');
const BASELINE_SOURCE = fs.readFileSync(BASELINE_FIXTURE, 'utf8');
const BASELINE_SHA256 = 'c586ec9f44708b91abab5dcc50ce9ba78afd4a71602b6bcea58d81ab8f238968';

// Public (non-underscore) function surface of GoogleSheets at the baseline.
const BASELINE_PUBLIC_API = [
  'appendRow', 'appendRows', 'deleteRowsByNumbers', 'ensureHeaders',
  'findRowByColumn', 'findRowsByColumnValue', 'findRowsByColumnValueWindow',
  'getAllRows', 'getHeaders', 'getOrCreateSheet', 'hasDataRows', 'queryRows',
  'updateBatch', 'updateColumnValuesByRowNumbers', 'updateFirstDataRowFields',
  'updateRowByColumn', 'updateRowsFieldsByRowNumbers'
];

const SYSTEM_LOG_HEADERS = [
  'timestamp', 'command', 'phone', 'slotId', 'stage', 'success', 'durationMs', 'error'
];

// ─────────────────────────── counting Sheets mock ───────────────────────────

function colNumber(letters) {
  let n = 0;
  for (const ch of letters) n = n * 26 + (ch.charCodeAt(0) - 64);
  return n;
}

function parseA1(a1) {
  const m = /^([A-Z]+)(\d+)(?::([A-Z]+)(\d+))?$/.exec(a1);
  if (!m) throw new Error('BAD_A1: ' + a1);
  const c1 = colNumber(m[1]);
  const r1 = Number(m[2]);
  const c2 = m[3] ? colNumber(m[3]) : c1;
  const r2 = m[4] ? Number(m[4]) : r1;
  return { row: r1, col: c1, numRows: r2 - r1 + 1, numCols: c2 - c1 + 1 };
}

function instrument(group, obj, counter) {
  Object.keys(obj).forEach(function(name) {
    const fn = obj[name];
    if (typeof fn !== 'function') return;
    obj[name] = function() {
      counter.total++;
      counter.byGroup[group] = (counter.byGroup[group] || 0) + 1;
      counter.calls.push(group + '.' + name);
      return fn.apply(this, arguments);
    };
  });
  return obj;
}

function serialize(value) {
  if (value instanceof Date) return 'D:' + value.toISOString();
  if (typeof value === 'number') return 'N:' + value;
  if (typeof value === 'boolean') return 'B:' + value;
  if (value === null || value === undefined || value === '') return '';
  return 'S:' + value;
}

function newCounter() {
  return { total: 0, byGroup: {}, calls: [], cellsRead: 0, reads: [] };
}

function createSheetModel(options, counter) {
  const grid = (options.rows || []).map(function(r) { return r.slice(); });
  const formats = {};

  function getCell(r, c) {
    const line = grid[r - 1];
    const v = line ? line[c - 1] : undefined;
    return v === undefined || v === null ? '' : v;
  }

  function coerce(value, isText) {
    if (value === null || value === undefined) return '';
    if (isText || typeof value !== 'string') return value;
    if (/^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})?)?$/.test(value)) {
      return new Date(value);
    }
    if (/^\d+$/.test(value)) return Number(value);
    return value;
  }

  function setCell(r, c, value) {
    while (grid.length < r) grid.push([]);
    const line = grid[r - 1];
    while (line.length < c) line.push('');
    line[c - 1] = coerce(value, formats[r + ':' + c] === '@');
  }

  function extents() {
    let lastRow = 0;
    let lastCol = 0;
    for (let r = 0; r < grid.length; r++) {
      const line = grid[r] || [];
      for (let c = 0; c < line.length; c++) {
        const v = line[c];
        if (v !== '' && v !== null && v !== undefined) {
          lastRow = Math.max(lastRow, r + 1);
          lastCol = Math.max(lastCol, c + 1);
        }
      }
    }
    return { lastRow: lastRow, lastCol: lastCol };
  }

  function applyFormat(row, col, numRows, numCols, format) {
    for (let r = 0; r < numRows; r++) {
      for (let c = 0; c < numCols; c++) formats[(row + r) + ':' + (col + c)] = format;
    }
  }

  function makeRange(row, col, numRows, numCols) {
    numRows = numRows === undefined ? 1 : numRows;
    numCols = numCols === undefined ? 1 : numCols;
    return instrument('Range', {
      getValues: function() {
        counter.reads.push({ row: row, col: col, numRows: numRows, numCols: numCols });
        counter.cellsRead += numRows * numCols;
        const out = [];
        for (let r = 0; r < numRows; r++) {
          const line = [];
          for (let c = 0; c < numCols; c++) line.push(getCell(row + r, col + c));
          out.push(line);
        }
        return out;
      },
      setValues: function(values) {
        assert.strictEqual(values.length, numRows, 'setValues row count must match the range');
        values.forEach(function(line, r) {
          assert.strictEqual(line.length, numCols, 'setValues column count must match the range');
          line.forEach(function(v, c) { setCell(row + r, col + c, v); });
        });
      },
      setNumberFormat: function(format) {
        if (options.rangeFormatThrows) throw new Error('RANGE_FORMAT_FAILED');
        applyFormat(row, col, numRows, numCols, format);
      }
    }, counter);
  }

  const sheetObject = {
    getLastRow: function() { return extents().lastRow; },
    getRange: function(row, col, numRows, numCols) {
      return makeRange(row, col, numRows, numCols);
    },
    getDataRange: function() {
      const e = extents();
      if (e.lastRow === 0 || e.lastCol === 0) return makeRange(1, 1, 1, 1);
      return makeRange(1, 1, e.lastRow, e.lastCol);
    },
    getMaxColumns: function() { return Math.max(26, extents().lastCol); },
    insertColumnsAfter: function() {},
    deleteRows: function(startRow, count) { grid.splice(startRow - 1, count); }
  };
  if (options.hasLastColumn !== false) {
    sheetObject.getLastColumn = function() { return extents().lastCol; };
  }
  if (options.hasRangeList !== false) {
    sheetObject.getRangeList = function(a1Notations) {
      const ranges = a1Notations.map(parseA1);
      return instrument('RangeList', {
        setNumberFormat: function(format) {
          if (options.rangeListThrows) throw new Error('RANGELIST_FAILED');
          ranges.forEach(function(rg) {
            applyFormat(rg.row, rg.col, rg.numRows, rg.numCols, format);
          });
        }
      }, counter);
    };
  }

  return {
    grid: grid,
    sheet: instrument('Sheet', sheetObject, counter),
    snapshot: function() {
      let maxRow = grid.length;
      let maxCol = 0;
      grid.forEach(function(line) { maxCol = Math.max(maxCol, line.length); });
      Object.keys(formats).forEach(function(k) {
        const parts = k.split(':');
        maxRow = Math.max(maxRow, Number(parts[0]));
        maxCol = Math.max(maxCol, Number(parts[1]));
      });
      const values = [];
      for (let r = 1; r <= maxRow; r++) {
        const line = [];
        for (let c = 1; c <= maxCol; c++) line.push(serialize(getCell(r, c)));
        values.push(line);
      }
      const textCells = Object.keys(formats).filter(function(k) { return formats[k] === '@'; }).sort();
      return { values: values, textCells: textCells };
    }
  };
}

/**
 * A mock workbook with several sheets. The same services back TWO vm contexts:
 * context.__GS is the implementation under test, context.__Legacy is the frozen
 * baseline. Use one of them per workbook so the counter stays unambiguous.
 */
function createWorkbook(options) {
  options = options || {};
  const counter = newCounter();
  const models = {};
  Object.keys(options.sheets || {}).forEach(function(name) {
    models[name] = createSheetModel(Object.assign({}, options, { rows: options.sheets[name] }), counter);
  });

  let openFailuresLeft = options.openByIdFailures || 0;
  const spreadsheet = instrument('Spreadsheet', {
    getSheetByName: function(name) { return models[name] ? models[name].sheet : null; },
    insertSheet: function(name) {
      models[name] = createSheetModel(Object.assign({}, options, { rows: [] }), counter);
      return models[name].sheet;
    }
  }, counter);
  const spreadsheetId = options.spreadsheetId === undefined ? 'SHEET-ID-1' : options.spreadsheetId;
  const properties = instrument('Properties', {
    getProperty: function(key) { return key === 'SPREADSHEET_ID' ? spreadsheetId : null; }
  }, counter);
  const PropertiesService = instrument('PropertiesService', {
    getScriptProperties: function() { return properties; }
  }, counter);
  const SpreadsheetApp = instrument('SpreadsheetApp', {
    openById: function(id) {
      assert.strictEqual(id, 'SHEET-ID-1');
      if (openFailuresLeft > 0) {
        openFailuresLeft--;
        throw new Error('OPEN_FAILED');
      }
      return spreadsheet;
    },
    getActiveSpreadsheet: function() { return spreadsheet; }
  }, counter);
  const Result = {
    ok: function(value) { return { ok: true, value: value }; },
    fail: function(error) { return { ok: false, error: error }; }
  };

  const context = vm.createContext({
    PropertiesService: PropertiesService, SpreadsheetApp: SpreadsheetApp, Result: Result
  });
  vm.runInContext(SOURCE + '\n;globalThis.__GS = GoogleSheets;', context);
  const legacyContext = vm.createContext({
    PropertiesService: PropertiesService, SpreadsheetApp: SpreadsheetApp, Result: Result
  });
  vm.runInContext(BASELINE_SOURCE + '\n;globalThis.__GS = GoogleSheets;', legacyContext);
  context.__Legacy = legacyContext.__GS;

  return {
    context: context,
    counter: counter,
    models: models,
    snapshot: function(name) { return models[name].snapshot(); }
  };
}

function createEnv(options) {
  options = options || {};
  const sheetName = options.sheetName || 'SYSTEM_LOG';
  const sheets = {};
  sheets[sheetName] = options.rows || [];
  const workbook = createWorkbook(Object.assign({}, options, { sheets: sheets }));
  const primary = workbook.models[sheetName];
  return {
    sheetName: sheetName,
    context: workbook.context,
    counter: workbook.counter,
    grid: primary.grid,
    snapshot: primary.snapshot,
    workbook: workbook
  };
}

function resetCounter(counter) {
  counter.total = 0;
  counter.byGroup = {};
  counter.calls = [];
  counter.cellsRead = 0;
  counter.reads = [];
}

function runAppend(mode, scenario) {
  const env = createEnv(scenario);
  const api = mode === 'legacy' ? env.context.__Legacy : env.context.__GS;
  let error = null;
  try {
    api.appendRow(env.sheetName, scenario.rowObject);
  } catch (e) {
    error = String(e && e.message);
  }
  return { snapshot: env.snapshot(), error: error, counter: env.counter };
}

function dataRows(count) {
  const rows = [];
  for (let i = 0; i < count; i++) {
    rows.push([
      new Date(Date.UTC(2026, 11, 1, 8, i % 60)), 'CMD_' + i, '96478241346' + (i % 10),
      'slot-' + i, 'END', true, 120 + i, ''
    ]);
  }
  return rows;
}

function systemLogEntry() {
  return {
    timestamp: new Date(Date.UTC(2026, 11, 16, 12, 0, 0)),
    command: 'CONFIRM_BOOKING',
    phone: '9647824134670',
    slotId: 'slot-2026-12-20-0930',
    stage: 'END',
    success: true,
    durationMs: 4820,
    error: ''
  };
}

// ───────────────────────────────── harness ─────────────────────────────────

const tests = [];
function test(name, fn) { tests.push({ name: name, fn: fn }); }

// ── 1. header-only reads ──

test('appendRow reads only the header row (no getDataRange, no data rows)', function() {
  const rows = [SYSTEM_LOG_HEADERS].concat(dataRows(500));
  const result = runAppend('new', { rows: rows, rowObject: systemLogEntry() });
  assert.strictEqual(result.error, null);
  assert.strictEqual(result.counter.calls.filter(function(c) { return c === 'Sheet.getDataRange'; }).length, 0);
  assert.strictEqual(result.counter.reads.length, 1);
  assert.deepStrictEqual(result.counter.reads[0], { row: 1, col: 1, numRows: 1, numCols: 8 });
  assert.strictEqual(result.counter.cellsRead, 8);
});

test('self-check: the baseline implementation does read the whole sheet', function() {
  const rows = [SYSTEM_LOG_HEADERS].concat(dataRows(500));
  const result = runAppend('legacy', { rows: rows, rowObject: systemLogEntry() });
  assert.strictEqual(result.counter.reads[0].numRows, 501);
  assert.strictEqual(result.counter.cellsRead, 501 * 8);
});

test('getHeaders reads only the header row and returns a fresh array', function() {
  const env = createEnv({ rows: [SYSTEM_LOG_HEADERS].concat(dataRows(300)) });
  const headers = env.context.__GS.getHeaders(env.sheetName);
  assert.deepStrictEqual(Array.from(headers), SYSTEM_LOG_HEADERS);
  assert.strictEqual(env.counter.calls.filter(function(c) { return c === 'Sheet.getDataRange'; }).length, 0);
  assert.strictEqual(env.counter.cellsRead, 8);
  headers.push('mutated');
  assert.deepStrictEqual(Array.from(env.context.__GS.getHeaders(env.sheetName)), SYSTEM_LOG_HEADERS);
});

test('getHeaders on an empty sheet keeps the historical [""] result', function() {
  const legacyEnv = createEnv({ rows: [] });
  const newEnv = createEnv({ rows: [] });
  const legacy = legacyEnv.context.__Legacy.getHeaders(legacyEnv.sheetName);
  const current = newEnv.context.__GS.getHeaders(newEnv.sheetName);
  assert.deepStrictEqual(Array.from(legacy), ['']);
  assert.deepStrictEqual(Array.from(current), ['']);
});

test('an adapter without getLastColumn keeps the original full-range header path', function() {
  const env = createEnv({ rows: [SYSTEM_LOG_HEADERS].concat(dataRows(5)), hasLastColumn: false });
  const headers = env.context.__GS.getHeaders(env.sheetName);
  assert.deepStrictEqual(Array.from(headers), SYSTEM_LOG_HEADERS);
  assert.ok(env.counter.calls.indexOf('Sheet.getDataRange') !== -1);
});

// ── 2. equivalence with the baseline implementation ──

const SCENARIOS = {
  'SYSTEM_LOG typical entry': { rows: [SYSTEM_LOG_HEADERS].concat(dataRows(40)), rowObject: systemLogEntry() },
  'missing keys become empty strings': {
    rows: [SYSTEM_LOG_HEADERS].concat(dataRows(3)),
    rowObject: { command: 'ONLY_COMMAND' }
  },
  'extra keys are ignored': {
    rows: [SYSTEM_LOG_HEADERS].concat(dataRows(3)),
    rowObject: Object.assign(systemLogEntry(), { notAColumn: 'ignored', another: 5 })
  },
  'null / number / boolean / Date cells are not text-formatted': {
    rows: [SYSTEM_LOG_HEADERS].concat(dataRows(2)),
    rowObject: { timestamp: new Date(Date.UTC(2026, 0, 2)), command: null, phone: 77, slotId: null, stage: null, success: false, durationMs: null, error: null }
  },
  'ISO-like and digit strings stay strings': {
    rows: [['iso_dt', 'iso_day', 'phone', 'code', 'note'], ['x', 'x', 'x', 'x', 'x']],
    rowObject: { iso_dt: '2026-10-06T00:00', iso_day: '2026-10-06', phone: '9647824134670', code: '0012', note: 'plain' }
  },
  'empty sheet (no headers at all)': { rows: [], rowObject: {} },
  'headers only, no data rows': { rows: [SYSTEM_LOG_HEADERS], rowObject: systemLogEntry() },
  'numeric header cells': {
    rows: [[2026, 'name', 7], ['a', 'b', 'c']],
    rowObject: { 2026: 'year-text', name: 'n', 7: 'seven' }
  },
  'mixed string and non-string columns (run grouping)': {
    rows: [['c1', 'c2', 'c3', 'c4', 'c5', 'c6', 'c7', 'c8', 'c9', 'c10', 'c11', 'c12'], ['x', 'x', 'x', 'x', 'x', 'x', 'x', 'x', 'x', 'x', 'x', 'x']],
    rowObject: { c1: 'a', c2: 5, c3: 'b', c4: 'c', c5: true, c6: 'd', c7: new Date(Date.UTC(2026, 5, 1)), c8: 'e', c9: 'f', c10: 'g', c11: 9, c12: 'h' }
  },
  'wide sheet beyond column Z (A1 letters AA..AD)': (function() {
    const headers = [];
    const rowObject = {};
    for (let i = 1; i <= 30; i++) { headers.push('col' + i); rowObject['col' + i] = '2026-01-0' + ((i % 9) + 1); }
    return { rows: [headers, headers.map(function() { return 'x'; })], rowObject: rowObject };
  })(),
  'row without any string cell': {
    rows: [['a', 'b', 'c'], [1, 2, 3]],
    rowObject: { a: 1, b: true, c: new Date(Date.UTC(2026, 0, 1)) }
  }
};

Object.keys(SCENARIOS).forEach(function(name) {
  test('equivalent final sheet state to baseline: ' + name, function() {
    const legacy = runAppend('legacy', SCENARIOS[name]);
    const current = runAppend('new', SCENARIOS[name]);
    assert.strictEqual(current.error, legacy.error);
    assert.deepStrictEqual(current.snapshot, legacy.snapshot);
  });
});

test('strings that look like dates or numbers are never coerced (format is applied before setValues)', function() {
  const scenario = {
    rows: [['iso_dt', 'phone'], ['x', 'x']],
    rowObject: { iso_dt: '2026-10-06T00:00', phone: '9647824134670' }
  };
  const current = runAppend('new', scenario);
  assert.deepStrictEqual(current.snapshot.values[2], ['S:2026-10-06T00:00', 'S:9647824134670']);
  const calls = current.counter.calls;
  const firstFormat = Math.min.apply(null, ['RangeList.setNumberFormat', 'Range.setNumberFormat']
    .map(function(c) { const i = calls.indexOf(c); return i === -1 ? Infinity : i; }));
  assert.ok(firstFormat < calls.lastIndexOf('Range.setValues'), 'text format must precede setValues');
});

test('only string cells are formatted as text (mixed row)', function() {
  const scenario = SCENARIOS['mixed string and non-string columns (run grouping)'];
  const current = runAppend('new', scenario);
  const nextRow = 3; // header + one data row
  const expected = [];
  Object.keys(scenario.rowObject).forEach(function(key, index) {
    if (typeof scenario.rowObject[key] === 'string') expected.push(nextRow + ':' + (index + 1));
  });
  assert.deepStrictEqual(current.snapshot.textCells, expected.sort());
});

test('a row without any string cell issues no format call at all', function() {
  const current = runAppend('new', SCENARIOS['row without any string cell']);
  assert.strictEqual(current.error, null);
  assert.deepStrictEqual(current.snapshot.textCells, []);
  const formatCalls = current.counter.calls.filter(function(c) {
    return /setNumberFormat|getRangeList/.test(c);
  });
  assert.deepStrictEqual(formatCalls, []);
});

test('null / number / boolean / Date values are never marked as text', function() {
  const current = runAppend('new', SCENARIOS['null / number / boolean / Date cells are not text-formatted']);
  assert.deepStrictEqual(current.snapshot.textCells, []);
});

// ── 3. batched text format ──

test('string cells are formatted with ONE RangeList call, grouped in contiguous runs', function() {
  const env = createEnv({
    rows: [['c1', 'c2', 'c3', 'c4', 'c5', 'c6', 'c7', 'c8'], ['x', 'x', 'x', 'x', 'x', 'x', 'x', 'x'], ['y', 'y', 'y', 'y', 'y', 'y', 'y', 'y']]
  });
  const seen = [];
  const original = env.context.__GS._getSheet;
  env.context.__GS._getSheet = function(name) {
    const sheet = original.call(this, name);
    const getRangeList = sheet.getRangeList;
    sheet.getRangeList = function(a1) { seen.push(Array.from(a1)); return getRangeList.call(this, a1); };
    return sheet;
  };
  env.context.__GS.appendRow(env.sheetName, { c1: 'a', c2: 'b', c3: 'c', c4: 1, c5: 'e', c6: true, c7: 'g', c8: 'h' });
  assert.deepStrictEqual(seen, [['A4:C4', 'E4', 'G4:H4']]);
  assert.strictEqual(env.counter.byGroup.RangeList, 1);
  assert.strictEqual(env.counter.calls.filter(function(c) { return c === 'Range.setNumberFormat'; }).length, 0);
});

test('_columnLetter covers single, double and triple letters', function() {
  const gs = createEnv({ rows: [] }).context.__GS;
  assert.strictEqual(gs._columnLetter(1), 'A');
  assert.strictEqual(gs._columnLetter(26), 'Z');
  assert.strictEqual(gs._columnLetter(27), 'AA');
  assert.strictEqual(gs._columnLetter(30), 'AD');
  assert.strictEqual(gs._columnLetter(52), 'AZ');
  assert.strictEqual(gs._columnLetter(53), 'BA');
  assert.strictEqual(gs._columnLetter(702), 'ZZ');
  assert.strictEqual(gs._columnLetter(703), 'AAA');
});

test('without getRangeList the original per-cell path is used and the state is identical', function() {
  const scenario = Object.assign({}, SCENARIOS['SYSTEM_LOG typical entry'], { hasRangeList: false });
  const legacy = runAppend('legacy', scenario);
  const current = runAppend('new', scenario);
  assert.deepStrictEqual(current.snapshot, legacy.snapshot);
  assert.strictEqual(current.counter.byGroup.RangeList, undefined);
  assert.strictEqual(
    current.counter.calls.filter(function(c) { return c === 'Range.setNumberFormat'; }).length, 5);
});

test('a RangeList failure falls back to the per-cell path and ends in the same state', function() {
  const scenario = Object.assign({}, SCENARIOS['SYSTEM_LOG typical entry'], { rangeListThrows: true });
  const legacy = runAppend('legacy', Object.assign({}, scenario, { rangeListThrows: false }));
  const current = runAppend('new', scenario);
  assert.strictEqual(current.error, null);
  assert.deepStrictEqual(current.snapshot, legacy.snapshot);
  assert.ok(current.counter.calls.indexOf('RangeList.setNumberFormat') !== -1);
  assert.strictEqual(
    current.counter.calls.filter(function(c) { return c === 'Range.setNumberFormat'; }).length, 5);
});

test('a failure of the per-cell path is not swallowed (same error as baseline)', function() {
  const scenario = Object.assign({}, SCENARIOS['SYSTEM_LOG typical entry'], { rangeFormatThrows: true, rangeListThrows: true });
  const legacy = runAppend('legacy', scenario);
  const current = runAppend('new', scenario);
  assert.strictEqual(legacy.error, 'RANGE_FORMAT_FAILED');
  assert.strictEqual(current.error, 'RANGE_FORMAT_FAILED');
  assert.deepStrictEqual(current.snapshot.values, legacy.snapshot.values);
});

test('SHEET_NOT_FOUND still propagates from appendRow and getHeaders', function() {
  const env = createEnv({ rows: [SYSTEM_LOG_HEADERS] });
  assert.throws(function() { env.context.__GS.appendRow('MISSING', {}); }, /SHEET_NOT_FOUND: MISSING/);
  assert.throws(function() { env.context.__GS.getHeaders('MISSING'); }, /SHEET_NOT_FOUND: MISSING/);
});

// ── 4. interface freeze ──

test('public GoogleSheets surface and signatures are frozen', function() {
  const gs = createEnv({ rows: [] }).context.__GS;
  const publicNames = Object.keys(gs)
    .filter(function(k) { return typeof gs[k] === 'function' && k.charAt(0) !== '_'; })
    .sort();
  assert.deepStrictEqual(publicNames, BASELINE_PUBLIC_API);
  assert.strictEqual(gs.appendRow.length, 2);
  assert.strictEqual(gs.getHeaders.length, 1);
  ['_readHeaderRow', '_readHeaderInfo', '_getHeaders', '_columnLetter', '_setTextFormatForStringCells',
    '_resetExecutionCache', '_invalidateHeaders'].forEach(function(name) {
    assert.strictEqual(typeof gs[name], 'function');
  });
});

test('appendRows (batch) does not read headers or the sheet body', function() {
  const env = createEnv({ rows: [SYSTEM_LOG_HEADERS].concat(dataRows(50)) });
  env.context.__GS.appendRows(env.sheetName, [['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h']]);
  assert.strictEqual(env.counter.cellsRead, 0);
});

// ── 5. L1 service-call counter (before vs after) ──

function countSystemLogWrites(mode, writes, options, separateExecutions) {
  const env = createEnv(Object.assign({ rows: [SYSTEM_LOG_HEADERS].concat(dataRows(200)) }, options || {}));
  const api = mode === 'legacy' ? env.context.__Legacy : env.context.__GS;
  resetCounter(env.counter);
  for (let i = 0; i < writes; i++) {
    if (separateExecutions && mode === 'new') api._resetExecutionCache();
    api.appendRow(env.sheetName, systemLogEntry());
  }
  return env.counter;
}

const L1 = {};

test('L1: one SYSTEM_LOG write — before 19 calls, after 12 calls (>= 35% fewer)', function() {
  const before = countSystemLogWrites('legacy', 1);
  const after = countSystemLogWrites('new', 1);
  L1.single = { before: before.total, after: after.total, beforeCells: before.cellsRead, afterCells: after.cellsRead };
  assert.strictEqual(before.total, 19);
  assert.strictEqual(after.total, 12);
  assert.ok((before.total - after.total) * 100 >= 35 * before.total,
    'P1-A alone must remove at least 35% of the service calls of one SYSTEM_LOG write');
  assert.strictEqual(after.cellsRead, 8);
  assert.strictEqual(before.cellsRead, 201 * 8);
});

test('L1: START + END as two separate executions (P1-A alone) — before 38 calls, after 24 calls', function() {
  const before = countSystemLogWrites('legacy', 2);
  const after = countSystemLogWrites('new', 2, null, true);
  L1.pairSeparate = { before: before.total, after: after.total };
  assert.strictEqual(before.total, 38);
  assert.strictEqual(after.total, 24);
});

test('L1: START + END inside ONE execution (P1-A + P1-B) — before 38 calls, after 17 calls (>= 50% fewer)', function() {
  const before = countSystemLogWrites('legacy', 2);
  const after = countSystemLogWrites('new', 2);
  L1.pair = { before: before.total, after: after.total };
  assert.strictEqual(before.total, 38);
  assert.strictEqual(after.total, 17);
  assert.ok((before.total - after.total) * 100 >= 50 * before.total,
    'P1-A + P1-B must remove at least 50% of the service calls of the START + END log writes');
});

test('L1: without SPREADSHEET_ID the active spreadsheet path costs the same', function() {
  const before = countSystemLogWrites('legacy', 1, { spreadsheetId: null });
  const after = countSystemLogWrites('new', 1, { spreadsheetId: null });
  assert.strictEqual(before.total, 19);
  assert.strictEqual(after.total, 12);
});

test('L1: getHeaders costs one extra call but reads one row instead of the whole sheet', function() {
  const legacyEnv = createEnv({ rows: [SYSTEM_LOG_HEADERS].concat(dataRows(200)) });
  const newEnv = createEnv({ rows: [SYSTEM_LOG_HEADERS].concat(dataRows(200)) });
  legacyEnv.context.__Legacy.getHeaders(legacyEnv.sheetName);
  newEnv.context.__GS.getHeaders(newEnv.sheetName);
  L1.getHeaders = {
    before: legacyEnv.counter.total, after: newEnv.counter.total,
    beforeCells: legacyEnv.counter.cellsRead, afterCells: newEnv.counter.cellsRead
  };
  assert.strictEqual(legacyEnv.counter.total, 6);
  assert.strictEqual(newEnv.counter.total, 7);
  assert.strictEqual(legacyEnv.counter.cellsRead, 201 * 8);
  assert.strictEqual(newEnv.counter.cellsRead, 8);
});

// ── 6. P1-B: execution-local memo ──

function sysLogWorkbook(extra) {
  return createWorkbook(Object.assign({
    sheets: { SYSTEM_LOG: [SYSTEM_LOG_HEADERS].concat(dataRows(200)) }
  }, extra || {}));
}

function countOf(counter, name) {
  return counter.calls.filter(function(c) { return c === name; }).length;
}

function headerReads(counter) {
  return counter.reads.filter(function(r) { return r.row === 1 && r.col === 1 && r.numRows === 1; }).length;
}

function describeValue(value) {
  if (value && typeof value.getRange === 'function') return 'SHEET';
  return JSON.stringify(value === undefined ? null : value);
}

function runSequence(mode, steps, workbookOptions) {
  const wb = createWorkbook(workbookOptions);
  const api = mode === 'legacy' ? wb.context.__Legacy : wb.context.__GS;
  const outcomes = [];
  steps.forEach(function(step) {
    const name = step[0];
    try {
      outcomes.push(name + ' => ' + describeValue(api[name].apply(api, step.slice(1))));
    } catch (error) {
      outcomes.push(name + ' !! ' + String(error && error.message));
    }
  });
  const snapshots = {};
  Object.keys(wb.models).sort().forEach(function(n) { snapshots[n] = wb.snapshot(n); });
  return { outcomes: outcomes, snapshots: snapshots };
}

function sequenceWorkbook() {
  return {
    sheets: {
      SYSTEM_LOG: [SYSTEM_LOG_HEADERS].concat(dataRows(3)),
      EMPTY: [],
      Appointments: [['id', 'name', 'status'], ['1', 'Ali', 'BOOKED']]
    }
  };
}

const SEQUENCES = {
  'ensureHeaders adds a column mid-execution, then appendRow': [
    ['appendRow', 'SYSTEM_LOG', systemLogEntry()],
    ['ensureHeaders', 'SYSTEM_LOG', SYSTEM_LOG_HEADERS.concat(['traceId'])],
    ['appendRow', 'SYSTEM_LOG', Object.assign(systemLogEntry(), { traceId: 'T-1' })],
    ['getHeaders', 'SYSTEM_LOG']
  ],
  'appendRows writes the header row of an empty sheet, then appendRow': [
    ['getHeaders', 'EMPTY'],
    ['appendRow', 'EMPTY', {}],
    ['appendRows', 'EMPTY', [['h1', 'h2'], ['v1', 'v2']]],
    ['appendRow', 'EMPTY', { h1: 'a', h2: 'b' }],
    ['getHeaders', 'EMPTY']
  ],
  'deleteRowsByNumbers removes the header row, then appendRow': [
    ['appendRow', 'SYSTEM_LOG', systemLogEntry()],
    ['deleteRowsByNumbers', 'SYSTEM_LOG', [1]],
    ['appendRow', 'SYSTEM_LOG', systemLogEntry()],
    ['getHeaders', 'SYSTEM_LOG']
  ],
  'a row-number update aimed at row 1 is rejected like the baseline, then appendRow': [
    ['appendRow', 'SYSTEM_LOG', systemLogEntry()],
    ['updateRowsFieldsByRowNumbers', 'SYSTEM_LOG', [1], { command: 'cmd2' }],
    ['appendRow', 'SYSTEM_LOG', Object.assign(systemLogEntry(), { cmd2: 'renamed', command: 'old' })],
    ['getHeaders', 'SYSTEM_LOG']
  ],
  'a column-value update aimed at row 1 is rejected like the baseline, then appendRow': [
    ['appendRow', 'SYSTEM_LOG', systemLogEntry()],
    ['updateColumnValuesByRowNumbers', 'SYSTEM_LOG', 'stage', [1], 'STAGE2'],
    ['appendRow', 'SYSTEM_LOG', Object.assign(systemLogEntry(), { STAGE2: 'x' })],
    ['getHeaders', 'SYSTEM_LOG']
  ],
  'key-based updates never match the header row, then appendRow': [
    ['appendRow', 'SYSTEM_LOG', systemLogEntry()],
    ['updateRowByColumn', 'SYSTEM_LOG', 'command', 'command', { stage: 'HACK' }],
    ['updateBatch', 'SYSTEM_LOG', [{ columnName: 'command', value: 'command', fields: { stage: 'HACK' } }]],
    ['appendRow', 'SYSTEM_LOG', systemLogEntry()],
    ['getHeaders', 'SYSTEM_LOG']
  ],
  'SHEET_NOT_FOUND is not cached, then getOrCreateSheet creates the sheet': [
    ['getHeaders', 'NEW_SHEET'],
    ['getOrCreateSheet', 'NEW_SHEET', ['k', 'v']],
    ['appendRow', 'NEW_SHEET', { k: 'a', v: 'b' }],
    ['getHeaders', 'NEW_SHEET'],
    ['appendRow', 'NEW_SHEET', { k: 'c' }]
  ],
  'two sheets interleaved, with a header change on one of them': [
    ['appendRow', 'SYSTEM_LOG', systemLogEntry()],
    ['appendRow', 'Appointments', { id: '2', name: 'Sara', status: 'NEW' }],
    ['ensureHeaders', 'Appointments', ['id', 'name', 'status', 'note']],
    ['appendRow', 'Appointments', { id: '3', name: 'Omar', status: 'NEW', note: 'n' }],
    ['appendRow', 'SYSTEM_LOG', systemLogEntry()],
    ['getAllRows', 'Appointments'],
    ['getAllRows', 'SYSTEM_LOG']
  ],
  'reads see fresh data between appends': [
    ['getAllRows', 'Appointments'],
    ['appendRow', 'Appointments', { id: '2', name: 'Sara', status: 'NEW' }],
    ['getAllRows', 'Appointments'],
    ['hasDataRows', 'Appointments'],
    ['appendRow', 'Appointments', { id: '3', name: 'Omar', status: 'NEW' }],
    ['getAllRows', 'Appointments']
  ]
};

Object.keys(SEQUENCES).forEach(function(name) {
  test('P1-B: one-execution sequence equals the baseline — ' + name, function() {
    const legacy = runSequence('legacy', SEQUENCES[name], sequenceWorkbook());
    const current = runSequence('new', SEQUENCES[name], sequenceWorkbook());
    assert.deepStrictEqual(current.outcomes, legacy.outcomes);
    assert.deepStrictEqual(current.snapshots, legacy.snapshots);
  });
});

test('P1-B: one execution opens the spreadsheet once and each sheet once', function() {
  const wb = createWorkbook({
    sheets: {
      SYSTEM_LOG: [SYSTEM_LOG_HEADERS].concat(dataRows(5)),
      Appointments: [['id', 'name', 'status'], ['1', 'Ali', 'BOOKED']]
    }
  });
  const gs = wb.context.__GS;
  gs.appendRow('SYSTEM_LOG', systemLogEntry());
  gs.appendRow('SYSTEM_LOG', systemLogEntry());
  gs.getHeaders('Appointments');
  gs.hasDataRows('Appointments');
  gs.appendRow('Appointments', { id: '2', name: 'Sara', status: 'NEW' });
  gs.appendRow('SYSTEM_LOG', systemLogEntry());
  assert.strictEqual(countOf(wb.counter, 'SpreadsheetApp.openById'), 1);
  assert.strictEqual(countOf(wb.counter, 'PropertiesService.getScriptProperties'), 1);
  assert.strictEqual(countOf(wb.counter, 'Properties.getProperty'), 1);
  assert.strictEqual(countOf(wb.counter, 'Spreadsheet.getSheetByName'), 2);
});

test('P1-B: the header row is read once per sheet per execution', function() {
  const wb = sysLogWorkbook();
  for (let i = 0; i < 5; i++) wb.context.__GS.appendRow('SYSTEM_LOG', systemLogEntry());
  assert.strictEqual(headerReads(wb.counter), 1);
  assert.strictEqual(countOf(wb.counter, 'Sheet.getLastColumn'), 1);
});

test('P1-B: a new execution (memo reset) repeats the full first-write cost', function() {
  const wb = sysLogWorkbook();
  const gs = wb.context.__GS;
  gs.appendRow('SYSTEM_LOG', systemLogEntry());
  const firstExecution = wb.counter.total;
  resetCounter(wb.counter);
  gs._resetExecutionCache();
  gs.appendRow('SYSTEM_LOG', systemLogEntry());
  assert.strictEqual(firstExecution, 12);
  assert.strictEqual(wb.counter.total, firstExecution);
});

test('P1-B: getHeaders returns a copy; mutating it never changes later appends', function() {
  const wb = sysLogWorkbook();
  const gs = wb.context.__GS;
  const first = gs.getHeaders('SYSTEM_LOG');
  first.push('INJECTED');
  first[0] = 'hacked';
  assert.deepStrictEqual(Array.from(gs.getHeaders('SYSTEM_LOG')), SYSTEM_LOG_HEADERS);
  gs.appendRow('SYSTEM_LOG', systemLogEntry());
  const values = wb.snapshot('SYSTEM_LOG').values;
  assert.strictEqual(values[values.length - 1].length, SYSTEM_LOG_HEADERS.length);
  assert.strictEqual(values[values.length - 1][1], 'S:CONFIRM_BOOKING');
});

test('P1-B: a failed spreadsheet open is not memoized (no stale failure, no hidden retry)', function() {
  const wb = sysLogWorkbook({ openByIdFailures: 1 });
  const gs = wb.context.__GS;
  assert.throws(function() { gs.appendRow('SYSTEM_LOG', systemLogEntry()); }, /OPEN_FAILED/);
  assert.strictEqual(countOf(wb.counter, 'SpreadsheetApp.openById'), 1);
  gs.appendRow('SYSTEM_LOG', systemLogEntry());
  assert.strictEqual(countOf(wb.counter, 'SpreadsheetApp.openById'), 2);
  gs.appendRow('SYSTEM_LOG', systemLogEntry());
  assert.strictEqual(countOf(wb.counter, 'SpreadsheetApp.openById'), 2);
});

test('P1-B: an empty sheet is never memoized', function() {
  const wb = createWorkbook({ sheets: { EMPTY: [] } });
  const gs = wb.context.__GS;
  gs.appendRow('EMPTY', {});
  gs.appendRow('EMPTY', {});
  assert.strictEqual(countOf(wb.counter, 'Sheet.getLastColumn'), 2);
});

test('P1-B: the active-spreadsheet path is memoized too', function() {
  const wb = sysLogWorkbook({ spreadsheetId: null });
  for (let i = 0; i < 3; i++) wb.context.__GS.appendRow('SYSTEM_LOG', systemLogEntry());
  assert.strictEqual(countOf(wb.counter, 'SpreadsheetApp.getActiveSpreadsheet'), 1);
  assert.strictEqual(countOf(wb.counter, 'SpreadsheetApp.openById'), 0);
});

test('P1-B: no cross-execution persistence mechanism is used (code only, comments ignored)', function() {
  const codeOnly = SOURCE.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
  assert.ok(!/CacheService|setProperty|setProperties|getDocumentProperties|getUserProperties/.test(codeOnly),
    'the memo must stay inside one execution');
  assert.ok(/_executionCache/.test(codeOnly), 'sanity: the memo is present in the code under test');
});

test('P1-B: the frozen baseline fixture is byte-exact', function() {
  const digest = require('crypto').createHash('sha256').update(fs.readFileSync(BASELINE_FIXTURE)).digest('hex');
  assert.strictEqual(digest, BASELINE_SHA256);
});

// ── 7. P1-B: manual execution-isolation probe ──

const PROBES_SOURCE = fs.readFileSync(path.join(__dirname, '..', 'diagnostics', 'PerfProbes.js'), 'utf8');

function loadIsolationProbe(logs) {
  const context = vm.createContext({ console: { log: function(line) { logs.push(String(line)); } } });
  vm.runInContext(PROBES_SOURCE + '\n;globalThis.__run = PERF_PROBE_EXECUTION_ISOLATION;', context);
  return context.__run;
}

test('PERF_PROBE_EXECUTION_ISOLATION reports fresh globals, detects persisted state, and touches no service', function() {
  const logs = [];
  const run = loadIsolationProbe(logs);
  const first = run();
  const second = run();
  assert.strictEqual(first.ok, true);
  assert.strictEqual(first.counterAtStart, 0);
  assert.strictEqual(first.verdict, 'ISOLATED_FRESH_GLOBALS');
  assert.strictEqual(second.ok, false);
  assert.strictEqual(second.counterAtStart, 1);
  assert.strictEqual(second.verdict, 'GLOBAL_STATE_PERSISTED_ACROSS_EXECUTIONS');
  assert.strictEqual(logs.length, 2);
  // A fresh runtime (a new execution) starts again at zero.
  assert.strictEqual(loadIsolationProbe([])().ok, true);
});

// ───────────────────────────────── runner ──────────────────────────────────

let failed = 0;
tests.forEach(function(t) {
  try {
    t.fn();
    console.log('PASS  ' + t.name);
  } catch (error) {
    failed++;
    console.log('FAIL  ' + t.name + '\n      ' + (error && error.stack ? error.stack.split('\n').slice(0, 4).join('\n      ') : error));
  }
});

if (L1.single) {
  console.log('\nL1 service-call counter (calls on PropertiesService/Properties/SpreadsheetApp/Spreadsheet/Sheet/Range/RangeList)');
  console.log('  SYSTEM_LOG write x1 : ' + L1.single.before + ' -> ' + L1.single.after +
    '  (cells read ' + L1.single.beforeCells + ' -> ' + L1.single.afterCells + ')');
  if (L1.pairSeparate) {
    console.log('  START + END  x2, two executions (P1-A alone)     : ' + L1.pairSeparate.before + ' -> ' + L1.pairSeparate.after);
  }
  if (L1.pair) {
    console.log('  START + END  x2, one execution (P1-A + P1-B memo): ' + L1.pair.before + ' -> ' + L1.pair.after);
  }
  if (L1.getHeaders) {
    console.log('  getHeaders          : ' + L1.getHeaders.before + ' -> ' + L1.getHeaders.after +
      '  (cells read ' + L1.getHeaders.beforeCells + ' -> ' + L1.getHeaders.afterCells + ')');
  }
}

console.log('\nHardeningPerfP1A: ' + (tests.length - failed) + '/' + tests.length + ' ' + (failed === 0 ? 'PASS' : 'FAIL'));
process.exit(failed === 0 ? 0 : 1);
