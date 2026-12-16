/**
 * HAMZAWE Telegram Gateway — native Telegram Bot API transport.
 *
 * Inbound:
 * Telegram Bot API webhook -> this Worker -> signed envelope -> Apps Script.
 *
 * Outbound:
 * Apps Script -> signed /send request -> this Worker -> Telegram Bot API.
 *
 * This Worker is isolated from the WhatsApp Worker.
 * Never log Telegram tokens, patient content, phone numbers, or chat ids.
 */
const GATEWAY_VERSION = 'v1';
const MAX_AGE_MS = 5 * 60 * 1000;
const MAX_BODY_BYTES = 64 * 1024;
const MAX_TEXT_LENGTH = 4096;
const CALLBACK_PREFIX = '/hz ';
const REDIRECT_LIMIT = 3;
const GOOGLE_REDIRECT_HOST = 'script.googleusercontent.com';

const encoder = new TextEncoder();
const decoder = new TextDecoder();

const REQUIRED_KEYS = [
  'TELEGRAM_BOT_TOKEN', 'TELEGRAM_WEBHOOK_SECRET', 'TELEGRAM_GATEWAY_SECRET',
  'TELEGRAM_OUTBOUND_SECRET', 'HAMZAWE_WEBHOOK_URL', 'TELEGRAM_EXPECTED_BOT_ID'
];
const HUB_REQUIRED_KEYS = [
  'HUB_TO_CLINIC_SECRET', 'TELEGRAM_GATEWAY_SECRET', 'HAMZAWE_WEBHOOK_URL',
  'TELEGRAM_EXPECTED_BOT_ID', 'TELEGRAM_CLINIC_SLUG'
];
const HUB_SEND_REQUIRED_KEYS = [
  'TELEGRAM_HUB_SEND_WEBHOOK_URL', 'TELEGRAM_HUB_SEND_SECRET', 'TELEGRAM_CLINIC_SLUG'
];
function requiredConfig(env, keys) {
  const missing = [];
  for (const key of (keys || REQUIRED_KEYS)) if (!env || !env[key]) missing.push(key);
  return missing;
}

function hexFromBytes(bytes) {
  return Array.from(new Uint8Array(bytes)).map(b => b.toString(16).padStart(2, '0')).join('');
}
function bytesFromHex(hex) {
  if (typeof hex !== 'string' || !hex || hex.length % 2 || /[^0-9a-f]/i.test(hex)) return null;
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
}
async function importHmacKey(secret) {
  if (typeof secret !== 'string' || !secret) return null;
  return crypto.subtle.importKey('raw', encoder.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify']);
}
function toBytes(value) {
  return value instanceof Uint8Array ? value : value instanceof ArrayBuffer ? new Uint8Array(value) : encoder.encode(String(value));
}
async function hmacHex(secret, value) {
  const key = await importHmacKey(secret);
  if (!key) throw new Error('HMAC secret is missing');
  return hexFromBytes(await crypto.subtle.sign('HMAC', key, toBytes(value)));
}
async function verifyHmacHex(secret, value, signature) {
  const key = await importHmacKey(secret);
  const expected = bytesFromHex(signature);
  return !!key && !!expected && await crypto.subtle.verify('HMAC', key, expected, toBytes(value));
}
function constantTimeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}
function canonicalJson(value) { return JSON.stringify(value); }
async function makeEnvelope(event, nowMs, secret) {
  return {
    gatewayVersion: GATEWAY_VERSION,
    gatewayTimestampMs: nowMs,
    event,
    signature: await hmacHex(secret, canonicalJson(event))
  };
}
function jsonResponse(status, payload) {
  return new Response(JSON.stringify(payload), { status, headers: { 'Content-Type': 'application/json; charset=utf-8' } });
}
function isPositiveTelegramId(value) {
  return (typeof value === 'number' && Number.isSafeInteger(value) && value > 0) ||
    (typeof value === 'string' && /^[1-9][0-9]{0,19}$/.test(value));
}
function numericId(value) { return isPositiveTelegramId(value) ? String(value) : ''; }
function validBotToken(token, expectedBotId) {
  if (typeof token !== 'string') return false;
  const match = token.match(/^([0-9]{5,15}):[A-Za-z0-9_-]{20,}$/);
  return !!match && match[1] === String(expectedBotId || '');
}
function validWebhookSecret(value) {
  return typeof value === 'string' && /^[A-Za-z0-9_-]{1,256}$/.test(value);
}
function forwardTarget(env) {
  const url = new URL(env.HAMZAWE_WEBHOOK_URL);
  if (url.protocol !== 'https:' || !/script\.google\.com$/.test(url.hostname) || !url.pathname.includes('/macros/s/')) {
    throw new Error('Invalid Apps Script Web App URL');
  }
  url.searchParams.set('channel', 'telegram');
  return url.toString();
}

/**
 * Normalize only private-chat text, shared contacts, and patient callback data.
 * Unsupported Telegram update types are deliberately ignored.
 */
function normalizeTelegramUpdate(update, nowMs, env) {
  if (!update || typeof update !== 'object' || !Number.isSafeInteger(update.update_id) || update.update_id < 0) {
    return { ok: false, code: 'INVALID_UPDATE_ID' };
  }

  let message = update.message;
  let callback = update.callback_query;
  let chatId = '';
  let fromId = '';
  let timestampMs = nowMs;
  let messageType = '';
  let text = '';
  let buttonPayload = null;
  let contact = null;

  if (message && typeof message === 'object') {
    if (!message.chat || message.chat.type !== 'private' || !message.from) return { ok: true, ignored: 'NOT_PRIVATE_MESSAGE' };
    chatId = numericId(message.chat.id);
    fromId = numericId(message.from.id);
    if (!chatId || !fromId || chatId !== fromId) return { ok: false, code: 'INVALID_CHAT' };
    if (!Number.isSafeInteger(message.message_id) || message.message_id < 1) return { ok: false, code: 'INVALID_MESSAGE_ID' };
    const dateMs = Number(message.date) * 1000;
    if (Number.isFinite(dateMs) && dateMs > 0) timestampMs = Math.round(dateMs);

    if (message.contact && typeof message.contact === 'object') {
      if (typeof message.contact.phone_number !== 'string' || message.contact.phone_number.length > 32) {
        return { ok: false, code: 'INVALID_CONTACT' };
      }
      messageType = 'CONTACT';
      contact = {
        phone: message.contact.phone_number,
        userId: isPositiveTelegramId(message.contact.user_id) ? String(message.contact.user_id) : ''
      };
    } else if (typeof message.text === 'string') {
      if (message.text.length > MAX_TEXT_LENGTH) return { ok: false, code: 'INVALID_TEXT' };
      messageType = 'TEXT';
      text = message.text;
    } else {
      return { ok: true, ignored: 'UNSUPPORTED_MESSAGE_TYPE' };
    }
  } else if (callback && typeof callback === 'object') {
    if (!callback.message || !callback.message.chat || callback.message.chat.type !== 'private' || !callback.from) {
      return { ok: true, ignored: 'UNSUPPORTED_CALLBACK_CONTEXT' };
    }
    chatId = numericId(callback.message.chat.id);
    fromId = numericId(callback.from.id);
    if (!chatId || !fromId || chatId !== fromId) return { ok: false, code: 'INVALID_CHAT' };
    if (typeof callback.id !== 'string' || !/^[\x21-\x7E]{1,128}$/.test(callback.id)) {
      return { ok: false, code: 'INVALID_CALLBACK_ID' };
    }
    if (typeof callback.data !== 'string' || callback.data.length > 64 || callback.data.indexOf(CALLBACK_PREFIX) !== 0) {
      return { ok: true, ignored: 'CALLBACK_NOT_FOR_CLINIC' };
    }
    buttonPayload = callback.data.slice(CALLBACK_PREFIX.length);
    if (!/^(?:[A-Z_]{1,40}|RESCHEDULE_SELECT_SLOT:[A-Za-z0-9_-]{1,100}|RESCHEDULE_SELECT_DATE:[A-Za-z0-9_-]{1,100})$/.test(buttonPayload)) {
      return { ok: true, ignored: 'CALLBACK_NOT_FOR_CLINIC' };
    }
    messageType = 'BUTTON';
    // Callback events are timestamped when received, not by the original keyboard message.
    timestampMs = nowMs;
  } else {
    return { ok: true, ignored: 'UNSUPPORTED_UPDATE_TYPE' };
  }

  const event = {
    channel: 'TELEGRAM',
    provider: 'TELEGRAM_BOT',
    botId: String(env.TELEGRAM_EXPECTED_BOT_ID),
    eventType: 'MESSAGE',
    messageId: 'tg_' + String(update.update_id),
    externalId: chatId,
    fromId,
    messageType,
    timestampMs
  };
  if (messageType === 'TEXT') event.text = text;
  if (messageType === 'BUTTON') event.buttonPayload = buttonPayload;
  if (messageType === 'CONTACT') event.contact = contact;
  return { ok: true, event, callbackQueryId: callback ? callback.id : null };
}

/**
 * Apps Script ContentService responds via a one-time script.googleusercontent.com
 * URL. Follow the redirect explicitly as GET; never re-POST the webhook body.
 */
async function fetchAppsScript(url, envelope, perfTrace) {
  const perfStartedAt = performance.now();
  if (perfTrace && perfTrace.traceId) {
    const target = new URL(url);
    target.searchParams.set('perf_trace', perfTrace.traceId);
    url = target.toString();
  }
  let response = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(envelope),
    redirect: 'manual'
  });

  for (let hop = 0; hop < REDIRECT_LIMIT && response.status >= 300 && response.status < 400; hop++) {
    const location = response.headers.get('location');
    if (!location) throw Object.assign(new Error('Apps Script redirect missing Location'), { code: 'GAS_REDIRECT_MISSING' });
    const target = new URL(location, url);
    if (target.protocol !== 'https:' || target.hostname !== GOOGLE_REDIRECT_HOST) {
      throw Object.assign(new Error('Unexpected Apps Script redirect host'), { code: 'GAS_REDIRECT_HOST_REJECTED' });
    }
    response = await fetch(target.toString(), { method: 'GET', redirect: 'manual' });
  }

  if (response.status >= 300 && response.status < 400) {
    throw Object.assign(new Error('Too many Apps Script redirects'), { code: 'GAS_REDIRECT_LIMIT' });
  }
  if (!response.ok) {
    throw Object.assign(new Error('Apps Script forward failed'), { code: 'FORWARD_FAILED', status: response.status });
  }
  const answer = (await response.text()).trim();
  if (answer !== 'OK' && answer !== 'IGNORED' && answer !== 'ERROR_LOGGED') {
    throw Object.assign(new Error('Apps Script returned an unexpected acknowledgement'), { code: 'INVALID_GAS_ACK' });
  }
  if (perfTrace && perfTrace.traceId) {
    const finishedAt = performance.now();
    console.log(JSON.stringify({
      event: 'HAMZAWE_PERF_TRACE_WORKER',
      traceId: perfTrace.traceId,
      channel: 'TELEGRAM',
      workerTotalMs: Math.max(0, finishedAt - perfTrace.startedAt),
      appsScriptRoundTripMs: Math.max(0, finishedAt - perfStartedAt),
      appsScriptTimingAvailableInExecutionLog: true
    }));
  }
  return { acknowledgement: answer };
}

async function forwardEnvelope(envelope, env, perfTrace) {
  return fetchAppsScript(forwardTarget(env), envelope, perfTrace);
}

async function answerCallbackQuery(callbackQueryId, env) {
  if (!callbackQueryId) return;
  const response = await fetch('https://api.telegram.org/bot' + env.TELEGRAM_BOT_TOKEN + '/answerCallbackQuery', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ callback_query_id: callbackQueryId })
  });
  if (!response.ok) throw Object.assign(new Error('Telegram callback acknowledgement failed'), { code: 'TELEGRAM_CALLBACK_ACK_FAILED', status: response.status });
  const body = await response.json();
  if (!body || body.ok !== true) throw Object.assign(new Error('Telegram callback acknowledgement rejected'), { code: 'TELEGRAM_CALLBACK_ACK_REJECTED' });
}

async function handleTelegramWebhook(request, env, nowMs) {
  const perfRequestStartedAt = performance.now();
  if (request.method !== 'POST') return jsonResponse(405, { ok: false, error: 'METHOD_NOT_ALLOWED' });
  const suppliedSecret = request.headers.get('x-telegram-bot-api-secret-token') || '';
  if (!constantTimeEqual(suppliedSecret, env.TELEGRAM_WEBHOOK_SECRET)) {
    return jsonResponse(401, { ok: false, error: 'INVALID_WEBHOOK_SECRET' });
  }

  const raw = await request.arrayBuffer();
  if (raw.byteLength > MAX_BODY_BYTES) return jsonResponse(413, { ok: false, error: 'BODY_TOO_LARGE' });
  let update;
  try { update = JSON.parse(decoder.decode(raw)); }
  catch (_) { return jsonResponse(400, { ok: false, error: 'INVALID_JSON' }); }

  const normalized = normalizeTelegramUpdate(update, nowMs, env);
  if (!normalized.ok) return jsonResponse(400, { ok: false, error: normalized.code });
  if (normalized.ignored) return jsonResponse(200, { ok: true, accepted: false, reason: normalized.ignored });

  const envelope = await makeEnvelope(normalized.event, nowMs, env.TELEGRAM_GATEWAY_SECRET);
  const perfTrace = env.HAMZAWE_PERF_DIAGNOSTICS === 'true'
    ? { traceId: crypto.randomUUID(), startedAt: perfRequestStartedAt } : null;
  const forwarded = await forwardEnvelope(envelope, env, perfTrace);
  if (normalized.callbackQueryId) {
    try { await answerCallbackQuery(normalized.callbackQueryId, env); }
    catch (error) {
      console.error(JSON.stringify({ event: 'TELEGRAM_CALLBACK_ACK_FAILURE', code: error.code || 'UNEXPECTED', status: error.status || null }));
    }
  }
  return jsonResponse(200, { ok: true, accepted: forwarded.acknowledgement === 'OK', appsScriptAck: forwarded.acknowledgement });
}

function isAllowedCallbackPayload(value) {
  if (typeof value !== 'string') return false;
  const fixed = new Set([
    'HAMZAWE_CONFIRM','HAMZAWE_CHANGE','HAMZAWE_CANCEL','HAMZAWE_DECLINE',
    'HAMZAWE_START_BOOKING','HAMZAWE_RECOVER_BOOKING','RESCHEDULE_NEAREST','RESCHEDULE_THIS_WEEK',
    'RESCHEDULE_NEXT_WEEK','RESCHEDULE_CUSTOM_DATE','RESCHEDULE_SELECT_DATE',
    'RESCHEDULE_NEXT_PAGE','RESCHEDULE_PREVIOUS_PAGE','RESCHEDULE_CONFIRM',
    'RESCHEDULE_BACK','RESCHEDULE_CANCEL'
  ]);
  return fixed.has(value) || /^(?:RESCHEDULE_SELECT_SLOT|RESCHEDULE_SELECT_DATE):[A-Za-z0-9_-]{1,56}$/.test(value);
}
function validReplyMarkup(markup) {
  if (markup === undefined || markup === null) return true;
  if (!markup || typeof markup !== 'object' || Array.isArray(markup)) return false;
  const allowedTop = ['inline_keyboard', 'keyboard', 'resize_keyboard', 'one_time_keyboard', 'remove_keyboard'];
  if (Object.keys(markup).some(k => !allowedTop.includes(k))) return false;
  if (markup.inline_keyboard !== undefined) {
    if (!Array.isArray(markup.inline_keyboard) || markup.inline_keyboard.length > 10) return false;
    for (const row of markup.inline_keyboard) {
      if (!Array.isArray(row) || row.length < 1 || row.length > 8) return false;
      for (const button of row) {
        if (!button || typeof button.text !== 'string' || button.text.length < 1 || button.text.length > 64 ||
            typeof button.callback_data !== 'string' || button.callback_data.length > 64 ||
            !button.callback_data.startsWith(CALLBACK_PREFIX) || !isAllowedCallbackPayload(button.callback_data.slice(CALLBACK_PREFIX.length))) return false;
        if (Object.keys(button).some(k => !['text', 'callback_data'].includes(k))) return false;
      }
    }
  }
  if (markup.keyboard !== undefined) {
    if (!Array.isArray(markup.keyboard) || markup.keyboard.length > 10) return false;
    for (const row of markup.keyboard) {
      if (!Array.isArray(row) || row.length < 1 || row.length > 8) return false;
      for (const button of row) {
        if (!button || typeof button.text !== 'string' || button.text.length < 1 || button.text.length > 64 ||
            Object.keys(button).some(k => !['text', 'request_contact'].includes(k))) return false;
        if (button.request_contact !== undefined && button.request_contact !== true) return false;
      }
    }
  }
  return true;
}

async function handleOutbound(request, env, nowMs) {
  if (request.method !== 'POST') return jsonResponse(405, { ok: false, error: 'METHOD_NOT_ALLOWED' });
  const raw = await request.arrayBuffer();
  if (raw.byteLength > MAX_BODY_BYTES) return jsonResponse(413, { ok: false, error: 'BODY_TOO_LARGE' });
  const signature = request.headers.get('x-hamzawe-signature') || '';
  if (!await verifyHmacHex(env.TELEGRAM_OUTBOUND_SECRET, raw, signature)) {
    return jsonResponse(401, { ok: false, error: 'INVALID_OUTBOUND_SIGNATURE' });
  }

  let payload;
  try { payload = JSON.parse(decoder.decode(raw)); }
  catch (_) { return jsonResponse(400, { ok: false, error: 'INVALID_JSON' }); }
  const timestampMs = Number(payload && payload.timestampMs);
  if (!Number.isFinite(timestampMs) || Math.abs(nowMs - timestampMs) > MAX_AGE_MS) {
    return jsonResponse(401, { ok: false, error: 'STALE_OUTBOUND_REQUEST' });
  }
  if (!payload || payload.op !== 'sendMessage' ||
      !isPositiveTelegramId(payload.chatId) ||
      typeof payload.requestId !== 'string' || !/^[A-Za-z0-9_-]{1,80}$/.test(payload.requestId) ||
      typeof payload.text !== 'string' || !payload.text || payload.text.length > MAX_TEXT_LENGTH ||
      !validReplyMarkup(payload.replyMarkup)) {
    return jsonResponse(400, { ok: false, error: 'INVALID_OUTBOUND_REQUEST' });
  }

  const telegramPayload = { chat_id: String(payload.chatId), text: payload.text };
  if (payload.replyMarkup) telegramPayload.reply_markup = payload.replyMarkup;
  let telegramResponse;
  try {
    telegramResponse = await fetch('https://api.telegram.org/bot' + env.TELEGRAM_BOT_TOKEN + '/sendMessage', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(telegramPayload)
    });
  } catch (_) {
    return jsonResponse(502, { ok: false, error: 'TELEGRAM_API_UNREACHABLE' });
  }
  let result;
  try { result = await telegramResponse.json(); }
  catch (_) { return jsonResponse(502, { ok: false, error: 'TELEGRAM_API_BAD_RESPONSE' }); }
  if (!telegramResponse.ok || !result || result.ok !== true) {
    const code = result && Number(result.error_code) === 403 ? 'TELEGRAM_BOT_BLOCKED' : 'TELEGRAM_API_REJECTED';
    return jsonResponse(502, { ok: false, error: code, telegramStatus: telegramResponse.status });
  }
  return jsonResponse(200, {
    ok: true,
    telegramMessageId: result.result && result.result.message_id !== undefined ? result.result.message_id : null
  });
}


// ── Telebot Creator Hub ingress (one clinic per Worker deployment) ──────────
function validClinicSlug(value) {
  return typeof value === 'string' && /^[a-z0-9][a-z0-9_-]{0,63}$/.test(value);
}

function normalizeHubUpdate(update, hubTimestampMs, env) {
  if (!update || typeof update !== 'object' || Array.isArray(update)) return { ok: false, code: 'INVALID_UPDATE' };
  const chatId = numericId(update.chatId);
  const fromId = numericId(update.fromId);
  if (!chatId || !fromId || chatId !== fromId) return { ok: false, code: 'INVALID_CHAT' };

  if (update.kind === 'message') {
    const messageId = update.messageId;
    if (typeof messageId !== 'string' || !/^tg_[1-9][0-9]{0,19}_[1-9][0-9]{0,19}$/.test(messageId) || messageId.length > 80) {
      return { ok: false, code: 'INVALID_MESSAGE_ID' };
    }
    const dateSeconds = Number(update.dateS);
    const timestampMs = Number.isSafeInteger(dateSeconds) && dateSeconds > 0 ? dateSeconds * 1000 : hubTimestampMs;
    const event = {
      channel: 'TELEGRAM', provider: 'TELEGRAM_BOT', botId: String(env.TELEGRAM_EXPECTED_BOT_ID),
      eventType: 'MESSAGE', messageId, externalId: chatId, fromId
    };
    if (update.contact !== undefined && update.contact !== null) {
      const contact = update.contact;
      if (!contact || typeof contact !== 'object' || Array.isArray(contact) ||
          typeof contact.phone !== 'string' || contact.phone.length > 32 ||
          (contact.userId !== undefined && typeof contact.userId !== 'string') ||
          String(contact.userId || '').length > 20) return { ok: false, code: 'INVALID_CONTACT' };
      event.messageType = 'CONTACT';
      event.contact = { phone: contact.phone, userId: String(contact.userId || '') };
    } else {
      if (typeof update.text !== 'string' || update.text.length > MAX_TEXT_LENGTH) return { ok: false, code: 'INVALID_TEXT' };
      event.messageType = 'TEXT';
      event.text = update.text;
    }
    event.timestampMs = timestampMs;
    return { ok: true, event };
  }

  if (update.kind === 'callback') {
    const callbackId = update.callbackId;
    const messageId = update.messageId;
    if (typeof callbackId !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(callbackId) ||
        messageId !== 'tg_cb_' + callbackId || messageId.length > 80) return { ok: false, code: 'INVALID_CALLBACK_ID' };
    const data = update.callbackData;
    if (typeof data !== 'string' || data.length > 64 || !data.startsWith(CALLBACK_PREFIX)) {
      return { ok: true, ignored: 'CALLBACK_NOT_FOR_CLINIC' };
    }
    const buttonPayload = data.slice(CALLBACK_PREFIX.length);
    if (!isAllowedCallbackPayload(buttonPayload)) return { ok: true, ignored: 'CALLBACK_NOT_FOR_CLINIC' };
    return {
      ok: true,
      event: {
        channel: 'TELEGRAM', provider: 'TELEGRAM_BOT', botId: String(env.TELEGRAM_EXPECTED_BOT_ID),
        eventType: 'MESSAGE', messageId, externalId: chatId, fromId,
        messageType: 'BUTTON', buttonPayload, timestampMs: hubTimestampMs
      }
    };
  }
  return { ok: false, code: 'INVALID_KIND' };
}

async function handleHubRequest(request, env, nowMs) {
  const perfRequestStartedAt = performance.now();
  if (request.method !== 'POST') return jsonResponse(405, { ok: false, error: 'METHOD_NOT_ALLOWED' });
  const raw = await request.arrayBuffer();
  if (raw.byteLength > MAX_BODY_BYTES) return jsonResponse(413, { ok: false, error: 'BODY_TOO_LARGE' });
  const signature = request.headers.get('x-hub-signature') || '';
  if (!await verifyHmacHex(env.HUB_TO_CLINIC_SECRET, raw, signature)) return jsonResponse(401, { ok: false, error: 'INVALID_HUB_SIGNATURE' });

  let payload;
  try { payload = JSON.parse(decoder.decode(raw)); }
  catch (_) { return jsonResponse(400, { ok: false, error: 'INVALID_JSON' }); }
  if (!payload || typeof payload !== 'object' || Array.isArray(payload) || payload.hubVersion !== 'v1') {
    return jsonResponse(400, { ok: false, error: 'INVALID_HUB_ENVELOPE' });
  }
  const timestampMs = Number(payload.timestampMs);
  if (!Number.isFinite(timestampMs) || timestampMs <= 0 || Math.abs(nowMs - timestampMs) > MAX_AGE_MS) {
    return jsonResponse(401, { ok: false, error: 'STALE_HUB_REQUEST' });
  }
  if (!validClinicSlug(payload.clinic) || payload.clinic !== env.TELEGRAM_CLINIC_SLUG) {
    return jsonResponse(403, { ok: false, error: 'CLINIC_MISMATCH' });
  }
  const normalized = normalizeHubUpdate(payload.update, timestampMs, env);
  if (!normalized.ok) return jsonResponse(400, { ok: false, error: normalized.code });
  if (normalized.ignored) return jsonResponse(200, { ok: true, forwarded: false, reason: normalized.ignored });
  const envelope = await makeEnvelope(normalized.event, nowMs, env.TELEGRAM_GATEWAY_SECRET);
  const perfTrace = env.HAMZAWE_PERF_DIAGNOSTICS === 'true'
    ? { traceId: crypto.randomUUID(), startedAt: perfRequestStartedAt } : null;
  const forwarded = await forwardEnvelope(envelope, env, perfTrace);
  return jsonResponse(200, { ok: true, forwarded: true, appsScriptAck: forwarded.acknowledgement });
}

// Verify the exact Apps Script body and relay it unchanged to the TBC webhook.
// TBC independently verifies the same signature using the clinic from_clinic_secret.
async function handleHubSendRequest(request, env, nowMs) {
  if (request.method !== 'POST') return jsonResponse(405, { ok: false, error: 'METHOD_NOT_ALLOWED' });
  const raw = await request.arrayBuffer();
  if (raw.byteLength > MAX_BODY_BYTES) return jsonResponse(413, { ok: false, error: 'BODY_TOO_LARGE' });
  const signature = request.headers.get('x-hub-signature') || '';
  if (!await verifyHmacHex(env.TELEGRAM_HUB_SEND_SECRET, raw, signature)) return jsonResponse(401, { ok: false, error: 'INVALID_HUB_SIGNATURE' });

  let payload;
  try { payload = JSON.parse(decoder.decode(raw)); }
  catch (_) { return jsonResponse(400, { ok: false, error: 'INVALID_JSON' }); }
  const timestampMs = Number(payload && payload.timestampMs);
  if (!payload || typeof payload !== 'object' || Array.isArray(payload) ||
      !Number.isFinite(timestampMs) || timestampMs <= 0 || Math.abs(nowMs - timestampMs) > MAX_AGE_MS) {
    return jsonResponse(401, { ok: false, error: 'STALE_OR_INVALID_REQUEST' });
  }
  if (!validClinicSlug(payload.clinic) || payload.clinic !== env.TELEGRAM_CLINIC_SLUG) {
    return jsonResponse(403, { ok: false, error: 'CLINIC_MISMATCH' });
  }
  if (payload.op !== 'sendMessage' || !isPositiveTelegramId(payload.chatId) ||
      typeof payload.requestId !== 'string' || !/^[A-Za-z0-9_-]{1,80}$/.test(payload.requestId) ||
      typeof payload.text !== 'string' || !payload.text || payload.text.length > MAX_TEXT_LENGTH ||
      !validReplyMarkup(payload.replyMarkup)) return jsonResponse(400, { ok: false, error: 'INVALID_HUB_SEND_REQUEST' });

  let target;
  try {
    target = new URL(env.TELEGRAM_HUB_SEND_WEBHOOK_URL);
    if (target.protocol !== 'https:' || !target.hostname || target.username || target.password || target.hash) {
      return jsonResponse(503, { ok: false, error: 'HUB_WEBHOOK_URL_INVALID' });
    }
  } catch (_) { return jsonResponse(503, { ok: false, error: 'HUB_WEBHOOK_URL_INVALID' }); }

  let upstream;
  try {
    upstream = await fetch(target.toString(), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Hub-Signature': signature },
      body: raw,
      redirect: 'manual'
    });
  } catch (_) { return jsonResponse(502, { ok: false, error: 'TELEGRAM_HUB_UNREACHABLE' }); }
  if (upstream.status >= 300 && upstream.status < 400) return jsonResponse(502, { ok: false, error: 'TELEGRAM_HUB_REDIRECT_REJECTED' });
  let wrapped;
  try { wrapped = await upstream.json(); }
  catch (_) { return jsonResponse(502, { ok: false, error: 'TELEGRAM_HUB_BAD_RESPONSE' }); }
  const answer = wrapped && wrapped.ok === true && wrapped.result && typeof wrapped.result === 'object'
    ? wrapped.result : null;
  if (!upstream.ok || !answer || answer.ok !== true) {
    const rawError = answer && typeof answer.error === 'string' ? answer.error : 'unknown';
    const safeError = /^[a-z][a-z0-9_]{0,39}$/.test(rawError) ? rawError : 'unclassified';
    return jsonResponse(safeError === 'bot_blocked' ? 403 : 502, { ok: false, error: safeError });
  }
  return jsonResponse(200, {
    ok: true, duplicate: answer.duplicate === true,
    telegramMessageId: answer.telegramMessageId === undefined ? null : answer.telegramMessageId
  });
}

export {
  GATEWAY_VERSION, MAX_AGE_MS, MAX_BODY_BYTES, REQUIRED_KEYS, HUB_REQUIRED_KEYS,
  HUB_SEND_REQUIRED_KEYS, requiredConfig, hexFromBytes, bytesFromHex, hmacHex,
  verifyHmacHex, constantTimeEqual, canonicalJson, makeEnvelope, validBotToken,
  validWebhookSecret, normalizeTelegramUpdate, normalizeHubUpdate, forwardTarget,
  fetchAppsScript, forwardEnvelope, handleTelegramWebhook, handleOutbound,
  handleHubRequest, handleHubSendRequest, validReplyMarkup, isAllowedCallbackPayload
};

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === '/healthz') {
      const nativeMissing = requiredConfig(env, REQUIRED_KEYS);
      const hubMissing = requiredConfig(env, HUB_REQUIRED_KEYS);
      const hubSendMissing = requiredConfig(env, HUB_SEND_REQUIRED_KEYS);
      const tokenValid = validBotToken(env && env.TELEGRAM_BOT_TOKEN, env && env.TELEGRAM_EXPECTED_BOT_ID);
      const webhookSecretValid = validWebhookSecret(env && env.TELEGRAM_WEBHOOK_SECRET);
      const nativeOk = nativeMissing.length === 0 && tokenValid && webhookSecretValid;
      return jsonResponse(nativeOk ? 200 : 503, {
        ok: nativeOk, nativeConfigured: nativeOk,
        hubConfigured: hubMissing.length === 0, hubSendConfigured: hubSendMissing.length === 0,
        hubMissingCount: hubMissing.length, hubSendMissingCount: hubSendMissing.length,
        botTokenValid: tokenValid, webhookSecretValid
      });
    }
    let missing;
    if (url.pathname === '/hub') {
      missing = requiredConfig(env, HUB_REQUIRED_KEYS);
      if (missing.length) return jsonResponse(503, { ok: false, error: 'HUB_NOT_CONFIGURED' });
    } else if (url.pathname === '/hub_send') {
      missing = requiredConfig(env, HUB_SEND_REQUIRED_KEYS);
      if (missing.length) return jsonResponse(503, { ok: false, error: 'HUB_SEND_NOT_CONFIGURED' });
    } else if (url.pathname === '/telegram/webhook' || url.pathname === '/send') {
      missing = requiredConfig(env, REQUIRED_KEYS);
      if (missing.length) return jsonResponse(503, { ok: false, error: 'GATEWAY_NOT_CONFIGURED' });
      if (!validBotToken(env.TELEGRAM_BOT_TOKEN, env.TELEGRAM_EXPECTED_BOT_ID)) return jsonResponse(503, { ok: false, error: 'BOT_TOKEN_CONFIGURATION_INVALID' });
      if (!validWebhookSecret(env.TELEGRAM_WEBHOOK_SECRET)) return jsonResponse(503, { ok: false, error: 'WEBHOOK_SECRET_CONFIGURATION_INVALID' });
    } else {
      return jsonResponse(404, { ok: false, error: 'NOT_FOUND' });
    }
    try {
      if (url.pathname === '/hub') return await handleHubRequest(request, env, Date.now());
      if (url.pathname === '/hub_send') return await handleHubSendRequest(request, env, Date.now());
      if (url.pathname === '/telegram/webhook') return await handleTelegramWebhook(request, env, Date.now());
      if (url.pathname === '/send') return await handleOutbound(request, env, Date.now());
      return jsonResponse(404, { ok: false, error: 'NOT_FOUND' });
    } catch (error) {
      console.error(JSON.stringify({
        event: 'TELEGRAM_GATEWAY_FAILURE',
        code: error && error.code ? error.code : 'UNEXPECTED',
        status: error && error.status ? error.status : null
      }));
      return jsonResponse(502, { ok: false, error: 'GATEWAY_FAILURE' });
    }
  }
};

// Cloudflare Workers Builds redeploy trigger after staging branch routing correction; no runtime behavior change.
