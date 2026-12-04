'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const source = fs.readFileSync(
  path.join(__dirname, '..', 'Infrastructure', 'GoogleSheets.js'),
  'utf8'
);

function createHarness() {
  const rows = [
    ['slot_id', 'patient_name', 'phone', 'formula_owned', 'reserved_until'],
    ['SLOT-1', 'Old Name', '9647000000000', '=SUM(1,2)', '']
  ];
  const formats = {};
  const calls = { setValues: [], setValue: 0, setNumberFormat: [] };

  function range(row, col, numRows, numCols) {
    numRows = numRows === undefined ? 1 : numRows;
    numCols = numCols === undefined ? 1 : numCols;
    return {
      getValues: function() {
        const result = [];
        for (let r = 0; r < numRows; r++) {
          const values = [];
          for (let c = 0; c < numCols; c++) {
            values.push(rows[row + r - 1][col + c - 1]);
          }
          result.push(values);
        }
        return result;
      },
      setNumberFormat: function(format) {
        calls.setNumberFormat.push({ row: row, col: col, format: format });
        for (let r = 0; r < numRows; r++) {
          for (let c = 0; c < numCols; c++) formats[(row + r) + ':' + (col + c)] = format;
        }
        return this;
      },
      setValue: function(value) {
        calls.setValue++;
        rows[row - 1][col - 1] = value;
        return this;
      },
      setValues: function(values) {
        calls.setValues.push({ row: row, col: col, rows: values.length, columns: values[0].length });
        for (let r = 0; r < values.length; r++) {
          for (let c = 0; c < values[r].length; c++) {
            rows[row + r - 1][col + c - 1] = values[r][c];
          }
        }
        return this;
      },
      createTextFinder: function(value) {
        let match = null;
        return {
          matchEntireCell: function() { return this; },
          matchCase: function() { return this; },
          matchFormulaText: function() { return this; },
          useRegularExpression: function() { return this; },
          findNext: function() {
            for (let r = 1; r < rows.length; r++) {
              if (String(rows[r][col - 1]) === String(value)) {
                match = r + 1;
                return { getRow: function() { return match; } };
              }
            }
            return null;
          }
        };
      }
    };
  }

  const sheet = {
    getLastRow: function() { return rows.length; },
    getLastColumn: function() { return rows[0].length; },
    getRange: range,
    getDataRange: function() { return range(1, 1, rows.length, rows[0].length); }
  };
  const sandbox = vm.createContext({
    PropertiesService: { getScriptProperties: function() { return { getProperty: function() { return null; } }; } },
    SpreadsheetApp: { getActiveSpreadsheet: function() { return { getSheetByName: function() { return sheet; } }; } }
  });
  vm.runInContext(source + '\nthis.GoogleSheets = GoogleSheets;', sandbox);
  return { api: sandbox.GoogleSheets, rows: rows, calls: calls, formats: formats };
}

(function adjacentFieldsUseOneDataWrite() {
  const h = createHarness();
  const ok = h.api.updateRowByColumn('Availability', 'slot_id', 'SLOT-1', {
    patient_name: 'New Name',
    phone: '9647111111111'
  });

  assert.strictEqual(ok, true);
  assert.strictEqual(h.calls.setValues.length, 1, 'adjacent fields should share one range write');
  assert.strictEqual(h.calls.setValues[0].col, 2);
  assert.strictEqual(h.calls.setValues[0].columns, 2);
  assert.strictEqual(h.calls.setValue, 0, 'legacy per-cell setValue calls must be eliminated');
  assert.strictEqual(h.rows[1][1], 'New Name');
  assert.strictEqual(h.rows[1][2], '9647111111111');
  assert.strictEqual(h.rows[1][3], '=SUM(1,2)', 'unrelated formula-owned cell must remain untouched');
  assert.strictEqual(h.calls.setNumberFormat.length, 2, 'string fields remain explicitly formatted as text');
})();

(function nonAdjacentFieldsRemainIsolated() {
  const h = createHarness();
  const ok = h.api.updateRowByColumn('Availability', 'slot_id', 'SLOT-1', {
    phone: '9647222222222',
    reserved_until: '2026-12-04T10:30'
  });

  assert.strictEqual(ok, true);
  assert.strictEqual(h.calls.setValues.length, 2, 'non-adjacent fields must use separate safe ranges');
  assert.strictEqual(h.rows[1][2], '9647222222222');
  assert.strictEqual(h.rows[1][4], '2026-12-04T10:30');
  assert.strictEqual(h.rows[1][3], '=SUM(1,2)');
  assert.strictEqual(h.formats['2:5'], '@', 'ISO-like text must retain text formatting');
})();

(function missingRowDoesNotWrite() {
  const h = createHarness();
  const ok = h.api.updateRowByColumn('Availability', 'slot_id', 'MISSING', {
    patient_name: 'Should Not Persist'
  });
  assert.strictEqual(ok, false);
  assert.strictEqual(h.calls.setValues.length, 0);
  assert.strictEqual(h.calls.setValue, 0);
})();

console.log('GoogleSheets batch row-write tests passed.');
