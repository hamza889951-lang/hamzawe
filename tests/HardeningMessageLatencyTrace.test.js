const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const webhookSource = fs.readFileSync(path.join(__dirname, '..', 'Webhook.js'), 'utf8');
const whatsappWorker = fs.readFileSync(path.join(__dirname, '..', 'gateway', 'cloudflare-worker.mjs'), 'utf8');
const telegramWorker = fs.readFileSync(path.join(__dirname, '..', 'gateway', 'telegram-worker.mjs'), 'utf8');

(function appsScriptTraceIsOptInAndPreservesAcknowledgement() {
  let tick = 100;
  const logs = [];
  const context = {
    Clock: { now: function() { tick += 7; return { getTime: function() { return tick; } }; } },
    Logger: { log: function(value) { logs.push(value); } }
  };
  vm.runInNewContext(webhookSource, context, { filename: 'Webhook.js' });
  context.HAMZAWE_DOPOST_INTERNAL_ = function() { return 'ORIGINAL_ACK'; };

  assert.strictEqual(context.doPost({ parameter: {} }), 'ORIGINAL_ACK');
  assert.strictEqual(logs.length, 0, 'ordinary traffic must not emit diagnostic logs');

  const traceId = '12345678-1234-1234-1234-123456789abc';
  assert.strictEqual(context.doPost({ parameter: { perf_trace: traceId, channel: 'telegram' } }), 'ORIGINAL_ACK');
  assert.strictEqual(logs.length, 1);
  assert.ok(logs[0].startsWith('HAMZAWE_PERF_TRACE_GAS='));
  const sample = JSON.parse(logs[0].slice('HAMZAWE_PERF_TRACE_GAS='.length));
  assert.strictEqual(sample.traceId, traceId);
  assert.strictEqual(sample.channel, 'TELEGRAM');
  assert.strictEqual(sample.appScriptDurationMs, 7);
  assert.strictEqual(JSON.stringify(sample).includes('phone'), false);
})();

(function workersEmitCorrelatableOptInTimingWithoutPayloadFields() {
  for (const [name, source] of [['WhatsApp', whatsappWorker], ['Telegram', telegramWorker]]) {
    assert.ok(source.includes("env.HAMZAWE_PERF_DIAGNOSTICS === 'true'"), name + ' must be opt-in');
    assert.ok(source.includes("searchParams.set('perf_trace',"), name + ' must propagate the trace id');
    assert.ok(source.includes("event: 'HAMZAWE_PERF_TRACE_WORKER'"), name + ' must emit worker timing');
    assert.ok(source.includes('workerTotalMs:'), name + ' must report total worker time');
    assert.ok(source.includes('appsScriptRoundTripMs:'), name + ' must report Apps Script round trip');
  }
  assert.ok(telegramWorker.includes('async function handleHubRequest'), 'Telegram Hub path must be instrumented');
  assert.ok(telegramWorker.includes('async function handleTelegramWebhook'), 'native Telegram path must be instrumented');
})();

process.stdout.write('PASS Apps Script opt-in correlated latency trace\n');
process.stdout.write('PASS WhatsApp and Telegram Worker timing instrumentation\n');
process.stdout.write('2/2 message latency trace tests passed\n');
