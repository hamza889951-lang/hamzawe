'use strict';

/**
 * Shared deterministic google.script.run transport for QM-1 Node integration tests.
 * This is a callback/serialization harness, not an Apps Script emulator.
 */
function cloneJson(value) {
  if (value === undefined) return undefined;
  return JSON.parse(JSON.stringify(value));
}

function createGoogleScriptRun(options) {
  const opts = options || {};
  const methods = Array.isArray(opts.methods) ? opts.methods.slice() : [];
  const dispatch = opts.dispatch;
  const schedule = typeof opts.schedule === 'function' ? opts.schedule : function(fn) { fn(); };
  const latency = typeof opts.latency === 'number' && opts.latency >= 0 ? opts.latency : 0;
  const onCall = typeof opts.onCall === 'function' ? opts.onCall : function() {};

  if (typeof dispatch !== 'function') throw new TypeError('dispatch must be a function');
  if (!methods.length || methods.some(function(name) { return typeof name !== 'string' || !/^QUEUE_[A-Za-z0-9_]+$/.test(name); })) {
    throw new TypeError('methods must be a non-empty list of Queue RPC names');
  }

  return function() {
    function builder(ok, fail) {
      const api = {
        withSuccessHandler: function(fn) { return builder(fn, fail); },
        withFailureHandler: function(fn) { return builder(ok, fn); }
      };
      methods.forEach(function(name) {
        api[name] = function() {
          const args = cloneJson(Array.prototype.slice.call(arguments));
          onCall(name, args);
          let response;
          try {
            response = cloneJson(dispatch(name, args));
          } catch (error) {
            schedule(function() { if (typeof fail === 'function') fail(error); }, latency);
            return api;
          }
          schedule(function() { if (typeof ok === 'function') ok(response); }, latency);
          return api;
        };
      });
      return api;
    }
    return builder(null, null);
  };
}

module.exports = { createGoogleScriptRun: createGoogleScriptRun };
