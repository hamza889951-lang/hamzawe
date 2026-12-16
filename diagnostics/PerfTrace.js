/**
 * Optional, request-scoped latency trace wrapper for staging diagnostics.
 * Worker supplies ?perf_trace=<random UUID> only when its staging diagnostic
 * flag is enabled. Normal requests call the original doPost unchanged.
 * No persistence, business-flow changes, or patient data capture.
 */
function doPost(e) {
  var traceId = e && e.parameter ? String(e.parameter.perf_trace || '') : '';
  if (!/^[a-f0-9-]{36}$/i.test(traceId)) {
    return HAMZAWE_DOPOST_INTERNAL_(e);
  }
  var startedAt = Clock.now().getTime();
  try {
    return HAMZAWE_DOPOST_INTERNAL_(e);
  } finally {
    try {
      Logger.log('HAMZAWE_PERF_TRACE_GAS=' + JSON.stringify({
        traceId: traceId,
        channel: e && e.parameter && e.parameter.channel === 'telegram' ? 'TELEGRAM' : 'WHATSAPP',
        appScriptDurationMs: Math.max(0, Clock.now().getTime() - startedAt)
      }));
    } catch (diagnosticError) {}
  }
}
