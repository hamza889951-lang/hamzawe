const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const source = fs.readFileSync(path.join(__dirname, '..', 'diagnostics', 'PerfProbes.js'), 'utf8');
const context = { Date: Date, console: console };
vm.runInNewContext(source, context, { filename: 'diagnostics/PerfProbes.js' });

const tests = [];
function test(name, fn) { tests.push({ name: name, fn: fn }); }

test('synthetic self-test proves independent invocation counters and restoration', function() {
  const result = context.PERF_PROBE_SELF_TEST();
  assert.strictEqual(result.ok, true);
  assert.strictEqual(result.firstExecutionCalls, 8);
  assert.strictEqual(result.secondExecutionCalls, 2);
  assert.strictEqual(result.stateIsolated, true);
  assert.strictEqual(result.wrappersRestored, true);
  assert.strictEqual(result.noPersistence, true);
});

test('summary computes contract percentiles and mean operation counts', function() {
  const samples = [];
  for (let i = 1; i <= 30; i++) {
    samples.push({
      contract: 'HAMZAWE_PERF_B0_R3',
      durationMs: i * 10,
      counts: { SpreadsheetApp: 2, Sheet: 3 },
      metadata: { scenario: 'S5', channel: 'Queue', coldWarm: 'warm' }
    });
  }
  const summary = context.PerfProbes.summarize(samples);
  assert.strictEqual(summary.n, 30);
  assert.strictEqual(summary.durationMs.P50, 150);
  assert.strictEqual(summary.durationMs.P90, 270);
  assert.strictEqual(summary.durationMs.P95, 290);
  assert.strictEqual(summary.durationMs.Max, 300);
  assert.strictEqual(summary.averageCallsByGroup.SpreadsheetApp, 2);
  assert.strictEqual(summary.averageCallsByGroup.Sheet, 3);
  assert.strictEqual(summary.allSamplesSameScenario, true);
});

test('metadata rejects unknown scenario/channel/state', function() {
  const runtime = makeRuntime();
  assert.throws(function() {
    context.PerfProbes._measureWithRuntime(runtime,
      { scenario: 'S7', channel: 'Queue', coldWarm: 'warm' }, function() {});
  }, /PERF_PROBE_INVALID_SCENARIO/);
  assert.throws(function() {
    context.PerfProbes._measureWithRuntime(runtime,
      { scenario: 'S5', channel: 'Email', coldWarm: 'warm' }, function() {});
  }, /PERF_PROBE_INVALID_CHANNEL/);
  assert.throws(function() {
    context.PerfProbes._measureWithRuntime(runtime,
      { scenario: 'S5', channel: 'Queue', coldWarm: 'unknown' }, function() {});
  }, /PERF_PROBE_INVALID_COLD_WARM/);
});

test('callback exceptions return sanitized status and restore wrappers', function() {
  const runtime = makeRuntime();
  const originalOpenById = runtime.SpreadsheetApp.openById;
  const sample = context.PerfProbes._measureWithRuntime(runtime,
    { scenario: 'S5', channel: 'Queue', coldWarm: 'warm' },
    function() { runtime.SpreadsheetApp.openById('synthetic').getSheetByName('Availability'); throw new Error('patient PII must not appear'); });
  assert.strictEqual(sample.status, 'THREW');
  assert.strictEqual(sample.errorName, 'Error');
  assert.strictEqual(JSON.stringify(sample).indexOf('patient PII'), -1);
  assert.strictEqual(runtime.SpreadsheetApp.openById, originalOpenById);
});

test('sample summary rejects invalid or empty input', function() {
  assert.throws(function() { context.PerfProbes.summarize([]); }, /PERF_PROBE_SAMPLES_REQUIRED/);
  assert.throws(function() {
    context.PerfProbes.summarize([{ contract: 'other', durationMs: 1, counts: {} }]);
  }, /PERF_PROBE_INVALID_SAMPLE/);
});

function makeRuntime() {
  const clock = { now: function() { return new Date(Date.now()); } };
  const range = {
    getValues: function() { return [[1]]; },
    setValues: function() {},
    setNumberFormat: function() {}
  };
  const rangeList = { setNumberFormat: function() {} };
  const sheet = {
    getDataRange: function() { return range; },
    getRange: function() { return range; },
    getRangeList: function() { return rangeList; },
    getLastRow: function() { return 2; },
    getLastColumn: function() { return 1; }
  };
  const spreadsheet = { getSheetByName: function() { return sheet; } };
  const properties = {
    getProperty: function() { return 'id'; },
    getProperties: function() { return {}; },
    setProperty: function() {}
  };
  const lock = { waitLock: function() {}, releaseLock: function() {} };
  return {
    Clock: clock,
    PropertiesService: { getScriptProperties: function() { return properties; } },
    SpreadsheetApp: { openById: function() { return spreadsheet; } },
    LockService: { getScriptLock: function() { return lock; } }
  };
}


test('single pre-P1 entrypoint simulates Apps Script inventory without side effects', function() {
  const mutations = { sheet: 0, properties: 0, triggers: 0, deployment: 0 };
  const sheet = {
    getLastRow: function() { return 12; },
    getLastColumn: function() { return 8; },
    getDataRange: function() { return { getValues: function() { return [['header']]; } }; },
    getRange: function() { return { getValues: function() { return [['header']]; }, setValue: function() { mutations.sheet++; } }; },
    appendRow: function() { mutations.sheet++; }
  };
  const names = {
    Availability: sheet,
    SYSTEM_LOG: sheet,
    Settings: sheet,
    ATTENDANCE_AUDIT: sheet
  };
  const spreadsheet = {
    getSheetByName: function(name) { return names[name] || null; },
    getSpreadsheetTimeZone: function() { return 'Asia/Baghdad'; }
  };
  const trigger = {
    getHandlerFunction: function() { return 'runScheduledTask'; },
    getEventType: function() { return 'CLOCK'; },
    getTriggerSource: function() { return 'CLOCK'; }
  };
  context.Clock = { now: function() { return new Date('2026-12-16T10:00:00.000Z'); } };
  context.Session = { getScriptTimeZone: function() { return 'Asia/Baghdad'; } };
  context.ScriptApp = {
    getScriptId: function() { return 'synthetic-script-id'; },
    getProjectTriggers: function() { return [trigger]; },
    deleteTrigger: function() { mutations.triggers++; },
    newTrigger: function() { mutations.triggers++; }
  };
  context.SpreadsheetApp = {
    getActiveSpreadsheet: function() { return spreadsheet; },
    openById: function() { return spreadsheet; }
  };
  context.PropertiesService = {
    getScriptProperties: function() {
      return {
        getProperties: function() { return {}; },
        setProperty: function() { mutations.properties++; }
      };
    }
  };
  context.LockService = { getScriptLock: function() { return { waitLock: function() {}, releaseLock: function() {} }; } };
  context.Logger = { log: function(line) { context.__lastDiagnosticLog = line; } };

  const report = context.PERF_PRE_P1_DIAGNOSTIC();
  assert.strictEqual(report.contract, 'HAMZAWE_PRE_P1_DIAGNOSTIC_R1');
  assert.strictEqual(report.executionEnvironment, 'APPS_SCRIPT_RUNTIME');
  assert.strictEqual(report.evidenceProvenance, 'LIVE_RUNTIME_INVENTORY_ONLY');
  assert.strictEqual(report.timezone, 'Asia/Baghdad');
  assert.strictEqual(report.spreadsheet.available, true);
  assert.strictEqual(report.spreadsheet.sheets.Availability.lastRow, 12);
  assert.strictEqual(report.spreadsheet.sheets.SYSTEM_LOG.lastColumn, 8);
  assert.strictEqual(report.spreadsheet.sheets.AttendanceAudit.found, true);
  assert.strictEqual(report.triggers.readable, true);
  assert.strictEqual(report.triggers.count, 1);
  assert.strictEqual(report.safety.readOnly, true);
  assert.strictEqual(report.safety.persisted, false);
  assert.strictEqual(report.safety.businessOperationsInvoked, false);
  assert.strictEqual(report.g0.decision, 'G0_BLOCKED');
  assert.ok(context.__lastDiagnosticLog.indexOf('HAMZAWE_PRE_P1_DIAGNOSTIC_RESULT=') === 0);
  assert.deepStrictEqual(mutations, { sheet: 0, properties: 0, triggers: 0, deployment: 0 });
});

test('GitHub simulation evidence is explicitly barred from passing the staging G0 gate', function() {
  const result = context.HAMZAWE_PRE_P1_DIAGNOSTIC.evaluate({ provenance: 'github_simulation' });
  assert.strictEqual(result.decision, 'G0_BLOCKED');
  assert.ok(result.blockers.includes('NON_STAGING_EVIDENCE_CANNOT_PASS_G0'));
  assert.strictEqual(result.p1AuthorizedByThisReport, false);
  assert.strictEqual(result.p1O, 'NOT_APPROVED');
});

test('diagnostic reports missing Apps Script inventory safely and does not throw', function() {
  context.Clock = { now: function() { return new Date('2026-12-16T10:00:00.000Z'); } };
  context.Session = { getScriptTimeZone: function() { throw new Error('unavailable'); } };
  context.ScriptApp = {
    getScriptId: function() { throw new Error('unavailable'); },
    getProjectTriggers: function() { throw new Error('unavailable'); }
  };
  context.SpreadsheetApp = { getActiveSpreadsheet: function() { throw new Error('unavailable'); } };
  context.Logger = { log: function() {} };
  const report = context.PERF_PRE_P1_DIAGNOSTIC();
  assert.strictEqual(report.timezone, 'UNKNOWN');
  assert.strictEqual(report.scriptIdAvailable, false);
  assert.strictEqual(report.spreadsheet.available, false);
  assert.strictEqual(report.triggers.readable, false);
  assert.strictEqual(report.g0.decision, 'G0_BLOCKED');
});

let passed = 0;
tests.forEach(function(entry) {
  try {
    entry.fn();
    passed++;
    process.stdout.write('PASS ' + entry.name + '\n');
  } catch (error) {
    process.stderr.write('FAIL ' + entry.name + ': ' + error.message + '\n');
    process.exitCode = 1;
  }
});
process.stdout.write('\n' + passed + '/' + tests.length + ' PerfProbes tests passed\n');
