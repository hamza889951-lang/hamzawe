/**
 * HAMZAWE Telegram Gateway — Cloudflare Worker runtime (clinic side).
 *
 * Telegram gateway contract — batch T3 (E1, E3, E5, A2, A3, A7).
 * This Worker is separate from gateway/cloudflare-worker.mjs (WhatsApp) on
 * purpose: its own entry, its own wrangler config, its own secrets. Nothing
 * is shared at runtime, so a fault or a leaked secret on one channel cannot
 * touch the other.
 *
 * Request flow:
 *   Telegram -> Hub (@Sdocclinbot on Telebot Creator, owns the bot token)
 *            -> POST /hub  (HMAC-signed by the Hub with HUB_TO_CLINIC_SECRET)
 *            -> this Worker: verify, normalize, sign a gateway envelope
 *            -> Apps Script doPost (?channel=telegram)
 *
 * This Worker never talks to Telegram and never holds the bot token.
 *
 * Secrets (Cloudflare Worker Secrets, never committed):
 *   HUB_TO_CLINIC_SECRET      Hub -> Worker request signature
 *   TELEGRAM_GATEWAY_SECRET   Worker -> Apps Script envelope signature
 *   HAMZAWE_WEBHOOK_URL       Apps Script Web App URL (.../exec)
 *   TELEGRAM_EXPECTED_BOT_ID  stamped into every event as botId
 *   TELEGRAM_CLINIC_SLUG      must equal the `clinic` field sent by the Hub
 *
 * Optional:
 *   TELEGRAM_DRY_RUN = 'true' validates and normalizes but forwards nothing
 *                      (lets the Hub <-> Worker leg be checked before the
 *                      Apps Script side is wired). Visible in /healthz.
 */
const HUB_VERSION = 'v1';
const GATEWAY_VERSION = 'v1';
const MAX_AGE_MS = 5 * 60 * 1000;
const MAX_BODY_BYTES = 64 * 1024;
const MAX_TEXT_LENGTH = 4096;
const CALLBACK_PREFIX = '/hz ';

const encoder = new TextEncoder();
const decoder = new TextDecoder();

const REQUIRED_KEYS = [
  'HUB_TO_CLINIC_SECRET',
  'TELEGRAM_GATEWAY_SECRET',
  'HAMZAWE_WEBHOOK_URL',
  'TELEGRAM_EXPECTED_BOT_ID',
  'TELEGRAM_CLINIC_SLUG'
];

function requiredConfig(env) {
  const missing = [];
  for (const key of REQUIRED_KEYS) {
    if (!env || !env[key]) missing.push(key);
  }
  return missing;
}

function isDryRun(env) {
  return !!env && env.TELEGRAM_DRY_RUN === 'true';
}

function hexFromBytes(bytes) {
  return Array.from(new Uint8Array(bytes))
    .map(function(byte) {
      return byte.toString(16).padStart(2, '0');
    })
    .join('');
}

function bytesFromHex(hex) {
  if (typeof hex !== 'string' || hex.length === 0 || hex.length % 2 !== 0 || /[^0-9a-f]/i.test(hex)) {
    return null;
  }
  const bytes = new Uint8Array(hex.length / 2);
  for (let i = 0; i < bytes.length; i += 1) {
    bytes[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return bytes;
}

async function importHmacKey(secret) {
  if (typeof secret !== 'string' || !secret) return null;
  return crypto.subtle.importKey(
    'raw',
    encoder.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign', 'verify']
  );
}

function toBytes(value) {
  return value instanceof Uint8Array
    ? value
    : value instanceof ArrayBuffer
      ? new Uint8Array(value)
      : encoder.encode(String(value));
}

async function hmacHex(secret, value) {
  const key = await importHmacKey(secret);
  if (!key) throw new Error('HMAC secret is missing');
  return hexFromBytes(await crypto.subtle.sign('HMAC', key, toBytes(value)));
}

// crypto.subtle.verify compares in constant time.
async function verifyHmacHex(secret, value, expectedHex) {
  const key = await importHmacKey(secret);
  const expected = bytesFromHex(expectedHex);
  if (!key || !expected) return false;
  return crypto.subtle.verify('HMAC', key, expected, toBytes(value));
}

// Must stay byte-identical to what Apps Script recomputes with
// JSON.stringify(envelope.event) after JSON.parse of the posted body.
function canonicalJson(value) {
  return JSON.stringify(value);
}

async function makeEnvelope(event, nowMs, gatewaySecret) {
  return {
    gatewayVersion: GATEWAY_VERSION,
    gatewayTimestampMs: nowMs,
    event: event,
    signature: await hmacHex(gatewaySecret, canonicalJson(event))
  };
}

function isNumericId(value) {
  return typeof value === 'string' && /^[0-9]{1,20}$/.test(value);
}

/**
 * Hub update (contract A7) -> normalized Telegram event (contract E3 + A2/A3).
 *
 * @returns {{ok:true, event:Object} | {ok:true, ignored:string} | {ok:false, code:string}}
 */
function normalizeHubUpdate(update, hubTimestampMs, env) {
  if (!update || typeof update !== 'object') return { ok: false, code: 'INVALID_UPDATE' };

  const chatId = update.chatId;
  const fromId = update.fromId;
  if (!isNumericId(chatId) || !isNumericId(fromId) || chatId !== fromId) {
    return { ok: false, code: 'INVALID_CHAT' };
  }

  const kind = update.kind;
  if (kind === 'message') {
    const messageId = update.messageId;
    if (typeof messageId !== 'string' || !/^tg_[0-9]+_[0-9]+$/.test(messageId)) {
      return { ok: false, code: 'INVALID_MESSAGE_ID' };
    }

    const dateMs = Number(update.dateS) * 1000;
    const timestampMs = Number.isFinite(dateMs) && dateMs > 0 ? Math.round(dateMs) : hubTimestampMs;

    const base = {
      channel: 'TELEGRAM',
      provider: 'TELEGRAM_BOT',
      botId: String(env.TELEGRAM_EXPECTED_BOT_ID),
      eventType: 'MESSAGE',
      messageId: messageId,
      externalId: chatId,
      fromId: fromId
    };

    if (update.contact !== undefined && update.contact !== null) {
      const contact = update.contact;
      if (typeof contact !== 'object' ||
          typeof contact.phone !== 'string' || contact.phone.length > 32 ||
          typeof contact.userId !== 'string' || contact.userId.length > 20) {
        return { ok: false, code: 'INVALID_CONTACT' };
      }
      return {
        ok: true,
        event: Object.assign(base, {
          messageType: 'CONTACT',
          contact: { phone: contact.phone, userId: contact.userId },
          timestampMs: timestampMs
        })
      };
    }

    const text = update.text === undefined || update.text === null ? '' : update.text;
    if (typeof text !== 'string' || text.length > MAX_TEXT_LENGTH) {
      return { ok: false, code: 'INVALID_TEXT' };
    }
    return {
      ok: true,
      event: Object.assign(base, {
        messageType: 'TEXT',
        text: text,
        timestampMs: timestampMs
      })
    };
  }

  if (kind === 'callback') {
    const messageId = update.messageId;
    if (typeof messageId !== 'string' || !/^tg_cb_[0-9]+$/.test(messageId)) {
      return { ok: false, code: 'INVALID_MESSAGE_ID' };
    }
    const data = update.callbackData;
    if (typeof data !== 'string' || data.length > 64 || data.indexOf(CALLBACK_PREFIX) !== 0) {
      return { ok: true, ignored: 'CALLBACK_NOT_FOR_CLINIC' };
    }
    const payload = data.slice(CALLBACK_PREFIX.length);
    if (!/^[A-Z_]{1,40}$/.test(payload)) {
      return { ok: true, ignored: 'CALLBACK_NOT_FOR_CLINIC' };
    }
    return {
      ok: true,
      event: {
        channel: 'TELEGRAM',
        provider: 'TELEGRAM_BOT',
        botId: String(env.TELEGRAM_EXPECTED_BOT_ID),
        eventType: 'MESSAGE',
        messageId: messageId,
        externalId: chatId,
        fromId: fromId,
        messageType: 'BUTTON',
        buttonPayload: payload,
        // The press time is the Hub's clock: the original message date of the
        // keyboard can be days old and says nothing about this event.
        timestampMs: hubTimestampMs
      }
    };
  }

  return { ok: false, code: 'INVALID_KIND' };
}

function forwardTarget(env) {
  const url = new URL(env.HAMZAWE_WEBHOOK_URL);
  url.searchParams.set('channel', 'telegram');
  return url.toString();
}

async function forwardEnvelope(envelope, env) {
  const response = await fetch(forwardTarget(env), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(envelope)
  });
  if (!response.ok) {
    const error = new Error('HAMZAWE_WEBHOOK_FORWARD_FAILED HTTP ' + response.status);
    error.code = 'FORWARD_FAILED';
    error.status = response.status;
    throw error;
  }
  return response;
}

function jsonResponse(status, payload) {
  return new Response(JSON.stringify(payload), {
    status: status,
    headers: { 'Content-Type': 'application/json' }
  });
}

async function handleHubRequest(request, env, nowMs) {
  if (request.method !== 'POST') {
    return jsonResponse(405, { ok: false, error: 'METHOD_NOT_ALLOWED' });
  }

  const rawBody = await request.arrayBuffer();
  if (rawBody.byteLength > MAX_BODY_BYTES) {
    return jsonResponse(413, { ok: false, error: 'BODY_TOO_LARGE' });
  }

  const signature = request.headers.get('x-hub-signature');
  if (!signature || !await verifyHmacHex(env.HUB_TO_CLINIC_SECRET, rawBody, signature)) {
    return jsonResponse(401, { ok: false, error: 'INVALID_HUB_SIGNATURE' });
  }

  let payload;
  try {
    payload = JSON.parse(decoder.decode(rawBody));
  } catch (error) {
    return jsonResponse(400, { ok: false, error: 'INVALID_JSON' });
  }
  if (!payload || typeof payload !== 'object') {
    return jsonResponse(400, { ok: false, error: 'INVALID_JSON' });
  }

  if (payload.hubVersion !== HUB_VERSION) {
    return jsonResponse(400, { ok: false, error: 'UNSUPPORTED_HUB_VERSION' });
  }

  const hubTimestampMs = Number(payload.timestampMs);
  if (!Number.isFinite(hubTimestampMs) || Math.abs(nowMs - hubTimestampMs) > MAX_AGE_MS) {
    return jsonResponse(401, { ok: false, error: 'STALE_HUB_REQUEST' });
  }

  if (payload.clinic !== env.TELEGRAM_CLINIC_SLUG) {
    return jsonResponse(403, { ok: false, error: 'CLINIC_MISMATCH' });
  }

  const normalized = normalizeHubUpdate(payload.update, hubTimestampMs, env);
  if (!normalized.ok) {
    return jsonResponse(400, { ok: false, error: normalized.code });
  }
  if (normalized.ignored) {
    return jsonResponse(200, { ok: true, forwarded: false, reason: normalized.ignored });
  }

  if (isDryRun(env)) {
    return jsonResponse(200, {
      ok: true,
      forwarded: false,
      dryRun: true,
      messageType: normalized.event.messageType
    });
  }

  const envelope = await makeEnvelope(normalized.event, nowMs, env.TELEGRAM_GATEWAY_SECRET);
  await forwardEnvelope(envelope, env);
  return jsonResponse(200, { ok: true, forwarded: true });
}

export {
  HUB_VERSION,
  GATEWAY_VERSION,
  MAX_AGE_MS,
  MAX_BODY_BYTES,
  REQUIRED_KEYS,
  requiredConfig,
  hexFromBytes,
  bytesFromHex,
  hmacHex,
  verifyHmacHex,
  canonicalJson,
  makeEnvelope,
  normalizeHubUpdate,
  forwardTarget,
  forwardEnvelope,
  handleHubRequest
};

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (url.pathname === '/healthz') {
      const missing = requiredConfig(env);
      return jsonResponse(
        missing.length ? 503 : 200,
        { ok: missing.length === 0, dryRun: isDryRun(env) }
      );
    }

    if (url.pathname !== '/hub') {
      return jsonResponse(404, { ok: false, error: 'NOT_FOUND' });
    }

    const missing = requiredConfig(env);
    if (missing.length) {
      console.error(JSON.stringify({
        event: 'TELEGRAM_GATEWAY_CONFIG_MISSING',
        count: missing.length
      }));
      return jsonResponse(503, { ok: false, error: 'GATEWAY_NOT_CONFIGURED' });
    }

    try {
      return await handleHubRequest(request, env, Date.now());
    } catch (error) {
      // Never log message content, phones or secrets: only the failure class.
      console.error(JSON.stringify({
        event: 'TELEGRAM_GATEWAY_FAILURE',
        code: error && error.code ? error.code : 'UNEXPECTED',
        status: error && error.status ? error.status : null
      }));
      return jsonResponse(502, { ok: false, error: 'GATEWAY_FAILURE' });
    }
  }
};
