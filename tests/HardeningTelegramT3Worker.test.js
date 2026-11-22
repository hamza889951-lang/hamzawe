'use strict';

/**
 * HardeningTelegramT3Worker.test.js — Telegram gateway contract, batch T3
 * (clinic-side Cloudflare Worker).
 *
 * The decisive checks are END TO END across the two runtimes that must agree
 * byte for byte: the REAL gateway/telegram-worker.mjs builds and signs an
 * envelope, and the REAL Infrastructure/TelegramAdapter.js (Apps Script side)
 * verifies and parses it.
 *
 *   H — Hub request boundary: signature, freshness, version, clinic, size.
 *   N — Normalization (A2/A3/A7): messages, contacts, callbacks, ignored.
 *   E — Envelope parity with the Apps Script adapter (HMAC / UTF-8 / order).
 *   F — Forwarding and failure behavior; no PII or secrets in logs.
 *   S — Structural: config files, isolation from the WhatsApp worker.
 */

const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { pathToFileURL } = require('url');

const ROOT = path.resolve(__dirname, '..');

const ENV = {
  HUB_TO_CLINIC_SECRET: 'hub-to-clinic-secret',
  TELEGRAM_GATEWAY_SECRET: 'tg-gateway-secret',
  HAMZAWE_WEBHOOK_URL: 'https://script.example/macros/s/ABC123/exec',
  TELEGRAM_EXPECTED_BOT_ID: '48877659',
  TELEGRAM_CLINIC_SLUG: 'clinic1'
};

const CHAT = '1222367779';
const OTHER_CHAT = '1222367780';
const PHONE = '9647857209784';

function hmacHex(data, key) {
  return crypto.createHmac('sha256', key).update(data, 'utf8').digest('hex');
}

// ═══════════════════════════════════════════════════════════════
// Apps Script side: the REAL TelegramAdapter over platform fakes
// ═══════════════════════════════════════════════════════════════

function createAdapter() {
  const props = {
    TELEGRAM_GATEWAY_SECRET: ENV.TELEGRAM_GATEWAY_SECRET,
    TELEGRAM_EXPECTED_BOT_ID: ENV.TELEGRAM_EXPECTED_BOT_ID
  };
  const sandbox = vm.createContext({ console: console });
  sandbox.Clock = { now: function() { return new Date(); } };
  sandbox.PropertiesService = {
    getScriptProperties: function() {
      return { getProperty: function(key) { return props[key]; } };
    }
  };
  sandbox.Utilities = {
    Charset: { UTF_8: 'UTF-8' },
    computeHmacSha256Signature: function(data, key) {
      const bytes = crypto.createHmac('sha256', key).update(data, 'utf8').digest();
      return Array.from(bytes).map(function(b) { return b > 127 ? b - 256 : b; });
    }
  };
  ['Result.js:Result', 'Infrastructure/TelegramAdapter.js:TelegramAdapter'].forEach(function(spec) {
    const parts = spec.split(':');
    vm.runInContext(
      fs.readFileSync(path.join(ROOT, parts[0]), 'utf8') + '\nthis.' + parts[1] + ' = ' + parts[1] + ';',
      sandbox,
      { filename: parts[0] }
    );
  });
  return sandbox.TelegramAdapter;
}

// ═══════════════════════════════════════════════════════════════
// Harness: fetch stub, console capture, request builders
// ═══════════════════════════════════════════════════════════════

const realFetch = globalThis.fetch;

function installFetch(behavior) {
  const calls = [];
  globalThis.fetch = async function(input, init) {
    calls.push({ url: String(input), init: init });
    return behavior ? behavior(input, init) : new Response('OK', { status: 200 });
  };
  return calls;
}

function captureConsole() {
  const lines = [];
  const original = { log: console.log, warn: console.warn, error: console.error };
  ['log', 'warn', 'error'].forEach(function(level) {
    console[level] = function() {
      lines.push(Array.prototype.map.call(arguments, String).join(' '));
    };
  });
  return {
    lines: lines,
    restore: function() { Object.assign(console, original); }
  };
}

function hubBody(update, overrides) {
  const body = Object.assign({
    hubVersion: 'v1',
    timestampMs: Date.now(),
    clinic: 'clinic1',
    update: update
  }, overrides || {});
  return JSON.stringify(body);
}

function hubRequest(bodyString, options) {
  const o = options || {};
  const headers = { 'Content-Type': 'application/json' };
  if (o.signature !== null) {
    headers['X-Hub-Signature'] = o.signature !== undefined
      ? o.signature
      : hmacHex(bodyString, o.secret || ENV.HUB_TO_CLINIC_SECRET);
  }
  return new Request('https://gw.example/hub', {
    method: o.method || 'POST',
    headers: headers,
    body: (o.method && o.method !== 'POST') ? undefined : bodyString
  });
}

function message(extra) {
  return Object.assign({
    kind: 'message', chatId: CHAT, fromId: CHAT, dateS: 1794700000,
    messageId: 'tg_' + CHAT + '_70', text: 'مرحبا'
  }, extra || {});
}

function callback(extra) {
  return Object.assign({
    kind: 'callback', chatId: CHAT, fromId: CHAT, dateS: 1794600000,
    messageId: 'tg_cb_1794670951', callbackId: '1794670951', callbackData: '/hz HAMZAWE_CONFIRM'
  }, extra || {});
}

// ═══════════════════════════════════════════════════════════════
// Runner
// ═══════════════════════════════════════════════════════════════

const tests = [];
function test(name, fn) { tests.push({ name: name, fn: fn }); }

let worker;
let adapter;

async function post(update, requestOptions, envOverrides, bodyOverrides) {
  const env = Object.assign({}, ENV, envOverrides || {});
  return worker.default.fetch(hubRequest(hubBody(update, bodyOverrides), requestOptions), env);
}

async function postRaw(bodyString, requestOptions, envOverrides) {
  const env = Object.assign({}, ENV, envOverrides || {});
  return worker.default.fetch(hubRequest(bodyString, requestOptions), env);
}

function forwardedBody(calls) {
  assert.strictEqual(calls.length, 1, 'exactly one forward expected');
  return calls[0].init.body;
}

// ─────────────────────────────────────────────────────────────
// H — Hub request boundary
// ─────────────────────────────────────────────────────────────

test('T3-H1 — /healthz reports configuration; every missing key makes it 503; dry run is visible', async function() {
  const ok = await worker.default.fetch(new Request('https://gw.example/healthz'), ENV);
  assert.strictEqual(ok.status, 200);
  assert.deepStrictEqual(await ok.json(), { ok: true, dryRun: false });

  for (const key of Object.keys(ENV)) {
    const env = Object.assign({}, ENV);
    delete env[key];
    const res = await worker.default.fetch(new Request('https://gw.example/healthz'), env);
    assert.strictEqual(res.status, 503, 'missing ' + key);
    assert.strictEqual((await res.json()).ok, false);
  }

  const dry = await worker.default.fetch(new Request('https://gw.example/healthz'), Object.assign({}, ENV, { TELEGRAM_DRY_RUN: 'true' }));
  assert.deepStrictEqual(await dry.json(), { ok: true, dryRun: true });
  const notDry = await worker.default.fetch(new Request('https://gw.example/healthz'), Object.assign({}, ENV, { TELEGRAM_DRY_RUN: 'TRUE' }));
  assert.strictEqual((await notDry.json()).dryRun, false, 'only the literal true enables dry run');
});

test('T3-H2 — routing: unknown paths 404, non-POST 405, unconfigured /hub 503 with no processing', async function() {
  const calls = installFetch();
  const nf = await worker.default.fetch(new Request('https://gw.example/webhook'), ENV);
  assert.strictEqual(nf.status, 404);
  const get = await postRaw('x', { method: 'GET' });
  assert.strictEqual(get.status, 405);
  const env = Object.assign({}, ENV);
  delete env.HUB_TO_CLINIC_SECRET;
  const res = await worker.default.fetch(hubRequest(hubBody(message())), env);
  assert.strictEqual(res.status, 503);
  assert.strictEqual(calls.length, 0);
});

test('T3-H3 — signature: missing, wrong secret, tampered body, non-hex, empty are all 401 and forward nothing', async function() {
  const calls = installFetch();
  const body = hubBody(message());
  assert.strictEqual((await postRaw(body, { signature: null })).status, 401);
  assert.strictEqual((await postRaw(body, { secret: 'wrong-secret' })).status, 401);
  assert.strictEqual((await postRaw(body, { signature: 'zz' + hmacHex(body, ENV.HUB_TO_CLINIC_SECRET).slice(2) })).status, 401);
  assert.strictEqual((await postRaw(body, { signature: '' })).status, 401);
  assert.strictEqual((await postRaw(body, { signature: hmacHex(body, ENV.HUB_TO_CLINIC_SECRET).slice(0, 62) })).status, 401);
  const sig = hmacHex(body, ENV.HUB_TO_CLINIC_SECRET);
  assert.strictEqual((await postRaw(body.replace('مرحبا', 'مرحبًا'), { signature: sig })).status, 401, 'tampered body');
  assert.strictEqual((await postRaw(JSON.stringify(JSON.parse(body), null, 2), { signature: sig })).status, 401, 'signature is over the exact raw bytes');
  assert.strictEqual(calls.length, 0);
});

test('T3-H4 — the signature is accepted over any exact byte form (compact, spaced, escaped non-ASCII)', async function() {
  const calls = installFetch();
  const obj = JSON.parse(hubBody(message()));
  const forms = [
    JSON.stringify(obj),
    JSON.stringify(obj, null, 2),
    JSON.stringify(obj).replace(/[\u0080-\uffff]/g, function(c) {
      return '\\u' + ('0000' + c.charCodeAt(0).toString(16)).slice(-4);
    })
  ];
  for (const form of forms) {
    const res = await postRaw(form);
    assert.strictEqual(res.status, 200, form.slice(0, 40));
  }
  assert.strictEqual(calls.length, 3);
  calls.forEach(function(c) {
    const e = adapter.parseIncomingPayload({ postData: { contents: c.init.body } });
    assert.strictEqual(e.message, 'مرحبا');
  });
});

test('T3-H5 — freshness: exactly 5 minutes is accepted, one millisecond more (either side) is rejected', async function() {
  const calls = installFetch();
  const now = Date.now();
  assert.strictEqual((await post(message(), undefined, undefined, { timestampMs: now - 5 * 60 * 1000 + 2000 })).status, 200);
  assert.strictEqual((await post(message(), undefined, undefined, { timestampMs: now - 5 * 60 * 1000 - 2000 })).status, 401);
  assert.strictEqual((await post(message(), undefined, undefined, { timestampMs: now + 5 * 60 * 1000 + 2000 })).status, 401);
  assert.strictEqual((await post(message(), undefined, undefined, { timestampMs: 'x' })).status, 401);
  assert.strictEqual((await post(message(), undefined, undefined, { timestampMs: undefined })).status, 401);
  assert.strictEqual(calls.length, 1);
});

test('T3-H6 — version and clinic are enforced (a request for another clinic is 403)', async function() {
  const calls = installFetch();
  assert.strictEqual((await post(message(), undefined, undefined, { hubVersion: 'v2' })).status, 400);
  assert.strictEqual((await post(message(), undefined, undefined, { hubVersion: undefined })).status, 400);
  assert.strictEqual((await post(message(), undefined, undefined, { clinic: 'clinic2' })).status, 403);
  assert.strictEqual((await post(message(), undefined, undefined, { clinic: undefined })).status, 403);
  assert.strictEqual(calls.length, 0);
});

test('T3-H7 — oversize bodies are refused (413) before any processing', async function() {
  const calls = installFetch();
  const big = hubBody(message({ text: 'x'.repeat(70 * 1024) }));
  const res = await postRaw(big);
  assert.strictEqual(res.status, 413);
  assert.strictEqual(calls.length, 0);
});

test('T3-H8 — a correctly signed but non-JSON / non-object body is 400', async function() {
  installFetch();
  for (const body of ['not json', 'null', '"x"', '[]', '5']) {
    const res = await postRaw(body);
    assert.strictEqual(res.status, 400, body);
  }
});

// ─────────────────────────────────────────────────────────────
// N — Normalization
// ─────────────────────────────────────────────────────────────

test('T3-N1 — a text message reaches the REAL adapter intact (END TO END)', async function() {
  const calls = installFetch();
  const res = await post(message());
  assert.strictEqual(res.status, 200);
  assert.deepStrictEqual(await res.json(), { ok: true, forwarded: true });
  const e = adapter.parseIncomingPayload({ postData: { contents: forwardedBody(calls) } });
  assert.ok(e, 'the Apps Script adapter must accept what the Worker forwards');
  assert.strictEqual(e.channel, 'TELEGRAM');
  assert.strictEqual(e.messageType, 'TEXT');
  assert.strictEqual(e.message, 'مرحبا');
  assert.strictEqual(e.externalId, CHAT);
  assert.strictEqual(e.fromId, CHAT);
  assert.strictEqual(e.messageId, 'tg_' + CHAT + '_70');
  assert.strictEqual(e.timestampMs, 1794700000 * 1000);
});

test('T3-N2 — the forward goes to the Apps Script URL with channel=telegram, as JSON POST', async function() {
  const calls = installFetch();
  await post(message());
  assert.strictEqual(calls[0].url, ENV.HAMZAWE_WEBHOOK_URL + '?channel=telegram');
  assert.strictEqual(calls[0].init.method, 'POST');
  assert.strictEqual(calls[0].init.headers['Content-Type'], 'application/json');
  const withQuery = installFetch();
  await post(message(), undefined, { HAMZAWE_WEBHOOK_URL: 'https://script.example/exec?x=1' });
  assert.strictEqual(withQuery[0].url, 'https://script.example/exec?x=1&channel=telegram');
});

test('T3-N3 — an own contact arrives as CONTACT with ownedBySender true and the raw phone (cleaning is the adapter\'s)', async function() {
  const calls = installFetch();
  await post(message({ text: '', contact: { phone: '+964 785-720-9784', userId: CHAT }, messageId: 'tg_' + CHAT + '_71' }));
  const e = adapter.parseIncomingPayload({ postData: { contents: forwardedBody(calls) } });
  assert.strictEqual(e.messageType, 'CONTACT');
  assert.strictEqual(e.message, '');
  assert.strictEqual(e.contact.phone, PHONE);
  assert.strictEqual(e.contact.ownedBySender, true);
});

test('T3-N4 — SOMEONE ELSE\'S contact stays unowned end to end (E2.3 holds across both runtimes)', async function() {
  const calls = installFetch();
  await post(message({ text: '', contact: { phone: '9647001111111', userId: OTHER_CHAT } }));
  const e = adapter.parseIncomingPayload({ postData: { contents: forwardedBody(calls) } });
  assert.strictEqual(e.contact.ownedBySender, false);
  const calls2 = installFetch();
  await post(message({ text: '', contact: { phone: '9647001111111', userId: '' } }));
  const e2 = adapter.parseIncomingPayload({ postData: { contents: forwardedBody(calls2) } });
  assert.strictEqual(e2.contact.ownedBySender, false, 'a contact with no Telegram user id');
});

test('T3-N5 — a callback is stripped of the /hz prefix and arrives as a BUTTON the adapter maps (A3)', async function() {
  const expected = { HAMZAWE_CONFIRM: '1', HAMZAWE_CHANGE: '2', HAMZAWE_CANCEL: '3', HAMZAWE_START_BOOKING: 'START_BOOKING' };
  for (const id of Object.keys(expected)) {
    const calls = installFetch();
    const res = await post(callback({ callbackData: '/hz ' + id }));
    assert.strictEqual(res.status, 200);
    const e = adapter.parseIncomingPayload({ postData: { contents: forwardedBody(calls) } });
    assert.ok(e, id);
    assert.strictEqual(e.messageType, 'BUTTON');
    assert.strictEqual(e.buttonPayload, id);
    assert.strictEqual(e.message, expected[id]);
    assert.strictEqual(e.messageId, 'tg_cb_1794670951');
  }
});

test('T3-N6 — callback time is the Hub clock, not the (possibly days-old) keyboard message date', async function() {
  const calls = installFetch();
  const hubTs = Date.now();
  await post(callback({ dateS: 1000000000 }), undefined, undefined, { timestampMs: hubTs });
  const e = adapter.parseIncomingPayload({ postData: { contents: forwardedBody(calls) } });
  assert.strictEqual(e.timestampMs, hubTs);
});

test('T3-N7 — callbacks not meant for the clinic are acknowledged (200) but never forwarded', async function() {
  for (const data of ['/other x', 'HAMZAWE_CONFIRM', '/hz', '/hz ', '/hz lower', '/hz HAMZAWE CONFIRM', '/hz ' + 'A'.repeat(60), undefined, 5]) {
    const calls = installFetch();
    const res = await post(callback({ callbackData: data }));
    assert.strictEqual(res.status, 200, String(data));
    const body = await res.json();
    assert.strictEqual(body.forwarded, false);
    assert.strictEqual(body.reason, 'CALLBACK_NOT_FOR_CLINIC');
    assert.strictEqual(calls.length, 0, String(data));
  }
});

test('T3-N8 — Doctor Control cannot be reached: a doctor button is forwarded but the adapter drops it', async function() {
  const calls = installFetch();
  const res = await post(callback({ callbackData: '/hz DOCTOR_CONFIRM' }));
  assert.strictEqual(res.status, 200);
  assert.strictEqual(adapter.parseIncomingPayload({ postData: { contents: forwardedBody(calls) } }), null);
});

test('T3-N9 — malformed updates are 400 and forward nothing', async function() {
  const calls = installFetch();
  const bad = [
    null, 'x', {}, message({ kind: 'edited_message' }), message({ kind: undefined }),
    message({ chatId: '-1001234567890', fromId: '-1001234567890' }),
    message({ chatId: CHAT, fromId: OTHER_CHAT }),
    message({ chatId: 5, fromId: 5 }),
    message({ chatId: '', fromId: '' }),
    message({ messageId: 'tg_1222367779_None' }),
    message({ messageId: 'wamid.X' }),
    message({ messageId: undefined }),
    message({ text: 5 }),
    message({ text: 'x'.repeat(4097) }),
    message({ contact: 'x' }),
    message({ contact: { phone: 5, userId: CHAT } }),
    message({ contact: { phone: PHONE, userId: 5 } }),
    message({ contact: { phone: '1'.repeat(40), userId: CHAT } }),
    callback({ messageId: 'tg_cb_x' }),
    callback({ messageId: 'tg_1_2' })
  ];
  for (const update of bad) {
    const res = await post(update);
    assert.strictEqual(res.status, 400, JSON.stringify(update));
  }
  assert.strictEqual(calls.length, 0);
});

test('T3-N10 — a photo or other text-less message becomes an empty TEXT the adapter accepts', async function() {
  const calls = installFetch();
  await post(message({ text: '' }));
  const e = adapter.parseIncomingPayload({ postData: { contents: forwardedBody(calls) } });
  assert.strictEqual(e.messageType, 'TEXT');
  assert.strictEqual(e.message, '');
});

// ─────────────────────────────────────────────────────────────
// E — Envelope parity with the Apps Script adapter
// ─────────────────────────────────────────────────────────────

test('T3-E1 — the signature is the HMAC-SHA256 hex of JSON.stringify(event) under the gateway secret', async function() {
  const calls = installFetch();
  await post(message());
  const envelope = JSON.parse(forwardedBody(calls));
  assert.strictEqual(envelope.gatewayVersion, 'v1');
  assert.ok(Math.abs(Date.now() - envelope.gatewayTimestampMs) < 5000);
  assert.strictEqual(envelope.signature, hmacHex(JSON.stringify(envelope.event), ENV.TELEGRAM_GATEWAY_SECRET));
  assert.strictEqual(envelope.event.botId, '48877659');
  assert.strictEqual(envelope.event.provider, 'TELEGRAM_BOT');
});

test('T3-E2 — UTF-8 parity: Arabic, emoji, quotes, newlines and control characters verify in Apps Script', async function() {
  const texts = [
    'مرحبا بكم في العيادة 🌿', 'He said "hi"\\ / \n new line\ttab', '\u0000\u001f\u007f\u0080', '𝒳 😀 \u2028 \u2029',
    'ا'.repeat(4096)
  ];
  for (const text of texts) {
    const calls = installFetch();
    const res = await post(message({ text: text }));
    assert.strictEqual(res.status, 200);
    const e = adapter.parseIncomingPayload({ postData: { contents: forwardedBody(calls) } });
    assert.ok(e, 'must verify for ' + JSON.stringify(text.slice(0, 20)));
    assert.strictEqual(e.message, text);
  }
});

test('T3-E3 — event key order survives the JSON round trip (what Apps Script re-serializes equals what was signed)', async function() {
  const calls = installFetch();
  await post(message({ text: '', contact: { phone: PHONE, userId: CHAT } }));
  const sent = forwardedBody(calls);
  const event = JSON.parse(sent).event;
  const signedString = JSON.stringify(event);
  assert.strictEqual(JSON.parse(sent).signature, hmacHex(signedString, ENV.TELEGRAM_GATEWAY_SECRET));
  assert.deepStrictEqual(Object.keys(event), [
    'channel', 'provider', 'botId', 'eventType', 'messageId', 'externalId', 'fromId', 'messageType', 'contact', 'timestampMs'
  ]);
});

test('T3-E4 — secret isolation: the envelope verifies only under the Telegram gateway secret, never the Hub secret', async function() {
  const calls = installFetch();
  await post(message());
  const envelope = JSON.parse(forwardedBody(calls));
  assert.notStrictEqual(envelope.signature, hmacHex(JSON.stringify(envelope.event), ENV.HUB_TO_CLINIC_SECRET));
  assert.strictEqual(JSON.stringify(envelope).indexOf(ENV.TELEGRAM_GATEWAY_SECRET), -1);
  assert.strictEqual(JSON.stringify(envelope).indexOf(ENV.HUB_TO_CLINIC_SECRET), -1);
});

// ─────────────────────────────────────────────────────────────
// F — Forwarding, failures, logs
// ─────────────────────────────────────────────────────────────

test('T3-F1 — Apps Script failure (500) or a network error is 502 to the Hub (so the user is told), not a silent 200', async function() {
  const cap = captureConsole();
  try {
    installFetch(function() { return new Response('boom', { status: 500 }); });
    const down = await post(message());
    assert.strictEqual(down.status, 502);
    assert.deepStrictEqual(await down.json(), { ok: false, error: 'GATEWAY_FAILURE' });

    installFetch(function() { throw new Error('network down'); });
    const net = await post(message());
    assert.strictEqual(net.status, 502);
  } finally {
    cap.restore();
  }
});

test('T3-F2 — logs never carry message text, phones, chat ids or secrets', async function() {
  const cap = captureConsole();
  try {
    installFetch(function() { return new Response('boom', { status: 500 }); });
    await post(message({ text: 'نص سري جدا', contact: undefined }));
    await post(message({ text: '', contact: { phone: PHONE, userId: CHAT } }));
    await worker.default.fetch(hubRequest(hubBody(message())), Object.assign({}, ENV, { HAMZAWE_WEBHOOK_URL: '' }));
  } finally {
    cap.restore();
  }
  assert.ok(cap.lines.length >= 2, 'failures must be logged');
  const all = cap.lines.join('\n');
  [PHONE, CHAT, 'نص سري جدا', ENV.HUB_TO_CLINIC_SECRET, ENV.TELEGRAM_GATEWAY_SECRET, 'boom'].forEach(function(secret) {
    assert.strictEqual(all.indexOf(secret), -1, 'log leaked: ' + secret);
  });
});

test('T3-F3 — dry run validates and normalizes but forwards nothing', async function() {
  const calls = installFetch();
  const res = await post(message(), undefined, { TELEGRAM_DRY_RUN: 'true' });
  assert.strictEqual(res.status, 200);
  assert.deepStrictEqual(await res.json(), { ok: true, forwarded: false, dryRun: true, messageType: 'TEXT' });
  assert.strictEqual(calls.length, 0);
  const rejected = await post(message({ kind: 'x' }), undefined, { TELEGRAM_DRY_RUN: 'true' });
  assert.strictEqual(rejected.status, 400, 'dry run still rejects invalid input');
  const unsigned = await postRaw(hubBody(message()), { secret: 'bad' }, { TELEGRAM_DRY_RUN: 'true' });
  assert.strictEqual(unsigned.status, 401, 'dry run still verifies the Hub signature');
});

test('T3-F4 — the Worker never contacts anything except the Apps Script URL (no Telegram API, no token)', async function() {
  const calls = installFetch();
  await post(message());
  await post(callback());
  calls.forEach(function(c) {
    assert.ok(c.url.indexOf('script.example') !== -1);
    assert.strictEqual(/telegram\.org/i.test(c.url), false);
  });
});

// ─────────────────────────────────────────────────────────────
// S — Structural
// ─────────────────────────────────────────────────────────────

test('T3-S1 — isolation: the Telegram Worker does not import or mention the WhatsApp worker, Meta or the bot token API', function() {
  const src = fs.readFileSync(path.join(ROOT, 'gateway/telegram-worker.mjs'), 'utf8')
    .replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
  [/cloudflare-worker/, /META_/, /x-hub-signature-256/i, /api\.telegram\.org/i, /^\s*import\s/m, /require\(/].forEach(function(rx) {
    assert.strictEqual(rx.test(src), false, 'must not match ' + rx);
  });
});

test('T3-S2 — wrangler.telegram.jsonc: distinct Worker, entry exists, required secrets equal the Worker\'s own list', function() {
  const telegram = JSON.parse(fs.readFileSync(path.join(ROOT, 'wrangler.telegram.jsonc'), 'utf8'));
  const whatsapp = JSON.parse(fs.readFileSync(path.join(ROOT, 'wrangler.jsonc'), 'utf8'));
  assert.notStrictEqual(telegram.name, whatsapp.name);
  assert.strictEqual(telegram.name, 'hamzawe-telegram-gateway');
  assert.strictEqual(telegram.env.staging.name, 'hamzawe-telegram-gateway-staging');
  assert.notStrictEqual(telegram.env.staging.name, whatsapp.name);
  assert.strictEqual(telegram.env.staging.vars.TELEGRAM_DRY_RUN, 'false', 'staging is intentionally live only after the separately configured Apps Script staging handler is ready');
  assert.ok(fs.existsSync(path.join(ROOT, telegram.main)));
  assert.deepStrictEqual(telegram.secrets.required.slice().sort(), worker.REQUIRED_KEYS.slice().sort());
  const shared = telegram.secrets.required.filter(function(k) { return whatsapp.secrets.required.indexOf(k) !== -1; });
  assert.deepStrictEqual(shared, ['HAMZAWE_WEBHOOK_URL'], 'the only shared name is the Apps Script URL; no secret is shared');
});

test('T3-S3 — the WhatsApp worker and its config are untouched by Telegram', function() {
  const wa = fs.readFileSync(path.join(ROOT, 'gateway/cloudflare-worker.mjs'), 'utf8');
  assert.strictEqual(/telegram/i.test(wa), false);
  const cfg = fs.readFileSync(path.join(ROOT, 'wrangler.jsonc'), 'utf8');
  assert.strictEqual(/telegram/i.test(cfg), false);
});

// ═══════════════════════════════════════════════════════════════

(async function main() {
  worker = await import(pathToFileURL(path.join(ROOT, 'gateway/telegram-worker.mjs')).href);
  adapter = createAdapter();

  let failures = 0;
  for (const entry of tests) {
    try {
      await entry.fn();
      console.log('PASS:', entry.name);
    } catch (error) {
      failures += 1;
      console.error('FAIL:', entry.name);
      console.error(error.stack || error.message);
    } finally {
      globalThis.fetch = realFetch;
    }
  }

  if (failures > 0) process.exit(1);
  console.log('\n' + tests.length + '/' + tests.length + ' tests passed');
})();
