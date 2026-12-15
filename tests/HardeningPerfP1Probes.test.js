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
