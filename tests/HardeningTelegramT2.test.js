'use strict';

/**
 * HardeningTelegramT2.test.js — Telegram gateway contract, batch T2
 * (identity components; NOT wired into Webhook/Router yet).
 *
 * Proves, with the REAL source files over fakes for the platform only:
 *
 *   A — TelegramAdapter: envelope verification (version / age / HMAC / bot id),
 *        normalization, contact ownership + phone cleaning, patient-only
 *        buttons, private chats only, never throws, channel-secret isolation.
 *   B — ChannelBindingRepository over the REAL GoogleSheets on an in-memory
 *        spreadsheet: fail-closed schema, exclusive binding, revoke-not-delete,
 *        idempotency, text storage of phones, lock/read/write failures.
 *   C — ChannelIdentityService: phone-as-identity (E2): unbound => contact
 *        prompt and NO state, owned contact => bound, someone else's contact
 *        => rejected, account switch keeps the identity, fail-closed.
 *   D — Structural: layering, no current-time reads, no outbound, unwired,
 *        evaluation-order independence, WhatsApp files untouched by Telegram.
 */

const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.resolve(__dirname, '..');

const SECRET = 'tg-gateway-secret';
const WA_SECRET = 'wa-gateway-secret';
const BOT_ID = '48877659';
const NOW_MS = Date.UTC(2026, 10, 14, 12, 0, 0);

const CHAT_A = '1222367779';
const CHAT_B = '1222367780';
const PHONE = '9647857209784';
const OTHER_PHONE = '9647001111111';

function stripComments(source) {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/^\s*\/\/.*$/gm, '');
}

// ═══════════════════════════════════════════════════════════════
// Fake platform: in-memory Spreadsheet (strings coerced like Sheets
// unless the cell has the text format), Properties, Lock, HMAC
// ═══════════════════════════════════════════════════════════════

function createSpreadsheet() {
  const sheets = {};
  const inserts = [];

  function coerce(format, value) {
    if (format !== '@' && typeof value === 'string' && /^[0-9]+$/.test(value)) return Number(value);
    return value;
  }

  function sheetApi(s) {
    function cell(r, c) {
      const k = r + ':' + c;
      if (!s.formats[k]) s.formats[k] = 'AUTO';
      return k;
    }
    return {
      getLastRow: function() { return s.grid.length; },
      getLastColumn: function() {
        return s.grid.reduce(function(m, row) { return Math.max(m, row.length); }, 0);
      },
      getDataRange: function() {
        const cols = this.getLastColumn();
        return {
          getValues: function() {
            return s.grid.map(function(row) {
              const out = row.slice();
              while (out.length < cols) out.push('');
              return out;
            });
          }
        };
      },
      getRange: function(row, col, numRows, numCols) {
        numRows = numRows === undefined ? 1 : numRows;
        numCols = numCols === undefined ? 1 : numCols;
        return {
          getValues: function() {
            const out = [];
            for (let r = 0; r < numRows; r++) {
              const line = [];
              for (let c = 0; c < numCols; c++) {
                const rowArr = s.grid[row - 1 + r] || [];
                const v = rowArr[col - 1 + c];
                line.push(v === undefined ? '' : v);
              }
              out.push(line);
            }
            return out;
          },
          setNumberFormat: function(format) {
            for (let r = 0; r < numRows; r++) {
              for (let c = 0; c < numCols; c++) s.formats[cell(row + r, col + c)] = format;
            }
            return this;
          },
          setValue: function(value) {
            while (s.grid.length < row) s.grid.push([]);
            const k = cell(row, col);
            s.grid[row - 1][col - 1] = coerce(s.formats[k], value);
            return this;
          },
          setValues: function(values) {
            for (let r = 0; r < values.length; r++) {
              while (s.grid.length < row + r) s.grid.push([]);
              for (let c = 0; c < values[r].length; c++) {
                const k = cell(row + r, col + c);
                s.grid[row - 1 + r][col - 1 + c] = coerce(s.formats[k], values[r][c]);
              }
            }
            return this;
          }
        };
      }
    };
  }

  return {
    addSheet: function(name, headers, rows) {
      sheets[name] = {
        grid: [headers.slice()].concat((rows || []).map(function(r) { return r.slice(); })),
        formats: {}
      };
      return sheets[name];
    },
    removeSheet: function(name) { delete sheets[name]; },
    inserts: inserts,
    raw: function(name) { return sheets[name]; },
    snapshot: function(name) { return JSON.stringify(sheets[name] ? sheets[name].grid : null); },
    app: {
      getActiveSpreadsheet: function() {
        return {
          getSheetByName: function(name) { return sheets[name] ? sheetApi(sheets[name]) : null; },
          insertSheet: function(name) {
            inserts.push(name);
            throw new Error('UNEXPECTED_INSERT_SHEET: sheets must never be auto-created');
          }
        };
      }
    }
  };
}

function hmacHex(data, key) {
  return crypto.createHmac('sha256', key).update(data, 'utf8').digest('hex');
}

function createEnv() {
  const env = {
    nowMs: NOW_MS,
    props: {
      TELEGRAM_ENABLED: 'true',
      TELEGRAM_GATEWAY_SECRET: SECRET,
      TELEGRAM_EXPECTED_BOT_ID: BOT_ID,
      WHATSAPP_GATEWAY_SECRET: WA_SECRET
    },
    propsThrow: false,
    lockFail: false,
    sheet: createSpreadsheet()
  };

  const sandbox = vm.createContext({ console: console });
  sandbox.Clock = { now: function() { return new Date(env.nowMs); } };
  sandbox.PropertiesService = {
    getScriptProperties: function() {
      if (env.propsThrow) throw new Error('PROPERTIES_DOWN');
      return { getProperty: function(key) { return env.props[key]; } };
    }
  };
  sandbox.LockService = {
    getScriptLock: function() {
      return {
        waitLock: function() { if (env.lockFail) throw new Error('LOCK_BUSY'); },
        releaseLock: function() {}
      };
    }
  };
  sandbox.SpreadsheetApp = env.sheet.app;
  sandbox.Utilities = {
    Charset: { UTF_8: 'UTF-8' },
    computeHmacSha256Signature: function(data, key) {
      const bytes = crypto.createHmac('sha256', key).update(data, 'utf8').digest();
      return Array.from(bytes).map(function(b) { return b > 127 ? b - 256 : b; });
    }
  };

  function load(rel, name) {
    const src = fs.readFileSync(path.join(ROOT, rel), 'utf8');
    vm.runInContext(src + '\nthis.' + name + ' = ' + name + ';', sandbox, { filename: rel });
  }
  load('Result.js', 'Result');
  load('Utils/PhoneUtils.js', 'PhoneUtils');
  load('Domain/Validators.js', 'Validators');
  load('Utils/ULID.js', 'ULID');
  load('Utils/IdGenerator.js', 'IdGenerator');
  load('Infrastructure/Lock.js', 'Lock');
  load('Infrastructure/GoogleSheets.js', 'GoogleSheets');
  load('Repositories/ChannelBindingRepository.js', 'ChannelBindingRepository');
  load('Domain/PatientInteractiveIntentMap.js', 'PatientInteractiveIntentMap');
  load('Infrastructure/TelegramAdapter.js', 'TelegramAdapter');
  load('Application/ChannelIdentityService.js', 'ChannelIdentityService');

  env.sandbox = sandbox;
  env.repo = sandbox.ChannelBindingRepository;
  env.adapter = sandbox.TelegramAdapter;
  env.identity = sandbox.ChannelIdentityService;
  env.sheet.addSheet(env.repo.SHEET_NAME, env.repo.HEADERS);
  env.sheet.addSheet('Conversations', ['phone', 'state'], [[PHONE, 'BOOKED']]);
  return env;
}

// ── event / envelope builders ────────────────────────────────

function baseEvent(extra) {
  const event = {
    channel: 'TELEGRAM',
    provider: 'TELEGRAM_BOT',
    botId: BOT_ID,
    eventType: 'MESSAGE',
    messageId: 'tg_' + CHAT_A + '_70',
    externalId: CHAT_A,
    fromId: CHAT_A,
    messageType: 'TEXT',
    text: 'مرحبا',
    timestampMs: NOW_MS - 1000
  };
  Object.keys(extra || {}).forEach(function(k) { event[k] = extra[k]; });
  return event;
}

function envelopeFor(event, overrides) {
  const o = overrides || {};
  return {
    gatewayVersion: o.gatewayVersion === undefined ? 'v1' : o.gatewayVersion,
    gatewayTimestampMs: o.gatewayTimestampMs === undefined ? NOW_MS : o.gatewayTimestampMs,
    signature: o.signature === undefined ? hmacHex(JSON.stringify(event), o.secret || SECRET) : o.signature,
    event: event
  };
}

function post(envelope) {
  return { postData: { contents: typeof envelope === 'string' ? envelope : JSON.stringify(envelope) } };
}

function parse(env, event, overrides) {
  return env.adapter.parseIncomingPayload(post(envelopeFor(event, overrides)));
}

function contactEvent(env, contact, extra) {
  return parse(env, baseEvent(Object.assign({
    messageType: 'CONTACT', text: undefined, messageId: 'tg_' + CHAT_A + '_71', contact: contact
  }, extra || {})));
}

// ═══════════════════════════════════════════════════════════════
// Runner
// ═══════════════════════════════════════════════════════════════

const tests = [];
function test(name, fn) { tests.push({ name: name, fn: fn }); }

// ─────────────────────────────────────────────────────────────
// A — TelegramAdapter
// ─────────────────────────────────────────────────────────────

test('T2-A1 — a valid TEXT event is normalized, carries no phone, and keeps the exact text', function() {
  const env = createEnv();
  const e = parse(env, baseEvent());
  assert.ok(e, 'must parse');
  assert.strictEqual(e.eventType, 'MESSAGE');
  assert.strictEqual(e.channel, 'TELEGRAM');
  assert.strictEqual(e.provider, 'TELEGRAM_BOT');
  assert.strictEqual(e.externalId, CHAT_A);
  assert.strictEqual(e.fromId, CHAT_A);
  assert.strictEqual(e.message, 'مرحبا');
  assert.strictEqual(e.messageId, 'tg_' + CHAT_A + '_70');
  assert.strictEqual(e.contact, null);
  assert.strictEqual(Object.prototype.hasOwnProperty.call(e, 'phone'), false, 'identity is never decided by the adapter');
});

test('T2-A2 — patient buttons map to the unified commands', function() {
  const env = createEnv();
  const expected = {
    HAMZAWE_CONFIRM: '1', HAMZAWE_CHANGE: '2', HAMZAWE_CANCEL: '3',
    HAMZAWE_DECLINE: '2', HAMZAWE_START_BOOKING: 'START_BOOKING'
  };
  Object.keys(expected).forEach(function(id) {
    const e = parse(env, baseEvent({ messageType: 'BUTTON', text: undefined, buttonPayload: id, messageId: 'tg_cb_5551' }));
    assert.ok(e, id);
    assert.strictEqual(e.message, expected[id], id);
    assert.strictEqual(e.buttonPayload, id);
  });
});

test('T2-A3 — doctor / unknown / prefixed button ids are rejected (Doctor Control never reaches Telegram)', function() {
  const env = createEnv();
  ['DOCTOR_CONFIRM', 'DOCTOR_VIEW_SCHEDULE', 'DOCTOR_REPORTS', '/hz HAMZAWE_CONFIRM', 'hamzawe_confirm', '', 'constructor', '__proto__', 'toString'].forEach(function(id) {
    const e = parse(env, baseEvent({ messageType: 'BUTTON', text: undefined, buttonPayload: id, messageId: 'tg_cb_5552' }));
    assert.strictEqual(e, null, 'must reject button ' + JSON.stringify(id));
  });
});

test('T2-A4 — an owned contact is accepted with a digits-only phone and an empty canonical message', function() {
  const env = createEnv();
  const e = contactEvent(env, { phone: PHONE, userId: CHAT_A });
  assert.ok(e);
  assert.strictEqual(e.message, '');
  assert.deepStrictEqual(JSON.parse(JSON.stringify(e.contact)), { phone: PHONE, ownedBySender: true });
});

test('T2-A5 — ownership is true ONLY when contact.userId equals the sender', function() {
  const env = createEnv();
  [
    { userId: CHAT_B }, { userId: '' }, { userId: undefined }, { userId: 'abc' },
    { userId: -5 }, { userId: 0 }, { userId: null }, { userId: '1222367779 ' }
  ].forEach(function(c) {
    const e = contactEvent(env, { phone: PHONE, userId: c.userId });
    assert.ok(e, JSON.stringify(c));
    assert.strictEqual(e.contact.ownedBySender, false, 'userId=' + JSON.stringify(c.userId));
  });
  // A numeric userId equal to the sender is accepted (JSON numbers happen).
  assert.strictEqual(contactEvent(env, { phone: PHONE, userId: Number(CHAT_A) }).contact.ownedBySender, true);
});

test('T2-A6 — contact phone cleaning: any formatting becomes digits only; bad lengths become empty', function() {
  const env = createEnv();
  const a = env.adapter;
  assert.strictEqual(a.normalizeContactPhone('+964 785-720(9784)'), PHONE);
  assert.strictEqual(a.normalizeContactPhone('964 785 7209784'), PHONE);
  assert.strictEqual(a.normalizeContactPhone(Number(PHONE)), PHONE);
  assert.strictEqual(a.normalizeContactPhone('1234567'), '');
  assert.strictEqual(a.normalizeContactPhone('1'.repeat(16)), '');
  assert.strictEqual(a.normalizeContactPhone('abcdefghij'), '');
  [null, undefined, {}, [], true].forEach(function(v) {
    assert.strictEqual(a.normalizeContactPhone(v), '');
  });
  assert.strictEqual(a.normalizeContactPhone('12345678'), '12345678');
  assert.strictEqual(a.normalizeContactPhone('1'.repeat(15)), '1'.repeat(15));
});

test('T2-A7 — an unparsable contact phone still yields an event (so the user can be told), but empty', function() {
  const env = createEnv();
  const e = contactEvent(env, { phone: '12', userId: CHAT_A });
  assert.ok(e);
  assert.deepStrictEqual(JSON.parse(JSON.stringify(e.contact)), { phone: '', ownedBySender: true });
});

test('T2-A8 — envelope failures return null: version, age (both directions), signature, tampering', function() {
  const env = createEnv();
  const ev = baseEvent();
  assert.strictEqual(parse(env, ev, { gatewayVersion: 'v2' }), null);
  assert.strictEqual(parse(env, ev, { gatewayTimestampMs: NOW_MS - 5 * 60 * 1000 - 1 }), null);
  assert.strictEqual(parse(env, ev, { gatewayTimestampMs: NOW_MS + 5 * 60 * 1000 + 1 }), null);
  assert.ok(parse(env, ev, { gatewayTimestampMs: NOW_MS - 5 * 60 * 1000 }), 'exactly at the limit is accepted');
  assert.strictEqual(parse(env, ev, { gatewayTimestampMs: 'x' }), null);
  assert.strictEqual(parse(env, ev, { signature: 'a'.repeat(64) }), null);
  assert.strictEqual(parse(env, ev, { signature: '' }), null);
  assert.strictEqual(parse(env, ev, { secret: 'another-secret' }), null);
  const tampered = envelopeFor(ev);
  tampered.event.text = 'تعديل بعد التوقيع';
  assert.strictEqual(env.adapter.parseIncomingPayload(post(tampered)), null);
});

test('T2-A9 — channel isolation: an envelope signed with the WhatsApp secret is rejected', function() {
  const env = createEnv();
  assert.strictEqual(parse(env, baseEvent(), { secret: WA_SECRET }), null);
});

test('T2-A10 — configuration is fail-closed: missing secret, missing/wrong bot id', function() {
  let env = createEnv();
  delete env.props.TELEGRAM_GATEWAY_SECRET;
  assert.strictEqual(parse(env, baseEvent()), null);
  env = createEnv();
  delete env.props.TELEGRAM_EXPECTED_BOT_ID;
  assert.strictEqual(parse(env, baseEvent()), null);
  env = createEnv();
  assert.strictEqual(parse(env, baseEvent({ botId: '999' })), null);
  assert.strictEqual(parse(env, baseEvent({ botId: undefined })), null);
  env = createEnv();
  env.propsThrow = true;
  assert.strictEqual(parse(env, baseEvent()), null);
});

test('T2-A11 — event shape rules: channel, type, private chat only, id formats, timestamp, text', function() {
  const env = createEnv();
  assert.strictEqual(parse(env, baseEvent({ channel: 'WHATSAPP' })), null);
  assert.strictEqual(parse(env, baseEvent({ eventType: 'STATUS' })), null);
  assert.strictEqual(parse(env, baseEvent({ messageType: 'IMAGE' })), null);
  assert.strictEqual(parse(env, baseEvent({ fromId: CHAT_B })), null, 'chat must equal sender (private chats only)');
  assert.strictEqual(parse(env, baseEvent({ externalId: '-1001234567890', fromId: '-1001234567890' })), null, 'groups rejected');
  assert.strictEqual(parse(env, baseEvent({ externalId: 'abc', fromId: 'abc' })), null);
  assert.strictEqual(parse(env, baseEvent({ externalId: '', fromId: '' })), null);
  ['wamid.ABC', 'tg_', 'tg_x_y', 'TG_1_2', 'tg_1_2_3', '', 'tg_' + '1'.repeat(90)].forEach(function(id) {
    assert.strictEqual(parse(env, baseEvent({ messageId: id })), null, 'messageId=' + id.slice(0, 30));
  });
  assert.ok(parse(env, baseEvent({ messageId: 'tg_cb_123456789' })), 'callback id format is valid');
  [0, -1, 'x', null, undefined].forEach(function(ts) {
    assert.strictEqual(parse(env, baseEvent({ timestampMs: ts })), null, 'timestamp=' + ts);
  });
  assert.strictEqual(parse(env, baseEvent({ text: 5 })), null);
  assert.strictEqual(parse(env, baseEvent({ text: 'x'.repeat(4097) })), null);
  assert.ok(parse(env, baseEvent({ text: 'x'.repeat(4096) })));
  assert.strictEqual(parse(env, baseEvent({ messageType: 'CONTACT', contact: null })), null);
  assert.strictEqual(parse(env, baseEvent({ messageType: 'CONTACT', contact: 'x' })), null);
});

test('T2-A12 — the activation flag is on only for the literal string true; any failure means off', function() {
  const env = createEnv();
  assert.strictEqual(env.adapter.isEnabled(), true);
  ['TRUE', 'True', '1', 'yes', ' true', 'true ', '', 'false', undefined].forEach(function(v) {
    env.props.TELEGRAM_ENABLED = v;
    assert.strictEqual(env.adapter.isEnabled(), false, 'value=' + JSON.stringify(v));
  });
  env.props.TELEGRAM_ENABLED = 'true';
  env.propsThrow = true;
  assert.strictEqual(env.adapter.isEnabled(), false);
});

test('T2-A13 — parseIncomingPayload never throws on garbage input', function() {
  const env = createEnv();
  [undefined, null, {}, { postData: null }, { postData: {} }, post('not json'), post('null'), post('[]'),
    post('{"event":null}'), post('{"event":5,"gatewayVersion":"v1"}'), post('"x"')].forEach(function(input) {
    assert.strictEqual(env.adapter.parseIncomingPayload(input), null);
  });
});

// ─────────────────────────────────────────────────────────────
// B — ChannelBindingRepository
// ─────────────────────────────────────────────────────────────

function activeRows(env) {
  return env.sheet.raw(env.repo.SHEET_NAME).grid.slice(1).filter(function(r) { return r[4] === 'ACTIVE'; });
}

test('T2-B1 — fail-closed: a missing sheet is reported, never auto-created', function() {
  const env = createEnv();
  env.sheet.removeSheet(env.repo.SHEET_NAME);
  const find = env.repo.findActiveByExternalId('TELEGRAM', CHAT_A);
  assert.strictEqual(find.ok, false);
  assert.strictEqual(find.error.code, 'CHANNEL_BINDINGS_SCHEMA_MISSING');
  const bind = env.repo.bindExclusive('TELEGRAM', PHONE, CHAT_A);
  assert.strictEqual(bind.ok, false);
  assert.strictEqual(bind.error.code, 'CHANNEL_BINDINGS_SCHEMA_MISSING');
  assert.strictEqual(env.sheet.raw(env.repo.SHEET_NAME), undefined);
  assert.deepStrictEqual(env.sheet.inserts, [], 'no attempt to create the sheet may even be made');
});

test('T2-B2 — fail-closed: a missing column is reported with its name', function() {
  const env = createEnv();
  env.sheet.addSheet(env.repo.SHEET_NAME, env.repo.HEADERS.filter(function(h) { return h !== 'revoked_at'; }));
  const r = env.repo.findActiveByPhone('TELEGRAM', PHONE);
  assert.strictEqual(r.ok, false);
  assert.strictEqual(r.error.code, 'CHANNEL_BINDINGS_SCHEMA_MISSING');
  assert.deepStrictEqual(JSON.parse(JSON.stringify(r.error.details)).missing, ['revoked_at']);
});

test('T2-B3 — a new binding is stored as text with a CBND_ id and the Clock instant', function() {
  const env = createEnv();
  const r = env.repo.bindExclusive('TELEGRAM', PHONE, CHAT_A);
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.data.created, true);
  assert.strictEqual(r.data.revoked, 0);
  assert.ok(/^CBND_/.test(r.data.binding.bindingId));
  assert.strictEqual(r.data.binding.boundAt, new Date(NOW_MS).toISOString());
  const row = env.sheet.raw(env.repo.SHEET_NAME).grid[1];
  assert.strictEqual(typeof row[1], 'string', 'phone must stay a string (text format applied)');
  assert.strictEqual(row[1], PHONE);
  assert.strictEqual(typeof row[3], 'string');
  assert.strictEqual(env.repo.findActiveByExternalId('TELEGRAM', CHAT_A).data.phone, PHONE);
  assert.strictEqual(env.repo.findActiveByPhone('TELEGRAM', PHONE).data.externalId, CHAT_A);
});

test('T2-B4 — binding the same pair again is idempotent (no new row, nothing revoked)', function() {
  const env = createEnv();
  env.repo.bindExclusive('TELEGRAM', PHONE, CHAT_A);
  const again = env.repo.bindExclusive('TELEGRAM', PHONE, CHAT_A);
  assert.strictEqual(again.ok, true);
  assert.strictEqual(again.data.created, false);
  assert.strictEqual(again.data.revoked, 0);
  assert.strictEqual(env.sheet.raw(env.repo.SHEET_NAME).grid.length, 2);
});

test('T2-B5 — the same phone from a NEW Telegram account revokes the old binding (identity is the phone)', function() {
  const env = createEnv();
  env.repo.bindExclusive('TELEGRAM', PHONE, CHAT_A);
  const moved = env.repo.bindExclusive('TELEGRAM', PHONE, CHAT_B);
  assert.strictEqual(moved.data.created, true);
  assert.strictEqual(moved.data.revoked, 1);
  assert.strictEqual(env.repo.findActiveByExternalId('TELEGRAM', CHAT_A).data, null);
  assert.strictEqual(env.repo.findActiveByExternalId('TELEGRAM', CHAT_B).data.phone, PHONE);
  const grid = env.sheet.raw(env.repo.SHEET_NAME).grid;
  assert.strictEqual(grid.length, 3, 'revoke keeps the history row');
  assert.strictEqual(grid[1][4], 'REVOKED');
  assert.strictEqual(grid[1][6], new Date(NOW_MS).toISOString());
  assert.strictEqual(activeRows(env).length, 1);
});

test('T2-B6 — the same Telegram account with a NEW phone revokes the old binding', function() {
  const env = createEnv();
  env.repo.bindExclusive('TELEGRAM', PHONE, CHAT_A);
  const moved = env.repo.bindExclusive('TELEGRAM', OTHER_PHONE, CHAT_A);
  assert.strictEqual(moved.data.revoked, 1);
  assert.strictEqual(env.repo.findActiveByPhone('TELEGRAM', PHONE).data, null);
  assert.strictEqual(env.repo.findActiveByPhone('TELEGRAM', OTHER_PHONE).data.externalId, CHAT_A);
  assert.strictEqual(activeRows(env).length, 1);
});

test('T2-B7 — duplicate ACTIVE rows for one pair collapse to the first; the rest are revoked', function() {
  const env = createEnv();
  const sheet = env.sheet.raw(env.repo.SHEET_NAME);
  sheet.grid.push(['CBND_1', PHONE, 'TELEGRAM', CHAT_A, 'ACTIVE', 'x', '']);
  sheet.grid.push(['CBND_2', PHONE, 'TELEGRAM', CHAT_A, 'ACTIVE', 'x', '']);
  const r = env.repo.bindExclusive('TELEGRAM', PHONE, CHAT_A);
  assert.strictEqual(r.data.created, false);
  assert.strictEqual(r.data.binding.bindingId, 'CBND_1');
  assert.strictEqual(r.data.revoked, 1);
  assert.strictEqual(activeRows(env).length, 1);
});

test('T2-B8 — numeric-typed cells (Sheets coercion) are read back as strings', function() {
  const env = createEnv();
  env.sheet.raw(env.repo.SHEET_NAME).grid.push(['CBND_9', Number(PHONE), 'TELEGRAM', Number(CHAT_A), 'ACTIVE', 'x', '']);
  const byAddress = env.repo.findActiveByExternalId('TELEGRAM', CHAT_A);
  assert.strictEqual(byAddress.data.phone, PHONE);
  assert.strictEqual(typeof byAddress.data.phone, 'string');
  assert.strictEqual(env.repo.findActiveByPhone('TELEGRAM', PHONE).data.externalId, CHAT_A);
});

test('T2-B9 — other channels and REVOKED rows are never matched or touched', function() {
  const env = createEnv();
  const sheet = env.sheet.raw(env.repo.SHEET_NAME);
  sheet.grid.push(['CBND_A', PHONE, 'OTHER', CHAT_A, 'ACTIVE', 'x', '']);
  sheet.grid.push(['CBND_B', PHONE, 'TELEGRAM', CHAT_A, 'REVOKED', 'x', 'y']);
  assert.strictEqual(env.repo.findActiveByExternalId('TELEGRAM', CHAT_A).data, null);
  const before = JSON.stringify(sheet.grid.slice(1));
  const r = env.repo.bindExclusive('TELEGRAM', PHONE, CHAT_B);
  assert.strictEqual(r.data.revoked, 0);
  assert.strictEqual(JSON.stringify(sheet.grid.slice(1, 3)), before, 'foreign-channel and revoked rows are unchanged');
});

test('T2-B10 — invalid arguments are rejected before any sheet access', function() {
  const env = createEnv();
  const before = env.sheet.snapshot(env.repo.SHEET_NAME);
  [['', PHONE, CHAT_A], ['TELEGRAM', '+9647857209784', CHAT_A], ['TELEGRAM', PHONE, '-100'], ['TELEGRAM', PHONE, ''], ['TELEGRAM', 5, CHAT_A]].forEach(function(args) {
    const r = env.repo.bindExclusive(args[0], args[1], args[2]);
    assert.strictEqual(r.ok, false, JSON.stringify(args));
    assert.strictEqual(r.error.code, 'INVALID_ARGUMENT');
  });
  assert.strictEqual(env.repo.findActiveByExternalId('TELEGRAM', 'abc').error.code, 'INVALID_ARGUMENT');
  assert.strictEqual(env.repo.findActiveByPhone('TELEGRAM', 'abc').error.code, 'INVALID_ARGUMENT');
  assert.strictEqual(env.sheet.snapshot(env.repo.SHEET_NAME), before);
});

test('T2-B11 — a lock timeout is returned as a failure and nothing is written', function() {
  const env = createEnv();
  env.lockFail = true;
  const before = env.sheet.snapshot(env.repo.SHEET_NAME);
  const r = env.repo.bindExclusive('TELEGRAM', PHONE, CHAT_A);
  assert.strictEqual(r.ok, false);
  assert.strictEqual(r.error.code, 'LOCK_TIMEOUT');
  assert.strictEqual(env.sheet.snapshot(env.repo.SHEET_NAME), before);
});

test('T2-B12 — a sheet read failure is a failure result, not an empty answer', function() {
  const env = createEnv();
  env.sandbox.GoogleSheets.queryRows = function() { throw new Error('SHEETS_DOWN'); };
  const r = env.repo.findActiveByExternalId('TELEGRAM', CHAT_A);
  assert.strictEqual(r.ok, false);
  assert.strictEqual(r.error.code, 'CHANNEL_BINDINGS_READ_FAILED');
});

test('T2-B13 — partial failure is safe: if the append fails after revoke, no two ACTIVE rows remain', function() {
  const env = createEnv();
  env.repo.bindExclusive('TELEGRAM', PHONE, CHAT_A);
  env.sandbox.GoogleSheets.appendRow = function() { throw new Error('APPEND_FAILED'); };
  const r = env.repo.bindExclusive('TELEGRAM', PHONE, CHAT_B);
  assert.strictEqual(r.ok, false);
  assert.strictEqual(r.error.code, 'UNEXPECTED_ERROR');
  assert.strictEqual(activeRows(env).length, 0, 'user simply has to share the number again');
});

// ─────────────────────────────────────────────────────────────
// C — ChannelIdentityService
// ─────────────────────────────────────────────────────────────

function textEvent(env, chat, extra) {
  return parse(env, baseEvent(Object.assign({ externalId: chat, fromId: chat, messageId: 'tg_' + chat + '_80' }, extra || {})));
}

test('T2-C1 — unbound text: contact prompt, not routed, and NO state is created anywhere', function() {
  const env = createEnv();
  const before = env.sheet.snapshot(env.repo.SHEET_NAME) + env.sheet.snapshot('Conversations');
  const r = env.identity.resolve(textEvent(env, CHAT_A));
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.data.status, 'CONTACT_REQUIRED');
  assert.strictEqual(r.data.route, false);
  assert.strictEqual(Object.prototype.hasOwnProperty.call(r.data, 'phone'), false);
  assert.ok(r.data.reply && r.data.reply.length > 10);
  assert.strictEqual(r.data.deliveryOptions.requestContact.buttonLabel, 'مشاركة رقمي');
  assert.strictEqual(env.sheet.snapshot(env.repo.SHEET_NAME) + env.sheet.snapshot('Conversations'), before);
});

test('T2-C2 — an unbound button press is treated the same way', function() {
  const env = createEnv();
  const e = parse(env, baseEvent({ messageType: 'BUTTON', text: undefined, buttonPayload: 'HAMZAWE_CONFIRM', messageId: 'tg_cb_77' }));
  const r = env.identity.resolve(e);
  assert.strictEqual(r.data.status, 'CONTACT_REQUIRED');
  assert.strictEqual(r.data.route, false);
});

test('T2-C3 — an owned contact binds the phone and routes (BOUND_NOW); the phone is the WhatsApp-format identity', function() {
  const env = createEnv();
  const r = env.identity.resolve(contactEvent(env, { phone: '+964 785 720 9784', userId: CHAT_A }));
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.data.status, 'BOUND_NOW');
  assert.strictEqual(r.data.route, true);
  assert.strictEqual(r.data.phone, PHONE, 'must equal the 13-digit WhatsApp-format phone stored in the slot sheet');
  assert.strictEqual(r.data.created, true);
  assert.strictEqual(env.repo.findActiveByExternalId('TELEGRAM', CHAT_A).data.phone, PHONE);
});

test('T2-C4 — SOMEONE ELSE\'S contact is rejected: no binding, no routing, prompt again', function() {
  const env = createEnv();
  const before = env.sheet.snapshot(env.repo.SHEET_NAME);
  const r = env.identity.resolve(contactEvent(env, { phone: OTHER_PHONE, userId: CHAT_B }));
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.data.status, 'CONTACT_REJECTED');
  assert.strictEqual(r.data.route, false);
  assert.ok(/لا يخص حسابك/.test(r.data.reply));
  assert.ok(r.data.deliveryOptions.requestContact);
  assert.strictEqual(env.sheet.snapshot(env.repo.SHEET_NAME), before, 'nothing may be written');
});

test('T2-C5 — a contact without a user id (not a Telegram user) is rejected', function() {
  const env = createEnv();
  const r = env.identity.resolve(contactEvent(env, { phone: OTHER_PHONE, userId: '' }));
  assert.strictEqual(r.data.status, 'CONTACT_REJECTED');
  assert.strictEqual(activeRows(env).length, 0);
});

test('T2-C6 — an unreadable phone is rejected with its own message', function() {
  const env = createEnv();
  const r = env.identity.resolve(contactEvent(env, { phone: '12', userId: CHAT_A }));
  assert.strictEqual(r.data.status, 'CONTACT_REJECTED');
  assert.ok(/تعذّر قراءة الرقم/.test(r.data.reply));
  assert.strictEqual(activeRows(env).length, 0);
});

test('T2-C7 — defense in depth: a hand-built event with ownedBySender but fromId != externalId is rejected', function() {
  const env = createEnv();
  const forged = {
    channel: 'TELEGRAM', externalId: CHAT_A, fromId: CHAT_B, messageType: 'CONTACT', message: '',
    contact: { phone: PHONE, ownedBySender: true }
  };
  const r = env.identity.resolve(forged);
  assert.strictEqual(r.data.status, 'CONTACT_REJECTED');
  assert.strictEqual(activeRows(env).length, 0);
  const forged2 = Object.assign({}, forged, { fromId: CHAT_A, contact: { phone: PHONE, ownedBySender: 'true' } });
  assert.strictEqual(env.identity.resolve(forged2).data.status, 'CONTACT_REJECTED', 'ownedBySender must be exactly true');
});

test('T2-C8 — a bound address routes with the stored phone (BOUND), and the text is untouched', function() {
  const env = createEnv();
  env.identity.resolve(contactEvent(env, { phone: PHONE, userId: CHAT_A }));
  const r = env.identity.resolve(textEvent(env, CHAT_A, { text: 'حجز' }));
  assert.strictEqual(r.data.status, 'BOUND');
  assert.strictEqual(r.data.route, true);
  assert.strictEqual(r.data.phone, PHONE);
  assert.ok(/^CBND_/.test(r.data.bindingId));
});

test('T2-C9 — switching Telegram account keeps the identity: the old chat must share again, the new one is bound', function() {
  const env = createEnv();
  env.identity.resolve(contactEvent(env, { phone: PHONE, userId: CHAT_A }));
  const switched = env.identity.resolve(parse(env, baseEvent({
    messageType: 'CONTACT', text: undefined, externalId: CHAT_B, fromId: CHAT_B,
    messageId: 'tg_' + CHAT_B + '_5', contact: { phone: PHONE, userId: CHAT_B }
  })));
  assert.strictEqual(switched.data.status, 'BOUND_NOW');
  assert.strictEqual(switched.data.phone, PHONE);
  assert.strictEqual(switched.data.revoked, 1);
  assert.strictEqual(env.identity.resolve(textEvent(env, CHAT_A)).data.status, 'CONTACT_REQUIRED');
  assert.strictEqual(env.identity.resolve(textEvent(env, CHAT_B)).data.phone, PHONE);
});

test('T2-C10 — repository failures propagate: nothing is routed (fail-closed)', function() {
  const env = createEnv();
  env.sheet.removeSheet(env.repo.SHEET_NAME);
  const text = env.identity.resolve(textEvent(env, CHAT_A));
  assert.strictEqual(text.ok, false);
  assert.strictEqual(text.error.code, 'CHANNEL_BINDINGS_SCHEMA_MISSING');
  const contact = env.identity.resolve(contactEvent(env, { phone: PHONE, userId: CHAT_A }));
  assert.strictEqual(contact.ok, false);
});

test('T2-C11 — invalid input events are failures, never a routing decision', function() {
  const env = createEnv();
  [null, undefined, {}, { channel: 'WHATSAPP', externalId: CHAT_A }, { channel: 'TELEGRAM' },
    { channel: 'TELEGRAM', externalId: 'abc' }, { channel: 'TELEGRAM', externalId: 5 }].forEach(function(ev) {
    const r = env.identity.resolve(ev);
    assert.strictEqual(r.ok, false, JSON.stringify(ev));
    assert.strictEqual(r.error.code, 'INVALID_CHANNEL_EVENT');
  });
});

test('T2-C12 — a corrupt binding row is never routed on: the user is asked to share the number again', function() {
  const env = createEnv();
  env.sheet.raw(env.repo.SHEET_NAME).grid.push(['CBND_X', 'abc', 'TELEGRAM', CHAT_A, 'ACTIVE', 'x', '']);
  const r = env.identity.resolve(textEvent(env, CHAT_A));
  assert.strictEqual(r.data.status, 'CONTACT_REQUIRED');
  assert.strictEqual(r.data.route, false);
});

test('T2-C13 — the identity flow never touches Conversations (state is still one row per phone)', function() {
  const env = createEnv();
  const before = env.sheet.snapshot('Conversations');
  env.identity.resolve(textEvent(env, CHAT_A));
  env.identity.resolve(contactEvent(env, { phone: PHONE, userId: CHAT_A }));
  env.identity.resolve(textEvent(env, CHAT_A));
  env.identity.resolve(contactEvent(env, { phone: OTHER_PHONE, userId: CHAT_B }));
  assert.strictEqual(env.sheet.snapshot('Conversations'), before);
});

// ─────────────────────────────────────────────────────────────
// D — Structural
// ─────────────────────────────────────────────────────────────

function code(rel) { return stripComments(fs.readFileSync(path.join(ROOT, rel), 'utf8')); }

const NEW_FILES = [
  'Infrastructure/TelegramAdapter.js',
  'Repositories/ChannelBindingRepository.js',
  'Application/ChannelIdentityService.js'
];

test('T2-D1 — layering: Application knows no platform; Repository knows only GoogleSheets/Lock; Adapter never reaches Telegram itself (T4: only the Hub)', function() {
  const app = code('Application/ChannelIdentityService.js');
  [/PropertiesService/, /UrlFetchApp/, /SpreadsheetApp/, /LockService/, /CalendarApp/, /WhatsAppAdapter/, /TelegramAdapter/, /api\.telegram\.org/i].forEach(function(rx) {
    assert.strictEqual(rx.test(app), false, 'Application must not reference ' + rx);
  });
  const repo = code('Repositories/ChannelBindingRepository.js');
  [/SpreadsheetApp/, /LockService/, /PropertiesService/, /UrlFetchApp/, /WhatsAppAdapter/].forEach(function(rx) {
    assert.strictEqual(rx.test(repo), false, 'Repository must not reference ' + rx);
  });
  assert.ok(/GoogleSheets\./.test(repo) && /Lock\.runExclusive/.test(repo));
  const adapter = code('Infrastructure/TelegramAdapter.js');
  [/api\.telegram\.org/i, /SpreadsheetApp/, /WhatsAppAdapter/, /DOCTOR_/, /GoogleSheets/].forEach(function(rx) {
    assert.strictEqual(rx.test(adapter), false, 'Adapter must not reference ' + rx);
  });
  // T4 added outbound: UrlFetchApp may appear, but only for the Hub send.
  assert.strictEqual((adapter.match(/UrlFetchApp/g) || []).length, 1, 'a single Hub fetch call site');
});

test('T2-D2 — CAS-009: no new file reads the current time directly', function() {
  NEW_FILES.forEach(function(rel) {
    const src = code(rel);
    assert.strictEqual(/new\s+Date\s*\(\s*\)|Date\.now\s*\(|\+\s*new\s+Date\b(?!\s*\()/.test(src), false, rel);
  });
});

test('T2-D3 — Webhook and Router reference none of the identity components directly (T4 wires them only through TelegramWebhook)', function() {
  ['Webhook.js', 'Core/Router.js'].forEach(function(rel) {
    const src = code(rel);
    assert.strictEqual(/TelegramAdapter|ChannelIdentityService|ChannelBindingRepository/.test(src), false, rel);
  });
});

test('T2-D4 — the WhatsApp side stays channel-blind: no Telegram reference in its adapter or the WhatsApp gateway worker', function() {
  ['Infrastructure/WhatsAppAdapter.js', 'gateway/cloudflare-worker.mjs'].forEach(function(rel) {
    assert.strictEqual(/TELEGRAM|Telegram|telegram/.test(fs.readFileSync(path.join(ROOT, rel), 'utf8')), false, rel);
  });
});

test('T2-D5 — evaluation-order independence: each new file loads alone without any other global', function() {
  NEW_FILES.forEach(function(rel) {
    const sandbox = vm.createContext({});
    const src = fs.readFileSync(path.join(ROOT, rel), 'utf8');
    assert.doesNotThrow(function() { vm.runInContext(src, sandbox, { filename: rel }); }, rel);
  });
});

test('T2-D6 — documented sheet contract: HEADERS and statuses', function() {
  const env = createEnv();
  assert.deepStrictEqual(Array.from(env.repo.HEADERS),
    ['bindingId', 'phone', 'channel', 'external_id', 'status', 'bound_at', 'revoked_at']);
  assert.strictEqual(env.repo.SHEET_NAME, 'ChannelBindings');
  assert.strictEqual(env.repo.STATUS.ACTIVE, 'ACTIVE');
  assert.strictEqual(env.repo.STATUS.REVOKED, 'REVOKED');
});

let failures = 0;
tests.forEach(function(entry) {
  try {
    entry.fn();
    console.log('PASS:', entry.name);
  } catch (error) {
    failures += 1;
    console.error('FAIL:', entry.name);
    console.error(error.stack || error.message);
  }
});

if (failures > 0) process.exit(1);
console.log('\n' + tests.length + '/' + tests.length + ' tests passed');
