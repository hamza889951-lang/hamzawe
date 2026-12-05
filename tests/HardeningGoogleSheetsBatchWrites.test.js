'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const source = fs.readFileSync(
  path.join(__dirname, '..', 'Infrastructure', 'GoogleSheets.js'),
  'utf8'
);

function createHarness(options) {
  options = options || {};
  const rows = [
    ['slot_id', 'patient_name', 'phone', 'formula_owned', 'reserved_until'],
    ['SLOT-1', 'Old Name', '9647000000000', '=SUM(1,2)', '']
  ];
  const formats = {};
  const calls = { setValues: [], setValue: 0, setNumberFormat: [], setValuesAttempt: 0 };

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
        calls.setValuesAttempt++;
        calls.setValues.push({ row: row, col: col, rows: values.length, columns: values[0].length });
        const shouldFail = options.failSetValuesAt === calls.setValuesAttempt;
        if (shouldFail && !options.mutateFailedRangeBeforeThrow) {
          throw new Error('injected setValues failure');
        }
        for (let r = 0; r < values.length; r++) {
          for (let c = 0; c < values[r].length; c++) {
            rows[row + r - 1][col + c - 1] = values[r][c];
          }
        }
        if (shouldFail) throw new Error('injected post-mutation setValues failure');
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


(function columnWritesBatchOnlyTargetedPhysicalRows() {
  const h = createHarness();
  h.rows.push(['SLOT-2', 'Name 2', '9647000000002', '=SUM(2,3)', '']);
  h.rows.push(['SLOT-3', 'Name 3', '9647000000003', '=SUM(3,4)', '']);
  h.rows.push(['SLOT-4', 'Name 4', '9647000000004', '=SUM(4,5)', '']);

  const result = h.api.updateColumnValuesByRowNumbers('Availability', 'phone', [2, 3, 5], 'EXPIRED');
  assert.deepStrictEqual(JSON.parse(JSON.stringify(result)), { updated: 3, writes: 2 });
  assert.strictEqual(h.calls.setValues.length, 2, 'adjacent physical rows share one column write');
  assert.deepStrictEqual(h.calls.setValues.map(x => [x.row, x.col, x.rows, x.columns]), [[2, 3, 2, 1], [5, 3, 1, 1]]);
  assert.strictEqual(h.rows[1][2], 'EXPIRED');
  assert.strictEqual(h.rows[2][2], 'EXPIRED');
  assert.strictEqual(h.rows[4][2], 'EXPIRED');
  assert.strictEqual(h.rows[1][1], 'Old Name', 'non-target columns remain unchanged');
  assert.strictEqual(h.rows[1][3], '=SUM(1,2)', 'formula-owned column remains unchanged');
})();

(function columnWritesRejectInvalidAndDuplicateRowsBeforeWriting() {
  [ [2, 2], [1], [2.5], [99], ['2'] ].forEach(function(rowNumbers) {
    const h = createHarness();
    assert.throws(function() {
      h.api.updateColumnValuesByRowNumbers('Availability', 'phone', rowNumbers, 'X');
    });
    assert.strictEqual(h.calls.setValues.length, 0, 'invalid row batch must fail before any write');
  });
})();

(function columnWritesRejectMissingColumnBeforeWriting() {
  const h = createHarness();
  assert.throws(function() {
    h.api.updateColumnValuesByRowNumbers('Availability', 'missing_column', [2], 'X');
  }, /COLUMN_NOT_FOUND/);
  assert.strictEqual(h.calls.setValues.length, 0);
})();


(function multiRangeFailureReportsCompletedAndFailedRanges() {
  const h = createHarness({ failSetValuesAt: 2 });
  h.rows.push(['SLOT-2', 'Name 2', '9647000000002', '=SUM(2,3)', '']);
  const fields = { phone: '9647999999999', reserved_until: '2026-12-05T10:00' };
  assert.throws(function() {
    h.api.updateRowsFieldsByRowNumbers('Availability', [2, 3], fields);
  }, function(error) {
    assert.strictEqual(error.code, 'BATCH_ROW_WRITE_FAILED');
    assert.strictEqual(error.details.completedWrites, 1);
    assert.deepStrictEqual(JSON.parse(JSON.stringify(error.details.failedRange)), {
      startRow: 2, rowCount: 2, startColumn: 5, columnCount: 1
    });
    return true;
  });
  assert.strictEqual(h.rows[1][2], '9647999999999', 'the first completed range remains persisted');
  assert.strictEqual(h.rows[2][2], '9647999999999', 'all rows in the completed range remain persisted');
  assert.strictEqual(h.rows[1][4], '', 'failed range values remain unchanged');
  assert.strictEqual(h.rows[2][4], '', 'failed range values remain unchanged');
})();

(function nonContiguousPhysicalRowsNeverExpandIntoUntargetedRows() {
  const h = createHarness();
  h.rows.push(
    ['SLOT-2', 'Keep Row 3', '9647000000002', '=SUM(2,3)', 'keep-3'],
    ['SLOT-3', 'Old Row 4', '9647000000003', '=SUM(3,4)', 'keep-4']
  );
  const result = h.api.updateRowsFieldsByRowNumbers('Availability', [2, 4], {
    patient_name: 'Updated',
    phone: '9647999999999'
  });
  assert.deepStrictEqual(JSON.parse(JSON.stringify(result)), { updated: 2, writes: 2, completedRows: 2 });
  assert.strictEqual(h.calls.setValues.length, 2, 'non-contiguous rows must use two exact physical ranges');
  assert.deepStrictEqual(h.calls.setValues.map(x => [x.row, x.rows, x.col, x.columns]), [
    [2, 1, 2, 2],
    [4, 1, 2, 2]
  ]);
  assert.strictEqual(h.rows[1][1], 'Updated');
  assert.strictEqual(h.rows[3][1], 'Updated');
  assert.strictEqual(h.rows[2][1], 'Keep Row 3', 'untargeted physical row 3 must remain unchanged');
  assert.strictEqual(h.rows[2][2], '9647000000002');
  assert.strictEqual(h.rows[1][3], '=SUM(1,2)', 'formula-owned cell remains untouched');
  assert.strictEqual(h.rows[3][3], '=SUM(3,4)', 'formula-owned cell remains untouched on row 4');
  assert.strictEqual(h.rows[2][4], 'keep-3');
  assert.strictEqual(h.rows[3][4], 'keep-4');
})();


(function partialFailureCountsOnlyFullyCompletedRowsWithinTheFailingStage() {
  const h = createHarness({ failSetValuesAt: 3 });
  h.rows.push(
    ['SLOT-2', 'Old 2', '9647000000002', '=SUM(2,3)', ''],
    ['SLOT-3', 'Old 3', '9647000000003', '=SUM(3,4)', ''],
    ['SLOT-4', 'Old 4', '9647000000004', '=SUM(4,5)', ''],
    ['SLOT-5', 'Old 5', '9647000000005', '=SUM(5,6)', ''],
    ['SLOT-6', 'Old 6', '9647000000006', '=SUM(6,7)', '']
  );

  assert.throws(function() {
    h.api.updateRowsFieldsByRowNumbers('Availability', [2, 4, 6], {
      patient_name: 'Updated',
      phone: '9647999999999'
    });
  }, function(error) {
    assert.strictEqual(error.code, 'BATCH_ROW_WRITE_FAILED');
    assert.strictEqual(error.details.completedWrites, 2);
    assert.strictEqual(error.details.completedRows, 2);
    assert.deepStrictEqual(JSON.parse(JSON.stringify(error.details.failedRange)), {
      startRow: 6, rowCount: 1, startColumn: 2, columnCount: 2
    });
    return true;
  });

  // Earlier physical ranges persisted; the failed third range did not.
  assert.strictEqual(h.rows[1][1], 'Updated');
  assert.strictEqual(h.rows[3][1], 'Updated');
  assert.strictEqual(h.rows[5][1], 'Old 5');
  assert.strictEqual(h.rows[5][2], '9647000000006');
})();

(function partialColumnCompletionDoesNotCountRowsAsComplete() {
  const h = createHarness({ failSetValuesAt: 2 });
  h.rows.push(['SLOT-2', 'Old 2', '9647000000002', '=SUM(2,3)', '']);
  assert.throws(function() {
    h.api.updateRowsFieldsByRowNumbers('Availability', [2, 3], {
      patient_name: 'Updated',
      reserved_until: '2026-12-05T10:00'
    });
  }, function(error) {
    assert.strictEqual(error.details.completedWrites, 1);
    assert.strictEqual(error.details.completedRows, 0,
      'rows with only a subset of requested field ranges are not complete');
    assert.deepStrictEqual(JSON.parse(JSON.stringify(error.details.failedRange)), {
      startRow: 2, rowCount: 2, startColumn: 5, columnCount: 1
    });
    return true;
  });
  assert.strictEqual(h.rows[1][1], 'Updated', 'the first field range may have persisted');
  assert.strictEqual(h.rows[1][4], '', 'the failed field range remains unchanged in this mock');
})();


(function failedRangeMayHavePersistedButIsNeverReportedAsCompleted() {
  const h = createHarness({ failSetValuesAt: 3, mutateFailedRangeBeforeThrow: true });
  h.rows.push(
    ['SLOT-2', 'Old 2', '9647000000002', '=SUM(2,3)', ''],
    ['SLOT-3', 'Old 3', '9647000000003', '=SUM(3,4)', ''],
    ['SLOT-4', 'Old 4', '9647000000004', '=SUM(4,5)', ''],
    ['SLOT-5', 'Old 5', '9647000000005', '=SUM(5,6)', ''],
    ['SLOT-6', 'Old 6', '9647000000006', '=SUM(6,7)', '']
  );

  assert.throws(function() {
    h.api.updateRowsFieldsByRowNumbers('Availability', [2, 4, 6], {
      patient_name: 'Updated',
      phone: '9647999999999'
    });
  }, function(error) {
    assert.strictEqual(error.details.completedWrites, 2);
    assert.strictEqual(error.details.completedRows, 2,
      'the throwing range is excluded even if the mock persisted its values');
    assert.deepStrictEqual(JSON.parse(JSON.stringify(error.details.failedRange)), {
      startRow: 6, rowCount: 1, startColumn: 2, columnCount: 2
    });
    return true;
  });

  assert.strictEqual(h.rows[5][1], 'Updated',
    'the failed range can have changed despite throwing');
  assert.strictEqual(h.rows[5][2], '9647999999999');
})();
\nconsole.log('GoogleSheets batch row-write tests passed.');
