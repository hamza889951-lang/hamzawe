const GoogleSheets = {
  /**
   * Execution-local memo (P1-B): the Spreadsheet, the Sheet objects and the
   * header row of one Apps Script execution. Every execution starts with fresh
   * global state (see docs/performance/P1_B_EXECUTION_MEMO.md), so this lives
   * for one execution only. Nothing is persisted (no CacheService, no Script
   * Properties). Failures and empty sheets are never memoized.
   * _resetExecutionCache() starts a new "execution" for tests and probes.
   */
  _executionCache: {
    spreadsheet: null,
    sheets: Object.create(null),
    headers: Object.create(null)
  },

  _resetExecutionCache: function() {
    this._executionCache.spreadsheet = null;
    this._executionCache.sheets = Object.create(null);
    this._executionCache.headers = Object.create(null);
  },

  /**
   * Drop the memoized header row of one sheet. Call it from every function that
   * can change or shift row 1. Today that is ensureHeaders (writes row 1) and
   * deleteRowsByNumbers (may delete row 1). Every other writer is bounded to
   * data rows: the update functions reject or never reach row 1, and an append
   * to an empty sheet is safe because an empty sheet is never memoized.
   */
  _invalidateHeaders: function(sheetName) {
    delete this._executionCache.headers[sheetName];
  },

  _openSpreadsheet: function() {
    var cache = this._executionCache;
    if (cache.spreadsheet) return cache.spreadsheet;
    var sheetId = PropertiesService.getScriptProperties().getProperty('SPREADSHEET_ID');
    var spreadsheet = sheetId
      ? SpreadsheetApp.openById(sheetId)
      : SpreadsheetApp.getActiveSpreadsheet();
    if (spreadsheet) cache.spreadsheet = spreadsheet;
    return spreadsheet;
  },

  _getSheet: function(sheetName) {
    var cached = this._executionCache.sheets[sheetName];
    if (cached) return cached;
    var sheet = this._openSpreadsheet().getSheetByName(sheetName);
    if (!sheet) throw new Error('SHEET_NOT_FOUND: ' + sheetName);
    this._executionCache.sheets[sheetName] = sheet;
    return sheet;
  },

  getOrCreateSheet: function(sheetName, headers) {
    var cached = this._executionCache.sheets[sheetName];
    if (cached) return cached;

    var spreadsheet = this._openSpreadsheet();
    var sheet = spreadsheet.getSheetByName(sheetName);
    if (sheet) {
      this._executionCache.sheets[sheetName] = sheet;
      return sheet;
    }

    sheet = spreadsheet.insertSheet(sheetName);
    if (headers && headers.length > 0) {
      sheet.getRange(1, 1, 1, headers.length).setValues([headers]);
    }
    this._executionCache.sheets[sheetName] = sheet;
    return sheet;
  },

  /**
   * Ensure an archive sheet contains every source header while preserving
   * existing archive-only columns. New source columns are appended at the
   * end so historical snapshots remain column-compatible and lossless.
   */
  ensureHeaders: function(sheetName, requiredHeaders) {
    if (!requiredHeaders || requiredHeaders.length === 0) {
      return this.getHeaders(sheetName);
    }

    this._invalidateHeaders(sheetName);
    var spreadsheet = this._openSpreadsheet();
    var sheet = spreadsheet.getSheetByName(sheetName);
    if (!sheet) {
      this.getOrCreateSheet(sheetName, requiredHeaders);
      return requiredHeaders.slice();
    }

    var values = sheet.getDataRange().getValues();
    var existing = values.length ? values[0].slice() : [];
    var merged = existing.slice();

    for (var i = 0; i < requiredHeaders.length; i++) {
      var header = requiredHeaders[i];
      if (merged.indexOf(header) === -1) merged.push(header);
    }

    if (merged.length > sheet.getMaxColumns()) {
      sheet.insertColumnsAfter(sheet.getMaxColumns(), merged.length - sheet.getMaxColumns());
    }

    var changed = merged.length !== existing.length;
    if (!changed) {
      for (var j = 0; j < merged.length; j++) {
        if (merged[j] !== existing[j]) {
          changed = true;
          break;
        }
      }
    }

    if (changed) {
      sheet.getRange(1, 1, 1, merged.length).setValues([merged]);
      this._invalidateHeaders(sheetName);
    }

    return merged;
  },

  _rowToObject: function(headers, row, rowNumber) {
    var obj = { _rowNumber: rowNumber };
    headers.forEach(function(h, i) { obj[h] = row[i]; });
    return obj;
  },

  /** Return true when a sheet contains at least one data row. */
  hasDataRows: function(sheetName) {
    var sheet = this._getSheet(sheetName);
    return sheet.getLastRow() >= 2;
  },

  /**
   * Read one fresh row without loading the entire sheet data range.
   * This is intentionally a point-read path for atomic/fresh-read callers.
   */
  findRowByColumn: function(sheetName, columnName, value) {
    var sheet = this._getSheet(sheetName);
    var lastRow = sheet.getLastRow();
    var lastColumn = sheet.getLastColumn();
    if (lastRow < 2 || lastColumn < 1) return null;

    var headers = sheet.getRange(1, 1, 1, lastColumn).getValues()[0];
    var columnIndex = headers.indexOf(columnName);
    if (columnIndex === -1) throw new Error('COLUMN_NOT_FOUND: ' + columnName);

    var rowNumber = this._findRowNumberByColumnValue(
      sheet, columnIndex + 1, lastRow, value
    );
    if (rowNumber === null) return null;

    var rowValues = sheet.getRange(rowNumber, 1, 1, lastColumn).getValues()[0];
    return this._rowToObject(headers, rowValues, rowNumber);
  },

  /**
   * Locate a row by an exact key match. TextFinder performs the search inside
   * Sheets instead of transferring the entire key column to Apps Script on
   * every atomic update. Keep strict value semantics for non-string keys,
   * which use the original typed scan.
   */
  _findRowNumberByColumnValue: function(sheet, columnNumber, lastRow, value) {
    var keyRange = sheet.getRange(2, columnNumber, lastRow - 1, 1);
    if (typeof value === 'string' && typeof keyRange.createTextFinder === 'function') {
      var match = keyRange.createTextFinder(value)
        .matchEntireCell(true)
        .matchCase(true)
        .matchFormulaText(false)
        .useRegularExpression(false)
        .findNext();
      return match ? match.getRow() : null;
    }

    // Retain compatibility with lightweight infrastructure mocks and any
    // alternate Spreadsheet adapter that does not implement TextFinder.
    var values = keyRange.getValues();
    for (var i = 0; i < values.length; i++) {
      if (values[i][0] === value) return i + 2;
    }
    return null;
  },


  /**
   * Bounded exact-value search executed inside Sheets with TextFinder.
   * Reads only matching rows into Apps Script; never transfers the searched
   * key column or the full data range. A window and match cap keep Scheduler
   * work predictable. TextFinder is required on this operational path.
   *
   * @returns {{rows: Object[], lastRow: number, windowEndRow: number, truncated: boolean}}
   */
  findRowsByColumnValueWindow: function(sheetName, columnName, value, startRow, windowSize, maxMatches) {
    var sheet = this._getSheet(sheetName);
    var lastRow = sheet.getLastRow();
    var first = Math.max(2, Number(startRow) || 2);
    var size = Math.max(1, Number(windowSize) || 1);
    var limit = Math.max(1, Number(maxMatches) || 1);
    if (lastRow < 2 || first > lastRow) {
      return { rows: [], lastRow: lastRow, windowEndRow: lastRow, truncated: false };
    }

    var lastColumn = sheet.getLastColumn();
    var headers = sheet.getRange(1, 1, 1, lastColumn).getValues()[0];
    var columnIndex = headers.indexOf(columnName);
    if (columnIndex === -1) throw new Error('COLUMN_NOT_FOUND: ' + columnName);

    var endRow = Math.min(lastRow, first + size - 1);
    var keyRange = sheet.getRange(first, columnIndex + 1, endRow - first + 1, 1);
    if (typeof keyRange.createTextFinder !== 'function') {
      throw new Error('TEXT_FINDER_UNAVAILABLE: bounded sheet search requires TextFinder');
    }

    var finder = keyRange.createTextFinder(String(value))
      .matchEntireCell(true)
      .matchCase(true)
      .matchFormulaText(false)
      .useRegularExpression(false);

    var rows = [];
    var match = null;
    while (rows.length < limit && (match = finder.findNext())) {
      var rowNumber = match.getRow();
      var rowValues = sheet.getRange(rowNumber, 1, 1, lastColumn).getValues()[0];
      rows.push(this._rowToObject(headers, rowValues, rowNumber));
    }

    // One look-ahead determines whether the match cap, rather than the window
    // boundary, stopped this scan. The caller resumes after the last returned
    // row when truncated; otherwise it can safely advance past the window.
    var extraMatch = rows.length >= limit ? finder.findNext() : null;
    return {
      rows: rows,
      lastRow: lastRow,
      windowEndRow: endRow,
      truncated: !!extraMatch
    };
  },

  /** Search a whole key column inside Sheets, returning only matching rows. */
  findRowsByColumnValue: function(sheetName, columnName, value, maxMatches) {
    // Let the window helper open the sheet once and derive its current last row.
    var result = this.findRowsByColumnValueWindow(
      sheetName, columnName, value, 2, 1000000000,
      Math.max(1, Number(maxMatches) || 1)
    );
    return { rows: result.rows, truncated: result.truncated };
  },

  queryRows: function(sheetName, predicateFn) {
    var sheet = this._getSheet(sheetName);
    var data = sheet.getDataRange().getValues();
    if (data.length < 2) return [];
    var headers = data[0];
    var results = [];
    for (var i = 1; i < data.length; i++) {
      var obj = this._rowToObject(headers, data[i], i + 1);
      if (predicateFn(obj)) results.push(obj);
    }
    return results;
  },

  getAllRows: function(sheetName) {
    return this.queryRows(sheetName, function() { return true; });
  },

  /**
   * Write one named column for explicit physical row numbers.
   * Only consecutive rows are grouped; no unrelated columns or rows are
   * included in a write range. The caller owns synchronization/revalidation.
   */
  updateColumnValuesByRowNumbers: function(sheetName, columnName, rowNumbers, value) {
    if (!rowNumbers || rowNumbers.length === 0) return { updated: 0 };
    var sheet = this._getSheet(sheetName);
    var lastRow = sheet.getLastRow();
    var lastColumn = sheet.getLastColumn();
    var headers = sheet.getRange(1, 1, 1, lastColumn).getValues()[0];
    var columnIndex = headers.indexOf(columnName);
    if (columnIndex < 0) throw new Error('COLUMN_NOT_FOUND: ' + columnName);

    var sorted = rowNumbers.slice().sort(function(a, b) { return a - b; });
    for (var i = 0; i < sorted.length; i++) {
      if (!Number.isInteger(sorted[i]) || sorted[i] < 2 || sorted[i] > lastRow) {
        throw new Error('INVALID_ROW_NUMBER: ' + sorted[i]);
      }
      if (i > 0 && sorted[i] === sorted[i - 1]) {
        throw new Error('DUPLICATE_ROW_NUMBER: ' + sorted[i]);
      }
    }

    var writes = 0;
    var start = 0;
    while (start < sorted.length) {
      var end = start + 1;
      while (end < sorted.length && sorted[end] === sorted[end - 1] + 1) end++;
      var count = end - start;
      var values = [];
      for (var j = 0; j < count; j++) values.push([value]);
      sheet.getRange(sorted[start], columnIndex + 1, count, 1).setValues(values);
      writes++;
      start = end;
    }
    return { updated: sorted.length, writes: writes };
  },

  /**
   * Update the same named fields on explicit physical rows. The caller must
   * hold the script-wide lock and must have freshly revalidated every row.
   * Consecutive rows and consecutive columns are grouped; unrelated cells
   * are never included in a write range.
   */
  updateRowsFieldsByRowNumbers: function(sheetName, rowNumbers, fields) {
    if (!rowNumbers || rowNumbers.length === 0) return { updated: 0, writes: 0 };
    var keys = Object.keys(fields || {});
    if (!keys.length) return { updated: 0, writes: 0 };
    var sheet = this._getSheet(sheetName);
    var lastRow = sheet.getLastRow();
    var lastColumn = sheet.getLastColumn();
    var headers = sheet.getRange(1, 1, 1, lastColumn).getValues()[0];
    var updates = [];
    keys.forEach(function(key) {
      var index = headers.indexOf(key);
      if (index < 0) throw new Error('COLUMN_NOT_FOUND: ' + key);
      updates.push({ column: index + 1, value: fields[key] });
    });
    updates.sort(function(a, b) { return a.column - b.column; });
    var sorted = rowNumbers.slice().sort(function(a, b) { return a - b; });
    for (var i = 0; i < sorted.length; i++) {
      if (!Number.isInteger(sorted[i]) || sorted[i] < 2 || sorted[i] > lastRow) {
        throw new Error('INVALID_ROW_NUMBER: ' + sorted[i]);
      }
      if (i > 0 && sorted[i] === sorted[i - 1]) {
        throw new Error('DUPLICATE_ROW_NUMBER: ' + sorted[i]);
      }
    }
    var writes = 0;
    // A row is complete only after every requested column range for its
    // contiguous row group has completed successfully.
    var completedRows = 0;
    var rowStart = 0;
    while (rowStart < sorted.length) {
      var rowEnd = rowStart + 1;
      while (rowEnd < sorted.length && sorted[rowEnd] === sorted[rowEnd - 1] + 1) rowEnd++;
      var rowCount = rowEnd - rowStart;
      var colStart = 0;
      while (colStart < updates.length) {
        var colEnd = colStart + 1;
        while (colEnd < updates.length && updates[colEnd].column === updates[colEnd - 1].column + 1) colEnd++;
        var run = updates.slice(colStart, colEnd);
        var values = [];
        for (var r = 0; r < rowCount; r++) {
          values.push(run.map(function(update) { return update.value; }));
        }
        try {
          for (var c = 0; c < run.length; c++) {
            if (typeof run[c].value === 'string') {
              sheet.getRange(sorted[rowStart], run[c].column, rowCount, 1).setNumberFormat('@');
            }
          }
          sheet.getRange(sorted[rowStart], run[0].column, rowCount, run.length).setValues(values);
          writes++;
        } catch (error) {
          var partial = new Error('BATCH_ROW_WRITE_FAILED: ' + error.message);
          partial.code = 'BATCH_ROW_WRITE_FAILED';
          partial.details = {
            completedWrites: writes,
            // Excludes the failed range: a thrown setValues does not prove
            // whether any of its cells changed.
            completedRows: completedRows,
            failedRange: {
              startRow: sorted[rowStart],
              rowCount: rowCount,
              startColumn: run[0].column,
              columnCount: run.length
            },
            message: error.message
          };
          throw partial;
        }
        colStart = colEnd;
      }
      completedRows += rowCount;
      rowStart = rowEnd;
    }
    return { updated: sorted.length, writes: writes, completedRows: completedRows };
  },

  /**
   * Update one fresh row located by a point lookup rather than rereading the
   * entire sheet. First-match semantics are preserved.
   */
  updateRowByColumn: function(sheetName, columnName, value, fields) {
    var sheet = this._getSheet(sheetName);
    var lastRow = sheet.getLastRow();
    var lastColumn = sheet.getLastColumn();
    if (lastRow < 2 || lastColumn < 1) return false;

    var headers = sheet.getRange(1, 1, 1, lastColumn).getValues()[0];
    var columnIndex = headers.indexOf(columnName);
    if (columnIndex === -1) throw new Error('COLUMN_NOT_FOUND: ' + columnName);

    var rowNumber = this._findRowNumberByColumnValue(
      sheet, columnIndex + 1, lastRow, value
    );
    if (rowNumber === null) return false;

    // Resolve the requested columns once, then write only contiguous runs.
    // A whole-row write is deliberately avoided: unrelated cells may contain
    // formulas or values owned by another operation.
    var updates = [];
    Object.keys(fields).forEach(function(key) {
      var fieldColIndex = headers.indexOf(key);
      if (fieldColIndex !== -1) {
        updates.push({ column: fieldColIndex + 1, value: fields[key] });
      }
    });

    updates.sort(function(a, b) { return a.column - b.column; });

    var start = 0;
    while (start < updates.length) {
      var end = start + 1;
      while (end < updates.length &&
             updates[end].column === updates[end - 1].column + 1) {
        end++;
      }

      var run = updates.slice(start, end);
      var values = run.map(function(update) { return update.value; });

      // Keep ISO-like strings as literal text without touching formats in
      // unrelated cells. Formatting is applied before the single run write.
      for (var i = 0; i < run.length; i++) {
        if (typeof run[i].value === 'string') {
          sheet.getRange(rowNumber, run[i].column).setNumberFormat('@');
        }
      }

      sheet.getRange(rowNumber, run[0].column, 1, run.length).setValues([values]);
      start = end;
    }

    return true;
  },

  /**
   * Update only named fields in the first data row of a single-row settings
   * sheet. Requires every requested column to exist; never changes headers
   * or unrelated cells. Caller must hold the script-wide lock.
   */
  updateFirstDataRowFields: function(sheetName, fields) {
    var sheet = this._getSheet(sheetName);
    var lastRow = sheet.getLastRow();
    var lastColumn = sheet.getLastColumn();
    if (lastRow < 2 || lastColumn < 1) throw new Error('SETTINGS_NOT_CONFIGURED');
    var headers = sheet.getRange(1, 1, 1, lastColumn).getValues()[0];
    var keys = Object.keys(fields || {});
    if (!keys.length) return { updated: 0 };
    var rowRange = sheet.getRange(2, 1, 1, lastColumn);
    var values = rowRange.getValues()[0];
    var formulas = typeof rowRange.getFormulas === 'function' ? rowRange.getFormulas()[0] : [];
    // Preserve formulas in unrelated Settings cells while preparing a single
    // row write, so a failure cannot leave only some schedule cells updated.
    for (var f = 0; f < formulas.length; f++) {
      if (formulas[f]) values[f] = formulas[f];
    }
    var indexes = [];
    for (var i = 0; i < keys.length; i++) {
      var index = headers.indexOf(keys[i]);
      if (index < 0) throw new Error('SETTINGS_COLUMN_NOT_FOUND: ' + keys[i]);
      indexes.push(index);
      values[index] = fields[keys[i]];
    }
    // Keep only the intended schedule cells as literal text. Formatting is
    // set before the one-row write; unrelated cells retain their formats.
    for (var j = 0; j < keys.length; j++) {
      if (typeof fields[keys[j]] === 'string') sheet.getRange(2, indexes[j] + 1).setNumberFormat('@');
    }
    rowRange.setValues([values]);
    return { updated: keys.length };
  },

  /**
   * Read only the header row (row 1). The result matches
   * sheet.getDataRange().getValues()[0] without transferring any data row.
   * An empty sheet keeps the historical result [''] because getDataRange() of
   * an empty sheet is the single cell A1 (a zero-width getRange would throw).
   * An adapter without getLastColumn keeps the original full-range path.
   */
  _readHeaderInfo: function(sheet) {
    if (typeof sheet.getLastColumn !== 'function') {
      return { headers: sheet.getDataRange().getValues()[0], memoizable: false };
    }
    var lastColumn = sheet.getLastColumn();
    if (!(lastColumn >= 1)) return { headers: [''], memoizable: false };
    return { headers: sheet.getRange(1, 1, 1, lastColumn).getValues()[0], memoizable: true };
  },

  _readHeaderRow: function(sheet) {
    return this._readHeaderInfo(sheet).headers;
  },

  /**
   * Header row of a sheet, memoized for the current execution. Callers must
   * not mutate the returned array (getHeaders returns a copy). An empty sheet
   * or an adapter without getLastColumn is never memoized.
   */
  _getHeaders: function(sheetName, sheet) {
    var memo = this._executionCache.headers;
    if (memo[sheetName]) return memo[sheetName];
    var info = this._readHeaderInfo(sheet);
    if (info.memoizable) memo[sheetName] = info.headers;
    return info.headers;
  },

  /** 1 -> A, 26 -> Z, 27 -> AA, 702 -> ZZ, 703 -> AAA. */
  _columnLetter: function(columnNumber) {
    var n = columnNumber;
    var letters = '';
    while (n > 0) {
      var remainder = (n - 1) % 26;
      letters = String.fromCharCode(65 + remainder) + letters;
      n = Math.floor((n - 1) / 26);
    }
    return letters;
  },

  /**
   * Mark every string cell of one row as plain text so ISO-like strings stay
   * strings. Contiguous string cells are grouped and sent to Sheets as ONE
   * RangeList call instead of two service calls per cell. Must run before
   * setValues. An adapter without getRangeList (lightweight mocks), or a
   * RangeList failure, falls back to the original per-cell path, which ends in
   * the same sheet state; a failure of that path is not swallowed.
   */
  _setTextFormatForStringCells: function(sheet, rowNumber, rowValues) {
    var columns = [];
    for (var i = 0; i < rowValues.length; i++) {
      if (typeof rowValues[i] === 'string') columns.push(i + 1);
    }
    if (columns.length === 0) return;

    if (typeof sheet.getRangeList === 'function') {
      var a1Notations = [];
      var start = 0;
      while (start < columns.length) {
        var end = start;
        while (end + 1 < columns.length && columns[end + 1] === columns[end] + 1) end++;
        var first = this._columnLetter(columns[start]) + rowNumber;
        a1Notations.push(
          end === start ? first : first + ':' + this._columnLetter(columns[end]) + rowNumber
        );
        start = end + 1;
      }
      try {
        sheet.getRangeList(a1Notations).setNumberFormat('@');
        return;
      } catch (error) {
        // Fall through: re-applying the text format cell by cell is idempotent.
      }
    }

    for (var c = 0; c < columns.length; c++) {
      sheet.getRange(rowNumber, columns[c]).setNumberFormat('@');
    }
  },

  appendRow: function(sheetName, rowObject) {
    var sheet = this._getSheet(sheetName);
    var headers = this._getHeaders(sheetName, sheet);

    var row = headers.map(function(header) {
      return rowObject.hasOwnProperty(header)
        ? rowObject[header]
        : '';
    });

    var nextRow = sheet.getLastRow() + 1;

    // Set text format before writing so ISO-like string values remain strings.
    this._setTextFormatForStringCells(sheet, nextRow, row);

    sheet
      .getRange(nextRow, 1, 1, row.length)
      .setValues([row]);
  }
};

GoogleSheets.updateBatch = function(sheetName, updates) {
  if (!updates || updates.length === 0) return Result.ok({ updated: 0 });

  var sheet = GoogleSheets._getSheet(sheetName);
  var data = sheet.getDataRange().getValues();
  var headers = data[0];

  var rowsToUpdate = [];
  var rowIndices = [];

  for (var u = 0; u < updates.length; u++) {
    var update = updates[u];
    var colIndex = headers.indexOf(update.columnName);
    if (colIndex === -1) continue;
    for (var i = 1; i < data.length; i++) {
      if (data[i][colIndex] === update.value) {
        var row = data[i].slice();
        Object.keys(update.fields).forEach(function(key) {
          var fieldColIndex = headers.indexOf(key);
          if (fieldColIndex !== -1) {
            row[fieldColIndex] = update.fields[key];
          }
        });
        rowsToUpdate.push(row);
        rowIndices.push(i);
        break;
      }
    }
  }

  if (rowsToUpdate.length === 0) return Result.ok({ updated: 0 });

  for (var j = 0; j < rowsToUpdate.length; j++) {
    sheet.getRange(rowIndices[j] + 1, 1, 1, rowsToUpdate[j].length).setValues([rowsToUpdate[j]]);
  }

  return Result.ok({ updated: rowsToUpdate.length });
};

GoogleSheets.getHeaders = function(sheetName) {
  var sheet = GoogleSheets._getSheet(sheetName);
  return GoogleSheets._getHeaders(sheetName, sheet).slice();
};

GoogleSheets.appendRows = function(sheetName, rows) {
  var sheet = GoogleSheets._getSheet(sheetName);
  if (!rows || rows.length === 0) return Result.ok({ inserted: 0 });

  var lastRow = sheet.getLastRow();
  sheet.getRange(lastRow + 1, 1, rows.length, rows[0].length).setValues(rows);

  return Result.ok({ inserted: rows.length });
};

GoogleSheets.deleteRowsByNumbers = function(sheetName, rowNumbers) {
  GoogleSheets._invalidateHeaders(sheetName);
  var sheet = GoogleSheets._getSheet(sheetName);
  if (!rowNumbers || rowNumbers.length === 0) return Result.ok({ deleted: 0 });

  var sorted = rowNumbers.slice().sort(function(a, b) { return a - b; });

  var ranges = [];
  var i = 0;
  while (i < sorted.length) {
    var start = sorted[i];
    var count = 1;
    while (i + 1 < sorted.length && sorted[i + 1] === start + count) {
      count++;
      i++;
    }
    ranges.push({ start: start, count: count });
    i++;
  }

  for (var r = ranges.length - 1; r >= 0; r--) {
    sheet.deleteRows(ranges[r].start, ranges[r].count);
  }

  return Result.ok({ deleted: sorted.length });
};
