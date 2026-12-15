/**
 * HAMZAWE B0 Performance Probes — manual diagnostics only.
 *
 * IMPORTANT:
 * - Never called by Webhook, TelegramWebhook, Scheduler, Retention, or queue entrypoints.
 * - No writes, properties, caches, triggers, logs, network calls, or patient payload capture.
 * - Counters and samples exist only in this function invocation; nothing is persisted.
 * - The callback must be a safe, explicitly selected diagnostic operation. Do not pass
 *   booking/confirmation/cancellation callbacks against live staging data.
 *
 * Contract: HAMZAWE Performance Optimization r3, §§8, 11.
 */
var PerfProbes = (function() {
  'use strict';

  var REQUIRED_GROUPS = [
    'PropertiesService', 'SpreadsheetApp', 'Spreadsheet', 'Sheet',
    'Range', 'RangeList', 'LockService', 'Lock'
  ];
  var ROOT_SERVICES = ['PropertiesService', 'SpreadsheetApp', 'LockService'];

  var METHODS = {
    PropertiesService: {
      getScriptProperties: 'Properties',
      getUserProperties: 'Properties',
      getDocumentProperties: 'Properties'
    },
    Properties: {
      getProperty: null, getProperties: null, getKeys: null,
      setProperty: null, setProperties: null,
      deleteProperty: null, deleteAllProperties: null
    },
    SpreadsheetApp: {
      openById: 'Spreadsheet',
      getActiveSpreadsheet: 'Spreadsheet',
      flush: null
    },
    Spreadsheet: {
      getSheetByName: 'Sheet',
      insertSheet: 'Sheet',
      getSheets: 'Sheets'
    },
    Sheet: {
      getDataRange: 'Range',
      getRange: 'Range',
      getRangeList: 'RangeList',
      getLastRow: null,
      getLastColumn: null,
      getMaxColumns: null,
      insertColumnsAfter: null,
      appendRow: null
    },
    Range: {
      getValues: null,
      getDisplayValues: null,
      getFormulas: null,
      getFormula: null,
      setValues: null,
      setValue: null,
      setNumberFormat: null,
      setNumberFormats: null,
      createTextFinder: 'TextFinder'
    },
    RangeList: {
      setNumberFormat: null,
      setNumberFormats: null
    },
    LockService: {
      getScriptLock: 'Lock',
      getUserLock: 'Lock',
      getDocumentLock: 'Lock'
    },
    Lock: {
      waitLock: null,
      tryLock: null,
      releaseLock: null
    },
    TextFinder: {
      findNext: null,
      findAll: null,
      matchEntireCell: null,
      matchCase: null,
      matchFormulaText: null,
      useRegularExpression: null
    }
  };

  function nowMs(runtime) {
    if (!runtime.Clock || typeof runtime.Clock.now !== 'function') {
      throw new Error('PERF_PROBE_CLOCK_UNAVAILABLE');
    }
    return runtime.Clock.now().getTime();
  }

  function isoNow(runtime) {
    return runtime.Clock.now().toISOString();
  }

  function increment(state, group, method, elapsed) {
    state.totalCalls++;
    state.counts[group] = (state.counts[group] || 0) + 1;
    var key = group + '.' + method;
    state.methods[key] = (state.methods[key] || 0) + 1;
    state.methodDurationMs[key] = (state.methodDurationMs[key] || 0) + elapsed;
  }

  function patchObject(target, group, state, undo, visited) {
    if (!target || (typeof target !== 'object' && typeof target !== 'function')) {
      throw new Error('PERF_PROBE_UNSUPPORTED_OBJECT:' + group);
    }
    if (visited.indexOf(target) !== -1) return;
    visited.push(target);
    if (state.patchedGroups.indexOf(group) === -1) state.patchedGroups.push(group);

    var definitions = METHODS[group];
    if (!definitions) return;

    Object.keys(definitions).forEach(function(method) {
      var original = target[method];
      if (typeof original !== 'function') return;

      var ownDescriptor = Object.prototype.hasOwnProperty.call(target, method)
        ? Object.getOwnPropertyDescriptor(target, method)
        : null;

      var wrapped = function() {
        var started = nowMs(state.runtime);
        var result;
        try {
          result = original.apply(this, arguments);
        } finally {
          var elapsed = Math.max(0, nowMs(state.runtime) - started);
          increment(state, group, method, elapsed);
        }

        var childGroup = definitions[method];
        if (childGroup && result && (typeof result === 'object' || typeof result === 'function')) {
          if (Array.isArray(result) && childGroup === 'Sheets') {
            result.forEach(function(child) { patchObject(child, 'Sheet', state, undo, visited); });
          } else {
            patchObject(result, childGroup, state, undo, visited);
          }
        }
        return result;
      };

      try {
        target[method] = wrapped;
        if (target[method] !== wrapped) throw new Error('READ_ONLY');
      } catch (error) {
        throw new Error('PERF_PROBE_PATCH_FAILED:' + group + '.' + method);
      }

      undo.push(function() {
        if (ownDescriptor) {
          Object.defineProperty(target, method, ownDescriptor);
        } else {
          delete target[method];
        }
      });
    });
  }

  function validateMetadata(metadata) {
    var m = metadata || {};
    var scenarios = ['S1', 'S2', 'S3', 'S4', 'S5', 'S6'];
    var channels = ['WhatsApp', 'Telegram', 'Queue'];
    var states = ['cold', 'warm'];
    if (scenarios.indexOf(m.scenario) === -1) throw new Error('PERF_PROBE_INVALID_SCENARIO');
    if (channels.indexOf(m.channel) === -1) throw new Error('PERF_PROBE_INVALID_CHANNEL');
    if (states.indexOf(m.coldWarm) === -1) throw new Error('PERF_PROBE_INVALID_COLD_WARM');
    return {
      scenario: m.scenario,
      channel: m.channel,
      coldWarm: m.coldWarm,
      version: (typeof m.version === 'string' && m.version.length <= 80) ? m.version : 'UNKNOWN',
      sha: (typeof m.sha === 'string' && /^[a-f0-9]{7,40}$/i.test(m.sha)) ? m.sha : 'UNKNOWN',
      sheetRows: (m.sheetRows && typeof m.sheetRows === 'object') ? {
        Availability: Number(m.sheetRows.Availability) || 0,
        SYSTEM_LOG: Number(m.sheetRows.SYSTEM_LOG) || 0,
        Settings: Number(m.sheetRows.Settings) || 0,
        AttendanceAudit: Number(m.sheetRows.AttendanceAudit) || 0
      } : null
    };
  }

  function measureWithRuntime(runtime, metadata, callback) {
    if (!runtime || typeof callback !== 'function') throw new Error('PERF_PROBE_INVALID_ARGUMENT');
    var safeMetadata = validateMetadata(metadata);
    var state = {
      runtime: runtime,
      totalCalls: 0,
      patchedGroups: [],
      counts: {},
      methods: {},
      methodDurationMs: {},
      startedAt: null
    };
    var undo = [];
    var visited = [];
    var missing = [];
    ROOT_SERVICES.forEach(function(group) {
      if (!runtime[group]) missing.push(group);
    });
    if (missing.length) throw new Error('PERF_PROBE_MISSING_SERVICES:' + missing.join(','));

    var startedAt;
    var operationStarted;
    var status = 'OK';
    var errorName = null;
    var instrumentationFailure = false;

    try {
      patchObject(runtime.PropertiesService, 'PropertiesService', state, undo, visited);
      patchObject(runtime.SpreadsheetApp, 'SpreadsheetApp', state, undo, visited);
      patchObject(runtime.LockService, 'LockService', state, undo, visited);
      startedAt = isoNow(runtime);
      operationStarted = nowMs(runtime);
      try {
        callback();
      } catch (error) {
        instrumentationFailure = !!(error && typeof error.message === 'string' &&
          error.message.indexOf('PERF_PROBE_PATCH_FAILED:') === 0);
        status = instrumentationFailure ? 'INSTRUMENTATION_FAILED' : 'THREW';
        errorName = error && error.name ? String(error.name).slice(0, 80) : 'Error';
      }
      var durationMs = Math.max(0, nowMs(runtime) - operationStarted);
      return {
        contract: 'HAMZAWE_PERF_B0_R3',
        status: status,
        errorName: errorName,
        metadata: safeMetadata,
        startedAt: startedAt,
        durationMs: durationMs,
        totalCalls: state.totalCalls,
        counts: state.counts,
        methods: state.methods,
        methodDurationMs: state.methodDurationMs,
        coverage: {
          requiredGroups: REQUIRED_GROUPS.slice(),
          patchedGroups: state.patchedGroups.slice(),
          persisted: false,
          complete: !instrumentationFailure
        }
      };
    } finally {
      for (var i = undo.length - 1; i >= 0; i--) {
        try { undo[i](); } catch (restoreError) {}
      }
    }
  }

  function percentile(sorted, p) {
    if (!sorted.length) return null;
    var index = Math.ceil(p * sorted.length) - 1;
    return sorted[Math.max(0, Math.min(sorted.length - 1, index))];
  }

  function summarize(samples) {
    if (!Array.isArray(samples) || samples.length === 0) {
      throw new Error('PERF_PROBE_SAMPLES_REQUIRED');
    }
    var durations = samples.map(function(sample) {
      if (!sample || sample.contract !== 'HAMZAWE_PERF_B0_R3' ||
          typeof sample.durationMs !== 'number' || !isFinite(sample.durationMs)) {
        throw new Error('PERF_PROBE_INVALID_SAMPLE');
      }
      return sample.durationMs;
    }).sort(function(a, b) { return a - b; });

    var totals = {};
    samples.forEach(function(sample) {
      Object.keys(sample.counts || {}).forEach(function(group) {
        totals[group] = (totals[group] || 0) + sample.counts[group];
      });
    });
    var averageCounts = {};
    Object.keys(totals).forEach(function(group) {
      averageCounts[group] = totals[group] / samples.length;
    });
    return {
      n: samples.length,
      durationMs: {
        P50: percentile(durations, 0.50),
        P90: percentile(durations, 0.90),
        P95: percentile(durations, 0.95),
        Max: durations[durations.length - 1]
      },
      averageCallsByGroup: averageCounts,
      allSamplesSameScenario: samples.every(function(s) {
        return s.metadata.scenario === samples[0].metadata.scenario &&
          s.metadata.channel === samples[0].metadata.channel &&
          s.metadata.coldWarm === samples[0].metadata.coldWarm;
      })
    };
  }

  function runSelfTest() {
    function makeRuntime() {
      var tick = 0;
      var clock = { now: function() {
        tick++;
        return { getTime: function() { return tick; }, toISOString: function() { return '2000-01-01T00:00:00.000Z'; } };
      } };
      var range = {
        getValues: function() { return [[1]]; },
        setValues: function() {},
        setNumberFormat: function() {}
      };
      var sheet = {
        getDataRange: function() { return range; },
        getRange: function() { return range; },
        getRangeList: function() { return { setNumberFormat: function() {} }; },
        getLastRow: function() { return 2; },
        getLastColumn: function() { return 1; }
      };
      var spreadsheet = { getSheetByName: function() { return sheet; } };
      var properties = {
        getProperty: function() { return 'id'; },
        getProperties: function() { return {}; },
        setProperty: function() {}
      };
      var lock = { waitLock: function() {}, releaseLock: function() {} };
      return {
        Clock: clock,
        PropertiesService: { getScriptProperties: function() { return properties; } },
        SpreadsheetApp: { openById: function() { return spreadsheet; } },
        LockService: { getScriptLock: function() { return lock; } }
      };
    }

    var meta = { scenario: 'S5', channel: 'Queue', coldWarm: 'warm', version: 'SELF_TEST', sha: 'abcdef0' };
    var firstRuntime = makeRuntime();
    var first = measureWithRuntime(firstRuntime, meta, function() {
      var p = firstRuntime.PropertiesService.getScriptProperties();
      p.getProperty('synthetic-key');
      firstRuntime.SpreadsheetApp.openById('synthetic-id').getSheetByName('Availability').getDataRange().getValues();
      firstRuntime.LockService.getScriptLock().waitLock(1);
    });
    var secondRuntime = makeRuntime();
    var second = measureWithRuntime(secondRuntime, meta, function() {
      secondRuntime.PropertiesService.getScriptProperties().getProperty('synthetic-key');
    });

    if (first.totalCalls !== 8) throw new Error('PERF_PROBE_SELF_TEST_FIRST_COUNT:' + first.totalCalls);
    if (second.totalCalls !== 2) throw new Error('PERF_PROBE_SELF_TEST_SECOND_COUNT:' + second.totalCalls);
    if (second.counts.SpreadsheetApp) throw new Error('PERF_PROBE_SELF_TEST_STATE_LEAK');
    if (firstRuntime.SpreadsheetApp.openById.name === 'wrapped') throw new Error('PERF_PROBE_SELF_TEST_RESTORE_FAILED');
    return {
      ok: true,
      firstExecutionCalls: first.totalCalls,
      secondExecutionCalls: second.totalCalls,
      stateIsolated: true,
      wrappersRestored: true,
      noPersistence: true
    };
  }

  return {
    measure: function(metadata, callback) {
      return measureWithRuntime({
        Clock: Clock,
        PropertiesService: PropertiesService,
        SpreadsheetApp: SpreadsheetApp,
        LockService: LockService
      }, metadata, callback);
    },
    summarize: summarize,
    selfTest: runSelfTest,
    _measureWithRuntime: measureWithRuntime
  };
})();

/** Manual-only diagnostic self-test. Uses synthetic in-memory service mocks. */
function PERF_PROBE_SELF_TEST() {
  return PerfProbes.selfTest();
}
