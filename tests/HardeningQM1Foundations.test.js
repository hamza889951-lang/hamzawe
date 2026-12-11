'use strict';

/**
 * HardeningQM1Foundations.test.js — QM-1 / Package P1 (Foundations)
 *
 * CONTRACT: HAMZAWE-QM1-QUEUE-MANAGEMENT-v1 (§7.4 P1; amended by §14.4 T-1).
 * Acceptance criteria covered: QM-27, QM-28, QM-29 (+ the P1 card's
 * Cache and structural requirements).
 *
 *   QM-27  SHA-256 / HMAC-SHA256 known vectors, constant-time comparison,
 *          Base64Url that preserves Arabic            -> QueueCrypto
 *   QM-28  bk changes with slot_id / phone / calendar_event_id and does NOT
 *          change with status or *_reserved, and is delimiter-safe
 *                                                     -> QueueBookingToken
 *   QM-29  isOwnerContext truth table (empty / different / matching)
 *                                                     -> QueueOwnerContext
 *   P1 card: QueueCache caps TTL at 21600 s and returns Result.fail instead of
 *          throwing; randomness comes from Utilities.getUuid(), never
 *          Math.random.
 *
 * The real production files are loaded unmodified into a vm sandbox. Apps
 * Script services are replaced by Node stubs that mimic the behaviours the
 * code depends on (SIGNED digest bytes, '='-padded web-safe Base64 that is
 * strict on decode, empty HMAC keys rejected). Behaviour on the real Apps
 * Script runtime is UNTESTED until the staging protocol (see delivery report).
 *
 * Package P0 (tests/qm1/_stubs.js etc.) is not merged yet, so this file carries
 * its own minimal stubs; switch to the shared ones when P0 lands.
 */

const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.resolve(__dirname, '..');

const FILES = {
  QueueCrypto: 'Infrastructure/QueueCrypto.js',
  QueueCache: 'Infrastructure/QueueCache.js',
  QueueOwnerContext: 'Infrastructure/QueueOwnerContext.js',
  QueueBookingToken: 'Application/QueueBookingToken.js'
};

const tests = [];
function test(name, fn) { tests.push({ name: name, fn: fn }); }

function stripComments(source) {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/^\s*\/\/.*$/gm, '');
}

function jsonClone(value) { return JSON.parse(JSON.stringify(value)); }

function assertThrowsCode(fn, code, label) {
  let caught = null;
  try { fn(); } catch (e) { caught = e; }
  assert.ok(caught, label + ': expected an explicit error to be thrown');
  assert.strictEqual(caught.code, code, label + ': wrong error code (' + caught.message + ')');
}

// ── Apps Script stubs ─────────────────────────────────────────────────

function toSignedBytes(buffer) {
  return Array.from(buffer, function(b) { return b > 127 ? b - 256 : b; });
}

function createSandbox(mutate) {
  const sandbox = vm.createContext({ console: console });
  const state = {
    uuidCalls: 0,
    uuidFactory: function() { return crypto.randomUUID(); },
    activeEmail: 'owner@example.com',
    effectiveEmail: 'owner@example.com',
    activeThrows: false,
    effectiveThrows: false,
    cache: {},
    cacheCalls: [],
    cacheLastTtl: null,
    cacheUnavailable: false,
    cacheFail: { get: false, put: false, remove: false }
  };

  sandbox.Utilities = {
    DigestAlgorithm: { SHA_256: 'SHA_256' },
    Charset: { UTF_8: 'UTF_8' },
    computeDigest: function(algorithm, value, charset) {
      assert.strictEqual(algorithm, 'SHA_256');
      assert.ok(charset === undefined || charset === 'UTF_8');
      return toSignedBytes(crypto.createHash('sha256').update(value, 'utf8').digest());
    },
    computeHmacSha256Signature: function(value, key) {
      if (typeof key !== 'string' || key === '') throw new Error('Empty key');
      return toSignedBytes(crypto.createHmac('sha256', Buffer.from(key, 'utf8')).update(value, 'utf8').digest());
    },
    base64EncodeWebSafe: function(data, charset) {
      assert.strictEqual(typeof data, 'string');
      assert.ok(charset === undefined || charset === 'UTF_8');
      return Buffer.from(data, 'utf8').toString('base64').replace(/\+/g, '-').replace(/\//g, '_');
    },
    base64DecodeWebSafe: function(encoded) {
      // Strict, like the platform: padded, URL-safe alphabet only.
      if (typeof encoded !== 'string' || encoded.length % 4 !== 0 ||
          !/^[A-Za-z0-9_-]*={0,2}$/.test(encoded)) {
        throw new Error('Invalid base64 input');
      }
      return toSignedBytes(Buffer.from(encoded.replace(/-/g, '+').replace(/_/g, '/'), 'base64'));
    },
    newBlob: function(bytes) {
      return {
        getDataAsString: function(charset) {
          assert.strictEqual(charset, 'UTF-8');
          return Buffer.from(Array.from(bytes, function(b) { return b & 0xFF; })).toString('utf8');
        }
      };
    },
    getUuid: function() { state.uuidCalls += 1; return state.uuidFactory(); }
  };

  sandbox.Session = {
    getActiveUser: function() {
      if (state.activeThrows) throw new Error('no active user');
      return { getEmail: function() { return state.activeEmail; } };
    },
    getEffectiveUser: function() {
      if (state.effectiveThrows) throw new Error('no effective user');
      return { getEmail: function() { return state.effectiveEmail; } };
    }
  };

  sandbox.CacheService = {
    getScriptCache: function() {
      if (state.cacheUnavailable) return null;
      return {
        get: function(key) {
          state.cacheCalls.push('get');
          if (state.cacheFail.get) throw new Error('cache get boom');
          return Object.prototype.hasOwnProperty.call(state.cache, key) ? state.cache[key] : null;
        },
        put: function(key, value, ttl) {
          state.cacheCalls.push('put');
          if (state.cacheFail.put) throw new Error('cache put boom');
          state.cacheLastTtl = ttl;
          state.cache[key] = value;
        },
        remove: function(key) {
          state.cacheCalls.push('remove');
          if (state.cacheFail.remove) throw new Error('cache remove boom');
          delete state.cache[key];
        }
      };
    }
  };

  loadInto(sandbox, 'Result.js', 'Result');
  Object.keys(FILES).forEach(function(name) { loadInto(sandbox, FILES[name], name, mutate); });
  return { sandbox: sandbox, state: state };
}

// `mutate` is only used by the mutation controls at the bottom of this file.
function loadInto(sandbox, rel, name, mutate) {
  let source = fs.readFileSync(path.join(ROOT, rel), 'utf8');
  if (mutate) source = mutate(name, source);
  vm.runInContext(source + '\nthis.' + name + ' = ' + name + ';', sandbox, { filename: rel });
}

const ENV = createSandbox();
const S = ENV.sandbox;
const state = ENV.state;
const Crypto = S.QueueCrypto;
const Cache = S.QueueCache;
const Owner = S.QueueOwnerContext;
const Token = S.QueueBookingToken;

// Independent known answers (computed with Python hashlib/hmac, RFC 4231 and FIPS 180).
const SHA_ABC = 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad';
const SHA_EMPTY = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855';
const SHA_448 = '248d6a61d20638b8e5c026930c3e6039a33ce45964ff2167f6ecedd419db06c1';
const SHA_ARABIC = '9262a0a791605071a500c1a15bef2d5efcc6c8f198567105e9ab364811377e9f';
const HMAC_4231_TC1 = 'b0344c61d8db38535ca8afceaf0bf12b881dc200c9833da726e9376c2e32cff7';
const HMAC_4231_TC2 = '5bdcc146bf60754e6a042426089575c75a003f089d2739839dec58b964ec3843';
const HMAC_ARABIC = 'a0eb2b2b6b8a46a05f516181d2cafe63b1789c8f929b723adeb6bca9ecf10978';
const HMAC_LONG_KEY = 'e16d3e91db955c28d1a20d0be5ff76479ab01fb4c65816036096fdf43778e24b';

// ══════════════════════════════════════════════════════════
// QM-27 — QueueCrypto
// ══════════════════════════════════════════════════════════

test('QM-27a — sha256Hex matches FIPS 180 / known vectors (incl. empty and Arabic UTF-8)', function() {
  assert.strictEqual(Crypto.sha256Hex('abc'), SHA_ABC);
  assert.strictEqual(Crypto.sha256Hex(''), SHA_EMPTY);
  assert.strictEqual(Crypto.sha256Hex('abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq'), SHA_448);
  assert.strictEqual(Crypto.sha256Hex('مرحبا بالعالم'), SHA_ARABIC);
  assert.ok(/^[0-9a-f]{64}$/.test(Crypto.sha256Hex('x')), 'lowercase hex, 64 chars');
});

test('QM-27b — hmacSha256Hex matches RFC 4231 cases 1-2, Arabic and a key longer than the block size', function() {
  assert.strictEqual(Crypto.hmacSha256Hex('\x0b'.repeat(20), 'Hi There'), HMAC_4231_TC1);
  assert.strictEqual(Crypto.hmacSha256Hex('Jefe', 'what do ya want for nothing?'), HMAC_4231_TC2);
  assert.strictEqual(Crypto.hmacSha256Hex('مفتاح-سري', 'مرحبا بالعالم'), HMAC_ARABIC);
  assert.strictEqual(Crypto.hmacSha256Hex('k'.repeat(100), 'long key block test'), HMAC_LONG_KEY);
});

test('QM-27c — differential check against Node crypto on 300 pseudo-random Unicode inputs', function() {
  let seed = 123456789;
  function next() { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed; }
  const pools = [[0x20, 0x7e], [0x0600, 0x06ff], [0x4e00, 0x4e50], [0x1f600, 0x1f620], [0x01, 0x1f]];
  function randomText(maxLen) {
    const len = next() % (maxLen + 1);
    let out = '';
    for (let i = 0; i < len; i++) {
      const pool = pools[next() % pools.length];
      out += String.fromCodePoint(pool[0] + (next() % (pool[1] - pool[0] + 1)));
    }
    return out;
  }
  for (let i = 0; i < 300; i++) {
    const text = randomText(80);
    const key = randomText(90) + 'k';
    assert.strictEqual(Crypto.sha256Hex(text),
      crypto.createHash('sha256').update(text, 'utf8').digest('hex'));
    assert.strictEqual(Crypto.hmacSha256Hex(key, text),
      crypto.createHmac('sha256', Buffer.from(key, 'utf8')).update(text, 'utf8').digest('hex'));
  }
});

test('QM-27d — digest and HMAC reject invalid input explicitly (empty key, non-strings)', function() {
  assertThrowsCode(function() { Crypto.hmacSha256Hex('', 'msg'); }, 'QUEUE_CRYPTO_INVALID_INPUT', 'empty key');
  [undefined, null, 42, {}, [], true].forEach(function(bad) {
    assertThrowsCode(function() { Crypto.sha256Hex(bad); }, 'QUEUE_CRYPTO_INVALID_INPUT', 'sha256Hex(' + String(bad) + ')');
    assertThrowsCode(function() { Crypto.hmacSha256Hex(bad, 'm'); }, 'QUEUE_CRYPTO_INVALID_INPUT', 'hmac key ' + String(bad));
    assertThrowsCode(function() { Crypto.hmacSha256Hex('k', bad); }, 'QUEUE_CRYPTO_INVALID_INPUT', 'hmac text ' + String(bad));
  });
});

test('QM-27e — constantTimeEqual compares correctly (equal, each position, lengths, Arabic)', function() {
  assert.strictEqual(Crypto.constantTimeEqual('secret', 'secret'), true);
  assert.strictEqual(Crypto.constantTimeEqual('secret', 'Secret'), false, 'first char');
  assert.strictEqual(Crypto.constantTimeEqual('secret', 'secreT'), false, 'last char');
  assert.strictEqual(Crypto.constantTimeEqual('secret', 'secrets'), false, 'longer');
  assert.strictEqual(Crypto.constantTimeEqual('secrets', 'secret'), false, 'shorter');
  assert.strictEqual(Crypto.constantTimeEqual('', 'a'), false);
  assert.strictEqual(Crypto.constantTimeEqual('a', ''), false);
  assert.strictEqual(Crypto.constantTimeEqual('مفتاح', 'مفتاح'), true);
  assert.strictEqual(Crypto.constantTimeEqual('مفتاح', 'مفتاخ'), false);
  assert.strictEqual(Crypto.constantTimeEqual('a\u0000', 'a'), false, 'NUL padding must not match a shorter string');
  assert.strictEqual(Crypto.constantTimeEqual('', ''), true, 'pure comparison: callers must reject empty secrets');
  assertThrowsCode(function() { Crypto.constantTimeEqual('a', undefined); }, 'QUEUE_CRYPTO_INVALID_INPUT', 'non-string b');
  assertThrowsCode(function() { Crypto.constantTimeEqual(null, 'a'); }, 'QUEUE_CRYPTO_INVALID_INPUT', 'non-string a');
});

function isEarlyExitFree(fnSource) {
  const body = stripComments(fnSource);
  if (/\bbreak\b|\bcontinue\b/.test(body)) return false;
  if (/\bif\s*\(/.test(body)) return false;
  if ((body.match(/\breturn\b/g) || []).length !== 1) return false;
  const loop = body.search(/\bfor\s*\(/);
  return loop !== -1 && loop < body.search(/\breturn\b/);
}

test('QM-27f — constantTimeEqual has no early exit (structural, with negative controls)', function() {
  assert.strictEqual(isEarlyExitFree(Crypto.constantTimeEqual.toString()), true,
    'exactly one return, after the loop; no break/continue/if');
  // The scanner must have teeth:
  assert.strictEqual(isEarlyExitFree(
    'function(a,b){ if (a.length !== b.length) { return false; } var d=0; for (var i=0;i<a.length;i++){ d|=a.charCodeAt(i)^b.charCodeAt(i); } return d===0; }'),
    false, 'early length return must be flagged');
  assert.strictEqual(isEarlyExitFree(
    'function(a,b){ for (var i=0;i<a.length;i++){ if (a.charCodeAt(i)!==b.charCodeAt(i)) { return false; } } return true; }'),
    false, 'return inside the loop must be flagged');
  assert.strictEqual(isEarlyExitFree(
    'function(a,b){ var d=0; for (var i=0;i<a.length;i++){ d|=a.charCodeAt(i)^b.charCodeAt(i); if (d) break; } return d===0; }'),
    false, 'break must be flagged');
  assert.strictEqual(isEarlyExitFree('function(a,b){ return a === b; }'), false, 'plain equality must be flagged');
});

test('QM-27g — Base64Url preserves Arabic and non-BMP text, is unpadded and URL-safe', function() {
  assert.strictEqual(Crypto.base64UrlEncode('مرحبا'), '2YXYsdit2KjYpw');
  assert.strictEqual(Crypto.base64UrlDecode('2YXYsdit2KjYpw'), 'مرحبا');
  const json = '{"op":"queue:a1","exp":1}';
  assert.strictEqual(Crypto.base64UrlEncode(json), 'eyJvcCI6InF1ZXVlOmExIiwiZXhwIjoxfQ');
  ['', 'a', 'ab', 'abc', 'abcd', 'العيادة: باص ١٤ ✓', 'نص 😀 emoji', '\u0000\u0001\n', '~~~???>>>']
    .forEach(function(text) {
      const encoded = Crypto.base64UrlEncode(text);
      assert.ok(/^[A-Za-z0-9_-]*$/.test(encoded), 'URL-safe alphabet, no "=" padding: ' + encoded);
      assert.strictEqual(Crypto.base64UrlDecode(encoded), text, 'round trip: ' + text);
    });
});

test('QM-27h — Base64Url decode rejects non-canonical, padded, standard-alphabet, invalid-UTF-8 and non-string input', function() {
  ['2YXYsdit2KjYpw==', '2YXY+dit2KjYpw', '2YXY/dit2KjYpw', 'A', 'AAAAA', 'ab cd', 'ab\ncd', 'ا']
    .forEach(function(bad) {
      assertThrowsCode(function() { Crypto.base64UrlDecode(bad); }, 'QUEUE_CRYPTO_INVALID_INPUT', 'decode(' + JSON.stringify(bad) + ')');
    });
  assertThrowsCode(function() { Crypto.base64UrlDecode('2YXYsdit2KjYpx'); },
    'QUEUE_CRYPTO_INVALID_INPUT', 'non-zero trailing bits (malleable form of a valid token)');
  assertThrowsCode(function() { Crypto.base64UrlDecode('_w'); },
    'QUEUE_CRYPTO_INVALID_INPUT', 'bytes that are not valid UTF-8');
  [undefined, null, 5, {}].forEach(function(bad) {
    assertThrowsCode(function() { Crypto.base64UrlDecode(bad); }, 'QUEUE_CRYPTO_INVALID_INPUT', 'decode non-string');
    assertThrowsCode(function() { Crypto.base64UrlEncode(bad); }, 'QUEUE_CRYPTO_INVALID_INPUT', 'encode non-string');
  });
});

test('QM-27i — randomHex draws only from Utilities.getUuid (30 usable hex chars per UUID) and varies', function() {
  state.uuidCalls = 0;
  const a = Crypto.randomHex(15); // 30 hex chars: exactly one UUID
  assert.strictEqual(a.length, 30);
  assert.strictEqual(state.uuidCalls, 1, '15 bytes need one UUID');
  state.uuidCalls = 0;
  const b = Crypto.randomHex(16); // 32 hex chars: two UUIDs
  const c = Crypto.randomHex(16);
  assert.ok(/^[0-9a-f]{32}$/.test(b) && /^[0-9a-f]{32}$/.test(c));
  assert.notStrictEqual(b, c, 'two draws must differ');
  assert.strictEqual(state.uuidCalls, 4, 'two UUIDs per 16-byte draw');
});

test('QM-27j — randomHex length boundaries, validation and coverage of all hex digits', function() {
  [1, 2, 15, 16, 31, 32, 64, 1024].forEach(function(n) {
    const value = Crypto.randomHex(n);
    assert.strictEqual(value.length, n * 2, 'length for ' + n);
    assert.ok(/^[0-9a-f]+$/.test(value));
  });
  [0, -1, 1.5, 1025, NaN, Infinity, '8', null, undefined, {}].forEach(function(bad) {
    assertThrowsCode(function() { Crypto.randomHex(bad); }, 'QUEUE_CRYPTO_INVALID_INPUT', 'randomHex(' + String(bad) + ')');
  });
  const seen = {};
  Crypto.randomHex(1024).split('').forEach(function(ch) { seen[ch] = true; });
  assert.strictEqual(Object.keys(seen).length, 16, 'all 16 hex digits occur in 2048 characters');
});

test('QM-27k — randomHex refuses to trust a UUID that is not version 4', function() {
  const original = state.uuidFactory;
  try {
    state.uuidFactory = function() { return '123e4567-e89b-12d3-a456-426614174000'; };
    assertThrowsCode(function() { Crypto.randomHex(8); }, 'QUEUE_CRYPTO_RUNTIME_FAILURE', 'non-v4 uuid');
    state.uuidFactory = function() { return 'not-a-uuid'; };
    assertThrowsCode(function() { Crypto.randomHex(8); }, 'QUEUE_CRYPTO_RUNTIME_FAILURE', 'malformed uuid');
  } finally {
    state.uuidFactory = original;
  }
});

test('QM-27l — public surface of QueueCrypto equals the contract signatures (7.2)', function() {
  const expected = { sha256Hex: 1, hmacSha256Hex: 2, constantTimeEqual: 2, base64UrlEncode: 1, base64UrlDecode: 1, randomHex: 1 };
  const actual = {};
  Object.keys(Crypto).forEach(function(k) {
    if (typeof Crypto[k] === 'function' && k.charAt(0) !== '_') actual[k] = Crypto[k].length;
  });
  assert.deepStrictEqual(jsonClone(actual), expected);
});

// ══════════════════════════════════════════════════════════
// QM-28 — QueueBookingToken (bk)
// ══════════════════════════════════════════════════════════

const BASE_ROW = {
  slot_id: 'SLT_01', phone: '9647701234567', calendar_event_id: 'evt123abc',
  status: 'CONFIRMED', patient_name: 'سارة', sort_key: '202611171600',
  reserved_until: null, reserved_until_unix: 0, Reminder_sent: '', is_available: true
};
function row(overrides) { return Object.assign({}, BASE_ROW, overrides || {}); }

test('QM-28a — bk is 24 lowercase hex chars, deterministic, and matches independent vectors', function() {
  const bk = Token.compute(BASE_ROW);
  assert.ok(/^[0-9a-f]{24}$/.test(bk));
  assert.strictEqual(bk, Token.compute(Object.assign({}, BASE_ROW)));
  assert.strictEqual(bk, '1f2fc9806e46ed892ce89b44');
  assert.strictEqual(Token.compute(row({ calendar_event_id: '' })), 'acc28837d2824130a0633c66');
  assert.strictEqual(Token.compute(row({ phone: '٩٦٤٧٧٠١٢٣٤٥٦٧', calendar_event_id: 'evt' })), '0ff7a2a7427f66650b4bb847');
});

test('QM-28b — bk changes when slot_id, phone or calendar_event_id changes', function() {
  const bk = Token.compute(BASE_ROW);
  assert.notStrictEqual(Token.compute(row({ slot_id: 'SLT_02' })), bk, 'slot_id');
  assert.notStrictEqual(Token.compute(row({ phone: '9647709999999' })), bk, 'phone');
  assert.notStrictEqual(Token.compute(row({ calendar_event_id: 'evt123abd' })), bk, 'calendar_event_id');
  assert.notStrictEqual(Token.compute(row({ calendar_event_id: '' })), bk, 'event removed');
  assert.notStrictEqual(Token.compute(row({ phone: '' })), bk, 'phone cleared (cancel clears patient data)');
});

test('QM-28c — bk does NOT change with status, *_reserved, name, sort_key or any other column', function() {
  const bk = Token.compute(BASE_ROW);
  [
    { status: 'COMPLETED' }, { status: 'NO_SHOW' }, { status: 'RESERVED' },
    { reserved_until: 'x' }, { reserved_until_unix: 1893456000000 }, { reserved_until: new Date(0) },
    { patient_name: 'اسم آخر' }, { sort_key: '209912312359' }, { Reminder_sent: 'TRUE' },
    { is_available: false }, { whatsapp_message_id: 'wamid.X' }, { unknown_future_column: 1 }
  ].forEach(function(delta) {
    assert.strictEqual(Token.compute(row(delta)), bk, 'must be unaffected by ' + JSON.stringify(delta));
  });
});

test('QM-28d — bk is delimiter-safe: no two distinct (slot, phone, event) triples collide (31^3 grid)', function() {
  const alphabet = ['a', 'b', '|', ':', '1', '0'];
  const values = [''];
  alphabet.forEach(function(x) { values.push(x); });
  alphabet.forEach(function(x) { alphabet.forEach(function(y) { values.push(x + y); }); });
  const slots = values.filter(function(v) { return v !== ''; });
  const seen = Object.create(null);
  let count = 0;
  slots.forEach(function(slot) {
    values.forEach(function(phone) {
      values.forEach(function(ev) {
        const bk = Token.compute({ slot_id: slot, phone: phone, calendar_event_id: ev });
        const key = JSON.stringify([slot, phone, ev]);
        assert.ok(!(bk in seen), 'collision between ' + key + ' and ' + seen[bk]);
        seen[bk] = key;
        count += 1;
      });
    });
  });
  assert.ok(count > 25000, 'grid must be large: ' + count);
  // The classic ambiguity cases, spelled out:
  assert.notStrictEqual(Token.compute({ slot_id: 'ab', phone: 'c' }), Token.compute({ slot_id: 'a', phone: 'bc' }));
  assert.notStrictEqual(Token.compute({ slot_id: 'a', phone: 'bc', calendar_event_id: '' }),
    Token.compute({ slot_id: 'a', phone: 'b', calendar_event_id: 'c' }));
  assert.notStrictEqual(Token.compute({ slot_id: 'a|1:b', phone: 'c' }), Token.compute({ slot_id: 'a', phone: '1:b|c' }));
});

test('QM-28e — stale-screen scenarios: cancel + rebook by another patient, and event attached later', function() {
  const seenByOperator = Token.compute(row({ phone: '9647701111111' }));
  const afterRebook = Token.compute(row({ phone: '9647702222222' }));
  assert.notStrictEqual(afterRebook, seenByOperator, 'same slot_id, different patient');
  const reservedNoEvent = Token.compute(row({ status: 'RESERVED', calendar_event_id: '' }));
  const confirmedWithEvent = Token.compute(row({ status: 'CONFIRMED' }));
  assert.notStrictEqual(reservedNoEvent, confirmedWithEvent, 'event id stored after confirmation refreshes bk');
  // After a successful attendance write only status changes: bk must be stable.
  assert.strictEqual(Token.compute(row({ status: 'CONFIRMED' })), Token.compute(row({ status: 'COMPLETED' })));
});

test('QM-28f — numeric and text forms of the same value agree; empty optional fields are tolerated', function() {
  assert.strictEqual(Token.compute(row({ phone: 9647701234567 })), Token.compute(row({ phone: '9647701234567' })));
  assert.strictEqual(Token.compute({ slot_id: 'SLT_01', phone: '9647701234567' }),
    Token.compute({ slot_id: 'SLT_01', phone: '9647701234567', calendar_event_id: '' }));
  assert.strictEqual(Token.compute({ slot_id: 'SLT_01', phone: null, calendar_event_id: undefined }),
    Token.compute({ slot_id: 'SLT_01', phone: '', calendar_event_id: '' }));
});

test('QM-28g — invalid rows fail loudly with an explicit error (never a weak token)', function() {
  [null, undefined, 'SLT_01', 42, true, {}, [], { slot_id: '' }, { slot_id: null },
   { slot_id: {} }, { slot_id: ['SLT_01'] }, { slot_id: true },
   { slot_id: 'SLT_01', phone: {} }, { slot_id: 'SLT_01', phone: true },
   { slot_id: 'SLT_01', calendar_event_id: [] }]
    .forEach(function(bad) {
      assertThrowsCode(function() { Token.compute(bad); }, 'QUEUE_BOOKING_TOKEN_INVALID_ROW', 'compute(' + JSON.stringify(bad) + ')');
    });
});

test('QM-28h — public surface of QueueBookingToken equals the contract (compute only)', function() {
  const actual = {};
  Object.keys(Token).forEach(function(k) {
    if (typeof Token[k] === 'function' && k.charAt(0) !== '_') actual[k] = Token[k].length;
  });
  assert.deepStrictEqual(jsonClone(actual), { compute: 1 });
  assert.strictEqual(Token.TOKEN_LENGTH, 24);
});

// ══════════════════════════════════════════════════════════
// QM-29 — QueueOwnerContext
// ══════════════════════════════════════════════════════════

function ownerWith(active, effective) {
  state.activeEmail = active;
  state.effectiveEmail = effective;
  state.activeThrows = false;
  state.effectiveThrows = false;
  return Owner.isOwnerContext();
}

test('QM-29a — isOwnerContext truth table: empty -> false, different -> false, matching -> true', function() {
  assert.strictEqual(ownerWith('', 'owner@example.com'), false, 'anonymous visitor: active e-mail is empty');
  assert.strictEqual(ownerWith('other@example.com', 'owner@example.com'), false, 'different account');
  assert.strictEqual(ownerWith('owner@example.com', 'owner@example.com'), true, 'the owner');
  assert.strictEqual(ownerWith('', ''), false, 'two empty values are never "equal"');
  assert.strictEqual(ownerWith('owner@example.com', ''), false, 'empty effective e-mail');
});

test('QM-29b — isOwnerContext is fail-closed on odd values and platform errors', function() {
  assert.strictEqual(ownerWith('   ', '   '), false, 'whitespace only');
  assert.strictEqual(ownerWith(null, null), false);
  assert.strictEqual(ownerWith(undefined, 'owner@example.com'), false);
  assert.strictEqual(ownerWith(12345, 12345), false, 'non-string e-mails');
  assert.strictEqual(ownerWith('Owner@Example.com', 'owner@example.com'), true, 'case/whitespace-insensitive match');
  assert.strictEqual(ownerWith(' owner@example.com ', 'owner@example.com'), true);
  assert.strictEqual(ownerWith('owner@example.com', 'owner@example.com.evil'), false, 'no prefix/suffix matching');
  state.activeEmail = 'owner@example.com'; state.effectiveEmail = 'owner@example.com';
  state.activeThrows = true;
  assert.strictEqual(Owner.isOwnerContext(), false, 'getActiveUser throws');
  state.activeThrows = false; state.effectiveThrows = true;
  assert.strictEqual(Owner.isOwnerContext(), false, 'getEffectiveUser throws');
  state.effectiveThrows = false;
  assert.strictEqual(Owner.isOwnerContext(), true, 'recovers when the platform answers again');
});

test('QM-29c — isOwnerContext returns false when Session is not available at all', function() {
  const bare = vm.createContext({ console: console });
  vm.runInContext(fs.readFileSync(path.join(ROOT, FILES.QueueOwnerContext), 'utf8') +
    '\nthis.QueueOwnerContext = QueueOwnerContext;', bare);
  assert.strictEqual(bare.QueueOwnerContext.isOwnerContext(), false);
  assert.strictEqual(typeof bare.QueueOwnerContext.isOwnerContext(), 'boolean');
});

test('QM-29d — public surface of QueueOwnerContext equals the contract (isOwnerContext())', function() {
  const actual = {};
  Object.keys(Owner).forEach(function(k) {
    if (typeof Owner[k] === 'function' && k.charAt(0) !== '_') actual[k] = Owner[k].length;
  });
  assert.deepStrictEqual(jsonClone(actual), { isOwnerContext: 0 });
});

// ══════════════════════════════════════════════════════════
// QueueCache (P1 card)
// ══════════════════════════════════════════════════════════

function resetCache() {
  state.cache = {};
  state.cacheCalls = [];
  state.cacheLastTtl = null;
  state.cacheUnavailable = false;
  state.cacheFail = { get: false, put: false, remove: false };
}

test('CACHE-a — put/get/remove round trip with Result shape; a miss is ok(null)', function() {
  resetCache();
  const miss = Cache.get('login:op1');
  assert.strictEqual(miss.ok, true);
  assert.strictEqual(miss.data, null, 'read succeeded, nothing stored');
  const put = Cache.put('login:op1', '3', 900);
  assert.strictEqual(put.ok, true);
  assert.strictEqual(jsonClone(put.data).ttlSec, 900);
  assert.strictEqual(Cache.get('login:op1').data, '3');
  assert.strictEqual(Cache.put('empty', '', 60).ok, true, 'an empty string is a valid value');
  assert.strictEqual(Cache.get('empty').data, '');
  assert.strictEqual(Cache.remove('login:op1').ok, true);
  assert.strictEqual(Cache.get('login:op1').data, null);
});

test('CACHE-b — TTL is capped at 21600 s and floored; invalid TTL is rejected without touching the cache', function() {
  resetCache();
  assert.strictEqual(Cache.MAX_TTL_SEC, 21600);
  assert.strictEqual(jsonClone(Cache.put('k', 'v', 999999).data).ttlSec, 21600);
  assert.strictEqual(state.cacheLastTtl, 21600, 'the platform receives the capped value');
  assert.strictEqual(jsonClone(Cache.put('k', 'v', 21600).data).ttlSec, 21600);
  assert.strictEqual(jsonClone(Cache.put('k', 'v', 21601).data).ttlSec, 21600);
  assert.strictEqual(jsonClone(Cache.put('k', 'v', 59.9).data).ttlSec, 59);
  assert.strictEqual(state.cacheLastTtl, 59);
  state.cacheCalls = [];
  [0, 0.5, -5, NaN, Infinity, -Infinity, '60', null, undefined, {}].forEach(function(bad) {
    const result = Cache.put('k', 'v', bad);
    assert.strictEqual(result.ok, false, 'ttl ' + String(bad));
    assert.strictEqual(result.error.code, 'QUEUE_CACHE_INVALID_TTL');
  });
  assert.deepStrictEqual(state.cacheCalls, [], 'invalid TTL never reaches CacheService');
});

test('CACHE-c — invalid key or value returns Result.fail and never reaches CacheService', function() {
  resetCache();
  ['', undefined, null, 5, {}, 'k'.repeat(251)].forEach(function(bad) {
    ['get', 'remove'].forEach(function(op) {
      const r = Cache[op](bad);
      assert.strictEqual(r.ok, false);
      assert.strictEqual(r.error.code, 'QUEUE_CACHE_INVALID_KEY', op + ' key ' + String(bad).slice(0, 10));
    });
    assert.strictEqual(Cache.put(bad, 'v', 60).error.code, 'QUEUE_CACHE_INVALID_KEY');
  });
  assert.strictEqual(Cache.put('k'.repeat(250), 'v', 60).ok, true, '250 characters is allowed');
  [5, null, undefined, {}, ['x'], true].forEach(function(bad) {
    const r = Cache.put('k', bad, 60);
    assert.strictEqual(r.ok, false);
    assert.strictEqual(r.error.code, 'QUEUE_CACHE_INVALID_VALUE');
  });
  assert.deepStrictEqual(state.cacheCalls, ['put'], 'only the one valid 250-char put reached the cache');
});

test('CACHE-d — platform failures become Result.fail and never throw; the value is never echoed', function() {
  resetCache();
  const SECRET = 'S3CR3T-VALUE-123';
  state.cacheFail.get = true;
  let r = Cache.get('k');
  assert.strictEqual(r.ok, false); assert.strictEqual(r.error.code, 'QUEUE_CACHE_READ_FAILED');
  state.cacheFail.get = false; state.cacheFail.put = true;
  r = Cache.put('k', SECRET, 60);
  assert.strictEqual(r.ok, false); assert.strictEqual(r.error.code, 'QUEUE_CACHE_WRITE_FAILED');
  assert.ok(JSON.stringify(r).indexOf(SECRET) === -1, 'secret value must not appear in the failure');
  state.cacheFail.put = false; state.cacheFail.remove = true;
  r = Cache.remove('k');
  assert.strictEqual(r.ok, false); assert.strictEqual(r.error.code, 'QUEUE_CACHE_REMOVE_FAILED');
  state.cacheFail.remove = false; state.cacheUnavailable = true;
  assert.strictEqual(Cache.get('k').error.code, 'QUEUE_CACHE_READ_FAILED', 'no cache object');
  assert.strictEqual(Cache.put('k', 'v', 60).error.code, 'QUEUE_CACHE_WRITE_FAILED');
  assert.strictEqual(Cache.remove('k').error.code, 'QUEUE_CACHE_REMOVE_FAILED');
  resetCache();
});

test('CACHE-e — public surface of QueueCache is get/put/remove', function() {
  const actual = {};
  Object.keys(Cache).forEach(function(k) {
    if (typeof Cache[k] === 'function' && k.charAt(0) !== '_') actual[k] = Cache[k].length;
  });
  assert.deepStrictEqual(jsonClone(actual), { get: 1, put: 3, remove: 1 });
});

// ══════════════════════════════════════════════════════════
// Structural / governance guards on the new files
// ══════════════════════════════════════════════════════════

function productionFiles() {
  const out = [];
  const skip = { tests: true, '.git': true, node_modules: true, gateway: true };
  fs.readdirSync(ROOT, { withFileTypes: true }).forEach(function(entry) {
    const abs = path.join(ROOT, entry.name);
    if (entry.isDirectory()) {
      if (skip[entry.name]) return;
      fs.readdirSync(abs).forEach(function(f) { if (f.endsWith('.js')) out.push(path.join(abs, f)); });
    } else if (entry.isFile() && entry.name.endsWith('.js')) {
      out.push(abs);
    }
  });
  return out.sort();
}

function stripped(name) {
  return stripComments(fs.readFileSync(path.join(ROOT, FILES[name]), 'utf8'));
}

test('STATIC-a — each file declares exactly one top-level global, and no other file declares it (single Apps Script namespace)', function() {
  const all = productionFiles();
  assert.ok(all.length >= 40, 'scanner must see the real production tree');
  Object.keys(FILES).forEach(function(name) {
    const declared = [];
    const re = /^(?:const|let|var|function|class)\s+([A-Za-z_$][\w$]*)/gm;
    let m;
    const own = stripped(name);
    while ((m = re.exec(own)) !== null) declared.push(m[1]);
    assert.deepStrictEqual(declared, [name], FILES[name] + ' must declare only ' + name);
    all.forEach(function(file) {
      const rel = path.relative(ROOT, file).split(path.sep).join('/');
      if (rel === FILES[name]) return;
      const other = stripComments(fs.readFileSync(file, 'utf8'));
      assert.ok(!new RegExp('^(?:const|let|var|function|class)\\s+' + name + '\\b', 'm').test(other),
        name + ' is also declared in ' + rel);
    });
  });
});

test('STATIC-b — CAS-009: no bare new Date() / Date.now() in the new files', function() {
  Object.keys(FILES).forEach(function(name) {
    const src = stripped(name);
    assert.ok(!/new\s+Date\s*\(\s*\)/.test(src), name + ': bare new Date()');
    assert.ok(!/Date\.now\s*\(/.test(src), name + ': Date.now()');
    assert.ok(!/\+\s*new\s+Date(?![\w(.])/.test(src), name + ': unary +new Date');
  });
});

test('STATIC-c — no Math.random, eval, new Function or logging in the new files', function() {
  Object.keys(FILES).forEach(function(name) {
    const src = stripped(name);
    assert.ok(!/Math\.random/.test(src), name + ': Math.random is forbidden (use Utilities.getUuid)');
    assert.ok(!/\beval\s*\(/.test(src) && !/new\s+Function\b/.test(src), name + ': dynamic code');
    assert.ok(!/console\.|Logger\.|LogRepository|SYSTEM_LOG/.test(src), name + ': must not log (secrets/PII)');
  });
});

test('STATIC-d — no Calendar, Sheets, Lock, Properties, UrlFetch or Script triggers in the new files (CAS-002 / QM-10 / QM-26)', function() {
  const forbidden = /SpreadsheetApp|CalendarApp|GoogleCalendar|CalendarRepository|UrlFetchApp|LockService|PropertiesService|ScriptApp|GoogleSheets|SlotRepository|AppointmentRepository|Clock\./;
  Object.keys(FILES).forEach(function(name) {
    assert.ok(!forbidden.test(stripped(name)), name + ' references a forbidden service');
  });
});

test('STATIC-e — each Apps Script service is touched in exactly one file (Utilities / CacheService / Session)', function() {
  const owners = { Utilities: 'QueueCrypto', CacheService: 'QueueCache', Session: 'QueueOwnerContext' };
  Object.keys(owners).forEach(function(service) {
    Object.keys(FILES).forEach(function(name) {
      const uses = new RegExp('\\b' + service + '\\b').test(stripped(name));
      assert.strictEqual(uses, name === owners[service], service + ' in ' + name);
    });
  });
});

test('STATIC-f — layer direction: Infrastructure files do not reference Application; QueueBookingToken only depends on QueueCrypto', function() {
  ['QueueCrypto', 'QueueCache', 'QueueOwnerContext'].forEach(function(name) {
    assert.ok(!/QueueBookingToken|BookingService|CancelService|Changeservice|AttendanceService|QueueAccessService|QueueBoardService/.test(stripped(name)),
      name + ' must not depend on a higher layer');
  });
  const tokenSrc = stripped('QueueBookingToken');
  assert.ok(/QueueCrypto\./.test(tokenSrc), 'uses QueueCrypto');
  assert.ok(!/QueueCache|QueueOwnerContext|Repository|Utilities|CacheService|Session/.test(tokenSrc),
    'no other dependency');
  assert.ok(/QueueCrypto\./.test(stripped('QueueCache')) === false, 'QueueCache does not need QueueCrypto');
});

test('STATIC-g — every new file compiles as a plain script (node --check equivalent)', function() {
  Object.keys(FILES).forEach(function(name) {
    assert.doesNotThrow(function() {
      new vm.Script(fs.readFileSync(path.join(ROOT, FILES[name]), 'utf8'), { filename: FILES[name] });
    }, FILES[name]);
  });
});

// ══════════════════════════════════════════════════════════
// Mutation controls: the suite must notice deliberately broken variants
// ══════════════════════════════════════════════════════════

function mutant(label, file, from, to, detect) {
  test('MUT-' + label, function() {
    const original = fs.readFileSync(path.join(ROOT, FILES[file]), 'utf8');
    assert.ok(original.indexOf(from) !== -1, 'mutation anchor must exist in ' + FILES[file] + ': ' + from);
    const env = createSandbox(function(name, source) {
      return name === file ? source.replace(from, to) : source;
    });
    assert.strictEqual(detect(env, original.replace(from, to)), true,
      'the suite would NOT notice this defect: ' + label);
  });
}

mutant('signed digest bytes not masked', 'QueueCrypto',
  'var b = bytes[i] & 0xFF;', 'var b = bytes[i];',
  function(env) { return env.sandbox.QueueCrypto.sha256Hex('abc') !== SHA_ABC; });

mutant('HMAC argument order swapped', 'QueueCrypto',
  'Utilities.computeHmacSha256Signature(text, key)', 'Utilities.computeHmacSha256Signature(key, text)',
  function(env) { return env.sandbox.QueueCrypto.hmacSha256Hex('Jefe', 'what do ya want for nothing?') !== HMAC_4231_TC2; });

mutant('constantTimeEqual returns early on length mismatch', 'QueueCrypto',
  'var longest =', 'if (a.length !== b.length) { return false; }\n    var longest =',
  function(env) { return isEarlyExitFree(env.sandbox.QueueCrypto.constantTimeEqual.toString()) === false; });

mutant('Base64Url decode accepts non-canonical input', 'QueueCrypto',
  'if (QueueCrypto.base64UrlEncode(decoded) !== text) {', 'if (false) {',
  function(env) {
    try { env.sandbox.QueueCrypto.base64UrlDecode('2YXYsdit2KjYpx'); return true; } catch (e) { return false; }
  });

mutant('randomHex falls back to Math.random', 'QueueCrypto',
  'String(Utilities.getUuid())', 'String(Math.random())',
  function(env, mutatedSource) { return /Math\.random/.test(stripComments(mutatedSource)); });

mutant('bk includes status', 'QueueBookingToken',
  "QueueBookingToken._field('calendar_event_id', row.calendar_event_id, false)\n    ];",
  "QueueBookingToken._field('calendar_event_id', row.calendar_event_id, false),\n      QueueBookingToken._field('status', row.status, false)\n    ];",
  function(env) {
    const t = env.sandbox.QueueBookingToken;
    return t.compute(row({ status: 'CONFIRMED' })) !== t.compute(row({ status: 'COMPLETED' }));
  });

mutant('bk fields concatenated without length prefix', 'QueueBookingToken',
  "material += '|' + parts[i].length + ':' + parts[i];", 'material += parts[i];',
  function(env) {
    const t = env.sandbox.QueueBookingToken;
    return t.compute({ slot_id: 'ab', phone: 'c' }) === t.compute({ slot_id: 'a', phone: 'bc' });
  });

mutant('bk ignores the phone', 'QueueBookingToken',
  "QueueBookingToken._field('phone', row.phone, false),", '',
  function(env) {
    const t = env.sandbox.QueueBookingToken;
    return t.compute(row({ phone: '9647701111111' })) === t.compute(row({ phone: '9647702222222' }));
  });

mutant('cache TTL is not capped', 'QueueCache',
  'if (applied > QueueCache.MAX_TTL_SEC) applied = QueueCache.MAX_TTL_SEC;', '',
  function(env) { env.sandbox.QueueCache.put('k', 'v', 999999); return env.state.cacheLastTtl === 999999; });

mutant('owner context treats two empty e-mails as the owner', 'QueueOwnerContext',
  "if (active === '' || effective === '') return false;", '',
  function(env) {
    env.state.activeEmail = ''; env.state.effectiveEmail = '';
    return env.sandbox.QueueOwnerContext.isOwnerContext() === true;
  });

mutant('owner context matches by prefix', 'QueueOwnerContext',
  'return active === effective;', 'return effective.indexOf(active) === 0;',
  function(env) {
    env.state.activeEmail = 'owner@example.com'; env.state.effectiveEmail = 'owner@example.com.evil';
    return env.sandbox.QueueOwnerContext.isOwnerContext() === true;
  });

// ── Runner ──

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
console.log('\n' + (tests.length - failures) + '/' + tests.length + ' tests passed');
