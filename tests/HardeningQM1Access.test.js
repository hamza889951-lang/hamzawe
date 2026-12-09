/**
 * HardeningQM1Access.test.js
 * QM-1 / الحزمة P2 — الوصول والمشغّلات (QueueAccessService + QueueOperatorRepository).
 *
 * معايير القبول المغطاة (§8): QM-30 · QM-31 · QM-32 · QM-33 (جزء P2) · QM-37 (جزء P2)
 * + بنود بطاقة P2 (§7.4): مقارنة ثابتة الزمن، التحقق من المالك قبل أي قراءة،
 *   ownerInit لا يستبدل أسراراً، Clock.now() مصدر الوقت، لا Sheets/Calendar،
 *   لا أسرار في السجلات أو الردود.
 *
 * البدائل (Test doubles): وحدات P1 غير متاحة لمطوّر P2، فتُحاكى هنا بحسب توقيعات
 * §7.2 وأسماء T-1:  QueueCrypto · QueueCache · QueueOwnerContext.
 * عند الدمج يُعاد تشغيل هذا الملف نفسه مقابل الوحدات الحقيقية عبر محمّل P0
 * (§7.1-4)؛ كل افتراض على أشكال إرجاع P1 مُوثَّق في تقرير التسليم.
 *
 * المحمَّل فعلياً من المستودع (حقيقي): Result.js · Infrastructure/Lock.js ·
 * Repositories/QueueOperatorRepository.js · Application/QueueAccessService.js.
 * مصدر الوقت في الاختبار هو بديل Clock يتحكم به الاختبار (لا ساعة حقيقية).
 *
 * التشغيل:  TZ=Asia/Baghdad node tests/HardeningQM1Access.test.js
 */

const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.resolve(__dirname, '..');
const SERVICE_FILE = 'Application/QueueAccessService.js';
const REPO_FILE = 'Repositories/QueueOperatorRepository.js';

const BASE_MS = Date.UTC(2026, 10, 16, 6, 0, 0);
const MIN = 60 * 1000;
const HOUR = 60 * MIN;
const MARKER = 'SECRET_MARKER_93f1';
const PIN = '482913';
const PIN_NON_HEX = 'Zq93!xW';

const tests = [];
function test(name, fn) { tests.push({ name: name, fn: fn }); }

function plain(value) { return JSON.parse(JSON.stringify(value)); }

// ─────────────────────────────────────────────────────────────
// أدوات
// ─────────────────────────────────────────────────────────────

function stripComments(src) {
  var out = '';
  var i = 0;
  var mode = 'code';
  var quote = '';
  while (i < src.length) {
    var c = src[i];
    var d = src[i + 1];
    if (mode === 'code') {
      if (c === '/' && d === '/') { mode = 'line'; i += 2; continue; }
      if (c === '/' && d === '*') { mode = 'block'; i += 2; continue; }
      if (c === '"' || c === "'" || c === '`') { mode = 'str'; quote = c; out += c; i++; continue; }
      out += c; i++; continue;
    }
    if (mode === 'line') { if (c === '\n') { mode = 'code'; out += c; } i++; continue; }
    if (mode === 'block') { if (c === '*' && d === '/') { mode = 'code'; i += 2; continue; } i++; continue; }
    out += c;
    if (c === '\\') { out += (d || ''); i += 2; continue; }
    if (c === quote) mode = 'code';
    i++;
  }
  return out;
}

function readSource(rel) { return fs.readFileSync(path.join(ROOT, rel), 'utf8'); }

function b64u(text) {
  return Buffer.from(text, 'utf8').toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function unb64u(text) {
  return Buffer.from(String(text).replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8');
}

function hmacHex(key, text) {
  return crypto.createHmac('sha256', key).update(text, 'utf8').digest('hex');
}

function constantTimeEquals(a, b) {
  var ba = Buffer.from(a, 'utf8');
  var bb = Buffer.from(b, 'utf8');
  var len = Math.max(ba.length, bb.length);
  var diff = ba.length ^ bb.length;
  for (var i = 0; i < len; i++) diff |= (ba[i] || 0) ^ (bb[i] || 0);
  return diff === 0;
}

// ─────────────────────────────────────────────────────────────
// البيئة: Apps Script بدائل + وحدات P1 بدائل + الملفات الحقيقية
// ─────────────────────────────────────────────────────────────

function createEnv() {
  var state = {
    nowMs: BASE_MS,
    props: Object.create(null),
    cache: new Map(),
    ownerValue: true,
    lockHeld: false,
    lockAcquisitions: 0,
    propLog: [],
    ctCalls: [],
    fail: {
      propsRead: false, propsWrite: false, lockTimeout: false,
      cacheRead: false, cacheWrite: false, cacheThrows: false,
      ownerThrows: false, cryptoThrows: false
    }
  };

  var sb = vm.createContext({});

  function rawError() {
    return new Error(MARKER + ' raw storage failure');
  }

  sb.PropertiesService = {
    getScriptProperties: function() {
      return {
        getProperty: function(key) {
          state.propLog.push({ op: 'get', key: key, lockHeld: state.lockHeld });
          if (state.fail.propsRead) throw rawError();
          return Object.prototype.hasOwnProperty.call(state.props, key) ? state.props[key] : null;
        },
        setProperty: function(key, value) {
          state.propLog.push({ op: 'set', key: key, lockHeld: state.lockHeld });
          if (state.fail.propsWrite) throw rawError();
          state.props[key] = String(value);
        },
        deleteProperty: function(key) {
          state.propLog.push({ op: 'delete', key: key, lockHeld: state.lockHeld });
          delete state.props[key];
        },
        getProperties: function() {
          var copy = {};
          Object.keys(state.props).forEach(function(k) { copy[k] = state.props[k]; });
          return copy;
        }
      };
    }
  };

  sb.LockService = {
    getScriptLock: function() {
      return {
        waitLock: function() {
          if (state.fail.lockTimeout) throw new Error('Lock wait timed out');
          state.lockHeld = true;
          state.lockAcquisitions += 1;
        },
        releaseLock: function() { state.lockHeld = false; }
      };
    }
  };

  sb.Clock = {
    now: function() { return new Date(state.nowMs); }
  };

  // ── بدائل P1 (توقيعات §7.2، أسماء T-1) ──
  sb.QueueCrypto = {
    sha256Hex: function(text) {
      return crypto.createHash('sha256').update(String(text), 'utf8').digest('hex');
    },
    hmacSha256Hex: function(key, text) {
      if (state.fail.cryptoThrows) throw rawError();
      if (typeof key !== 'string' || typeof text !== 'string') throw new TypeError('hmacSha256Hex expects strings');
      return hmacHex(key, text);
    },
    constantTimeEqual: function(a, b) {
      state.ctCalls.push([a, b]);
      if (state.fail.cryptoThrows) throw rawError();
      if (typeof a !== 'string' || typeof b !== 'string') throw new TypeError('constantTimeEqual expects strings');
      return constantTimeEquals(a, b);
    },
    base64UrlEncode: function(text) {
      if (typeof text !== 'string') throw new TypeError('base64UrlEncode expects a string');
      return b64u(text);
    },
    base64UrlDecode: function(text) {
      if (typeof text !== 'string' || !/^[A-Za-z0-9_-]*$/.test(text)) throw new TypeError('invalid base64url');
      return unb64u(text);
    },
    randomHex: function(bytes) {
      if (state.fail.cryptoThrows) throw rawError();
      if (!Number.isInteger(bytes) || bytes < 1 || bytes > 1024) throw new RangeError('invalid byte count');
      return crypto.randomBytes(bytes).toString('hex');
    }
  };

  sb.QueueCache = {
    get: function(key) {
      if (state.fail.cacheThrows) throw rawError();
      if (state.fail.cacheRead) return sb.Result.fail('CACHE_UNAVAILABLE', 'cache read failed');
      var hit = state.cache.get(key);
      if (!hit || hit.expiresAtMs <= state.nowMs) {
        state.cache.delete(key);
        return sb.Result.ok(null);
      }
      return sb.Result.ok(hit.value);
    },
    put: function(key, value, ttlSec) {
      if (state.fail.cacheThrows) throw rawError();
      if (state.fail.cacheWrite) return sb.Result.fail('CACHE_UNAVAILABLE', 'cache write failed');
      var ttl = Math.min(Math.max(1, ttlSec), 21600);
      state.cache.set(key, { value: String(value), expiresAtMs: state.nowMs + ttl * 1000 });
      return sb.Result.ok(true);
    },
    remove: function(key) {
      if (state.fail.cacheThrows) throw rawError();
      state.cache.delete(key);
      return sb.Result.ok(true);
    }
  };

  sb.QueueOwnerContext = {
    isOwnerContext: function() {
      if (state.fail.ownerThrows) throw new Error('owner context failed');
      return state.ownerValue;
    }
  };

  function load(rel, exportName) {
    vm.runInContext(readSource(rel) + '\nthis.' + exportName + ' = ' + exportName + ';', sb, { filename: rel });
  }
  load('Result.js', 'Result');
  load('Infrastructure/Lock.js', 'Lock');
  load(REPO_FILE, 'QueueOperatorRepository');
  load(SERVICE_FILE, 'QueueAccessService');

  var env = {
    state: state,
    sb: sb,
    svc: sb.QueueAccessService,
    repo: sb.QueueOperatorRepository,
    owner: function(value) { state.ownerValue = value; },
    advance: function(ms) { state.nowMs += ms; },
    setNow: function(ms) { state.nowMs = ms; },
    clearLog: function() { state.propLog.length = 0; state.lockAcquisitions = 0; state.ctCalls.length = 0; }
  };
  return env;
}

function must(result) {
  var r = plain(result);
  assert.strictEqual(r.ok, true, 'expected ok, got ' + JSON.stringify(r.error));
  return r.data;
}

function ready(operators) {
  var env = createEnv();
  env.owner(true);
  must(env.svc.ownerInit());
  (operators || [['sec1', 'السكرتيرة', PIN]]).forEach(function(op) {
    must(env.svc.ownerSetOperator(op[0], op[1], op[2]));
  });
  must(env.svc.ownerSetEnabled(true));
  env.owner(false);
  return env;
}

function loginOk(env, id, pin) {
  return must(env.svc.login(id || 'sec1', pin || PIN));
}

function forge(env, payload) {
  var body = typeof payload === 'string' ? payload : JSON.stringify(payload);
  var encoded = b64u(body);
  var input = 'v1.' + encoded;
  return input + '.' + hmacHex(env.state.props.QUEUE_SESSION_SECRET, input);
}

function basePayload(env, over) {
  var p = { v: 1, op: 'sec1', iat: env.state.nowMs, exp: env.state.nowMs + HOUR, ep: 1, n: 'abcdef0123456789' };
  Object.keys(over || {}).forEach(function(k) { p[k] = over[k]; });
  return p;
}

function code(result) { var r = plain(result); return r.ok ? 'OK' : r.error.code; }

const UNIFORM_FAILURE = {
  ok: false, data: null,
  error: { code: 'QUEUE_LOGIN_FAILED', message: 'Invalid credentials', details: null }
};

// ═════════════════════════════════════════════════════════════
// QM-30 — إعداد المشغّلين والأسرار
// ═════════════════════════════════════════════════════════════

test('QM-30a: ownerInit ينشئ المفتاح والسر وEPOCH مرة واحدة، ولا يستبدلها، ولا يُرجع أسراراً', function() {
  var env = createEnv();
  env.owner(true);
  var first = plain(env.svc.ownerInit());
  assert.deepStrictEqual(first.data, { entryKeyCreated: true, sessionSecretCreated: true, epochInitialized: true });

  var snapshot = {
    key: env.state.props.QUEUE_ENTRY_KEY,
    secret: env.state.props.QUEUE_SESSION_SECRET,
    epoch: env.state.props.QUEUE_SESSION_EPOCH
  };
  assert.ok(/^[0-9a-f]{32}$/.test(snapshot.key), 'entry key is 16 random bytes in hex');
  assert.ok(/^[0-9a-f]{64}$/.test(snapshot.secret), 'session secret is 32 random bytes in hex');
  assert.strictEqual(snapshot.epoch, '1');
  assert.strictEqual(env.state.props.QUEUE_UI_ENABLED, undefined, 'ownerInit must not enable the interface');

  var second = plain(env.svc.ownerInit());
  assert.deepStrictEqual(second.data, { entryKeyCreated: false, sessionSecretCreated: false, epochInitialized: false });
  assert.strictEqual(env.state.props.QUEUE_ENTRY_KEY, snapshot.key);
  assert.strictEqual(env.state.props.QUEUE_SESSION_SECRET, snapshot.secret);
  assert.strictEqual(env.state.props.QUEUE_SESSION_EPOCH, snapshot.epoch);

  var text = JSON.stringify([first, second]);
  assert.ok(!text.includes(snapshot.key) && !text.includes(snapshot.secret), 'no secret in ownerInit responses');
});

test('QM-30b: ownerInit يملأ الناقص فقط ولا يلمس قيمة موجودة', function() {
  var env = createEnv();
  env.owner(true);
  env.state.props.QUEUE_SESSION_SECRET = 'pre-existing-secret-value';
  env.state.props.QUEUE_SESSION_EPOCH = '7';
  var r = plain(env.svc.ownerInit());
  assert.deepStrictEqual(r.data, { entryKeyCreated: true, sessionSecretCreated: false, epochInitialized: false });
  assert.strictEqual(env.state.props.QUEUE_SESSION_SECRET, 'pre-existing-secret-value');
  assert.strictEqual(env.state.props.QUEUE_SESSION_EPOCH, '7');
});

test('QM-30c: ownerSetOperator يتحقق من المعرّف والاسم وPIN ولا يكتب عند الرفض', function() {
  var env = createEnv();
  env.owner(true);
  must(env.svc.ownerInit());

  [undefined, null, '', 'a', 'a'.repeat(21), 'UPPER', 'has space', 'bad!', 'عربي', 123, {}, ['sec1'], 'ab\n']
    .forEach(function(badId) {
      assert.strictEqual(code(env.svc.ownerSetOperator(badId, 'اسم', PIN)), 'QUEUE_OPERATOR_ID_INVALID', 'id ' + String(badId));
    });
  [undefined, null, '', '   ', 'x'.repeat(41), 'bad\nlabel', 'bad\u0000label', 5, {}]
    .forEach(function(badLabel) {
      assert.strictEqual(code(env.svc.ownerSetOperator('sec1', badLabel, PIN)), 'QUEUE_OPERATOR_LABEL_INVALID', 'label ' + String(badLabel));
    });
  [undefined, null, '', '12345', 123456, 'x'.repeat(65), {}, ['123456']]
    .forEach(function(badPin) {
      assert.strictEqual(code(env.svc.ownerSetOperator('sec1', 'اسم', badPin)), 'QUEUE_PIN_INVALID', 'pin ' + String(badPin));
    });
  assert.strictEqual(env.state.props.QUEUE_OPERATORS, undefined, 'nothing is stored on rejection');

  // حدود مقبولة
  assert.strictEqual(code(env.svc.ownerSetOperator('ab', 'x', '123456')), 'OK');
  assert.strictEqual(code(env.svc.ownerSetOperator('a'.repeat(20), 'x'.repeat(40), 'p'.repeat(64))), 'OK');
  assert.strictEqual(code(env.svc.ownerSetOperator('sec_1-a', '  الدكتورة  ', PIN)), 'OK');
  var stored = JSON.parse(env.state.props.QUEUE_OPERATORS);
  assert.strictEqual(stored.length, 3);
  assert.strictEqual(stored[2].label, 'الدكتورة', 'label is stored trimmed');
});

test('QM-30d: لا يُخزَّن PIN خاماً في أي مكان، والتجزئة = HMAC(سر، PIN+id+salt)', function() {
  var env = createEnv();
  env.owner(true);
  must(env.svc.ownerInit());
  var data = must(env.svc.ownerSetOperator('sec1', 'السكرتيرة', PIN_NON_HEX));
  assert.deepStrictEqual(data, { id: 'sec1', label: 'السكرتيرة', enabled: true });

  var everything = JSON.stringify({ props: env.state.props, cache: Array.from(env.state.cache.entries()) });
  assert.ok(!everything.includes(PIN_NON_HEX), 'raw PIN must not be stored');

  var record = JSON.parse(env.state.props.QUEUE_OPERATORS)[0];
  assert.deepStrictEqual(Object.keys(record).sort(), ['enabled', 'hash', 'id', 'label', 'salt', 'sessionsNotBeforeMs']);
  assert.ok(/^[0-9a-f]{32}$/.test(record.salt));
  assert.ok(/^[0-9a-f]{64}$/.test(record.hash));
  assert.strictEqual(record.hash, hmacHex(env.state.props.QUEUE_SESSION_SECRET, PIN_NON_HEX + 'sec1' + record.salt));
});

test('QM-30e: لكل مشغّل ولكل حفظ ملح جديد (نفس الـ PIN لا يعطي نفس التجزئة)', function() {
  var env = createEnv();
  env.owner(true);
  must(env.svc.ownerInit());
  must(env.svc.ownerSetOperator('sec1', 'أ', PIN));
  must(env.svc.ownerSetOperator('sec2', 'ب', PIN));
  var firstSave = JSON.parse(env.state.props.QUEUE_OPERATORS);
  assert.notStrictEqual(firstSave[0].salt, firstSave[1].salt);
  assert.notStrictEqual(firstSave[0].hash, firstSave[1].hash);

  must(env.svc.ownerSetOperator('sec1', 'أ', PIN));
  var secondSave = JSON.parse(env.state.props.QUEUE_OPERATORS);
  assert.strictEqual(secondSave.length, 2, 'upsert, not append');
  assert.notStrictEqual(secondSave[0].salt, firstSave[0].salt);
  assert.notStrictEqual(secondSave[0].hash, firstSave[0].hash);
});

test('QM-30f: ownerSetOperator قبل ownerInit يفشل مغلقاً ولا يكتب', function() {
  var env = createEnv();
  env.owner(true);
  var r = plain(env.svc.ownerSetOperator('sec1', 'اسم', PIN));
  assert.strictEqual(r.error.code, 'QUEUE_NOT_CONFIGURED');
  assert.strictEqual(env.state.props.QUEUE_OPERATORS, undefined);
});

test('QM-30g: تعطيل المشغّل يُبطل جلساته ولا تعود عند إعادة التفعيل؛ ولا يتأثر مشغّل آخر', function() {
  var env = ready([['sec1', 'أ', PIN], ['sec2', 'ب', PIN]]);
  var a = loginOk(env, 'sec1');
  var b = loginOk(env, 'sec2');
  assert.strictEqual(code(env.svc.verifyToken(a.token)), 'OK');

  env.advance(1000);
  env.owner(true);
  assert.deepStrictEqual(must(env.svc.ownerDisableOperator('sec1')), { id: 'sec1', label: 'أ', enabled: false });
  env.owner(false);
  assert.strictEqual(code(env.svc.verifyToken(a.token)), 'QUEUE_TOKEN_INVALID', 'disabled => session dropped');
  assert.strictEqual(code(env.svc.verifyToken(b.token)), 'OK', 'other operator unaffected');

  env.advance(1000);
  env.owner(true);
  must(env.svc.ownerSetOperator('sec1', 'أ', '135790'));   // إعادة التفعيل بـ PIN جديد
  env.owner(false);
  assert.strictEqual(code(env.svc.verifyToken(a.token)), 'QUEUE_TOKEN_INVALID', 'old session must not come back');
  env.advance(1000);
  var fresh = loginOk(env, 'sec1', '135790');
  assert.strictEqual(code(env.svc.verifyToken(fresh.token)), 'OK');
});

test('QM-30h: مشغّل معطّل لا يدخل (رفض موحّد)؛ وتعطيل مجهول/غير صالح له رمزه', function() {
  var env = ready();
  env.owner(true);
  must(env.svc.ownerDisableOperator('sec1'));
  env.owner(false);
  assert.deepStrictEqual(plain(env.svc.login('sec1', PIN)), UNIFORM_FAILURE);

  env.owner(true);
  assert.strictEqual(code(env.svc.ownerDisableOperator('ghost')), 'QUEUE_OPERATOR_NOT_FOUND');
  assert.strictEqual(code(env.svc.ownerDisableOperator('BAD ID')), 'QUEUE_OPERATOR_ID_INVALID');
  assert.strictEqual(code(env.svc.ownerDisableOperator(undefined)), 'QUEUE_OPERATOR_ID_INVALID');
});

test('QM-30i: تغيير PIN لمشغّل يُبطل جلساته السابقة فقط', function() {
  var env = ready([['sec1', 'أ', PIN], ['sec2', 'ب', PIN]]);
  var a = loginOk(env, 'sec1');
  var b = loginOk(env, 'sec2');
  env.advance(1000);
  env.owner(true);
  must(env.svc.ownerSetOperator('sec1', 'أ', '246810'));
  env.owner(false);
  assert.strictEqual(code(env.svc.verifyToken(a.token)), 'QUEUE_TOKEN_INVALID');
  assert.strictEqual(code(env.svc.verifyToken(b.token)), 'OK');
  assert.strictEqual(code(env.svc.login('sec1', PIN)), 'QUEUE_LOGIN_FAILED', 'old PIN no longer works');
  assert.strictEqual(code(env.svc.login('sec1', '246810')), 'OK');
});

test('QM-30j: كل قراءة/كتابة للإعدادات المشتركة تجري داخل القفل (قراءة طازجة)', function() {
  var env = createEnv();
  env.owner(true);

  function lockedOnly(keys, label) {
    var touched = env.state.propLog.filter(function(e) { return keys.indexOf(e.key) >= 0; });
    assert.ok(touched.length > 0, label + ': touched ' + keys.join(','));
    touched.forEach(function(e) { assert.strictEqual(e.lockHeld, true, label + ': ' + e.op + ' ' + e.key + ' outside lock'); });
  }

  env.clearLog();
  must(env.svc.ownerInit());
  lockedOnly(['QUEUE_ENTRY_KEY', 'QUEUE_SESSION_SECRET', 'QUEUE_SESSION_EPOCH'], 'ownerInit');

  env.clearLog();
  must(env.svc.ownerSetOperator('sec1', 'أ', PIN));
  lockedOnly(['QUEUE_OPERATORS'], 'ownerSetOperator');

  env.clearLog();
  must(env.svc.ownerDisableOperator('sec1'));
  lockedOnly(['QUEUE_OPERATORS'], 'ownerDisableOperator');

  env.clearLog();
  must(env.svc.ownerRevokeSessions());
  lockedOnly(['QUEUE_SESSION_EPOCH'], 'ownerRevokeSessions');
  assert.strictEqual(env.state.lockHeld, false, 'lock released');
});

test('QM-30k: انتهاء مهلة القفل يعيد LOCK_TIMEOUT بلا كتابة وبلا تسريب تفاصيل', function() {
  var env = ready();
  env.owner(true);
  env.state.fail.lockTimeout = true;
  var before = JSON.stringify(env.state.props);
  [
    env.svc.ownerSetOperator('sec2', 'ب', PIN),
    env.svc.ownerDisableOperator('sec1'),
    env.svc.ownerRevokeSessions(),
    env.svc.ownerInit()
  ].forEach(function(res) {
    var r = plain(res);
    assert.strictEqual(r.error.code, 'LOCK_TIMEOUT');
    assert.strictEqual(r.error.details, null);
  });
  assert.strictEqual(JSON.stringify(env.state.props), before, 'no write without the lock');
});

test('QM-30l: JSON تالف أو سجل غير صالح في QUEUE_OPERATORS يفشل مغلقاً ولا يُكتب فوقه', function() {
  ['{not json', '{"a":1}', '[{"id":"sec1"}]', JSON.stringify([
    { id: 'dup', label: 'x', salt: 'a'.repeat(32), hash: 'b'.repeat(64), enabled: true },
    { id: 'dup', label: 'x', salt: 'a'.repeat(32), hash: 'b'.repeat(64), enabled: true }
  ])].forEach(function(corrupt) {
    var env = ready();
    env.state.props.QUEUE_OPERATORS = corrupt;
    assert.strictEqual(code(env.svc.login('sec1', PIN)), 'QUEUE_INTERNAL_ERROR', 'login must not treat corrupt data as empty');
    env.owner(true);
    assert.strictEqual(code(env.svc.ownerSetOperator('new1', 'ن', PIN)), 'QUEUE_INTERNAL_ERROR');
    assert.strictEqual(code(env.svc.ownerDisableOperator('sec1')), 'QUEUE_INTERNAL_ERROR');
    assert.strictEqual(env.state.props.QUEUE_OPERATORS, corrupt, 'corrupt value is never overwritten');
  });
});

test('QM-30m: حد حجم QUEUE_OPERATORS يعيد QUEUE_OPERATORS_STORAGE_FULL ويبقي المخزَّن صالحاً', function() {
  var env = createEnv();
  env.owner(true);
  must(env.svc.ownerInit());
  var failedAt = -1;
  for (var i = 0; i < 80; i++) {
    var id = 'op' + (i < 10 ? '0' + i : i);
    var res = plain(env.svc.ownerSetOperator(id, 'ي'.repeat(40), PIN));
    if (!res.ok) { failedAt = i; assert.strictEqual(res.error.code, 'QUEUE_OPERATORS_STORAGE_FULL'); break; }
  }
  assert.ok(failedAt > 5, 'several operators fit before the guard (failed at ' + failedAt + ')');
  var stored = env.state.props.QUEUE_OPERATORS;
  assert.ok(stored.length <= 8000);
  assert.strictEqual(JSON.parse(stored).length, failedAt);
});

test('QM-30n: معرّفات مثل __proto__ وconstructor تعمل كمعرّفات عادية بلا تلويث', function() {
  var env = ready([['__proto__', 'أ', PIN], ['constructor', 'ب', PIN]]);
  assert.strictEqual(code(env.svc.login('__proto__', PIN)), 'OK');
  assert.strictEqual(code(env.svc.login('constructor', PIN)), 'OK');
  assert.strictEqual(code(env.svc.login('toString', PIN)), 'QUEUE_LOGIN_FAILED');
  assert.strictEqual(vm.runInContext('Object.keys(Object.prototype).length', env.sb), 0);
  var ids = plain(env.repo.listOperators()).data.map(function(o) { return o.id; });
  assert.deepStrictEqual(ids, ['__proto__', 'constructor']);
});

test('QM-30o: المستودع يسقط أي حقل غير معروف عند الحفظ (لا يمكن تمرير PIN أو سر عبر السجل)', function() {
  var env = createEnv();
  env.owner(true);
  must(env.svc.ownerInit());
  must(env.svc.ownerSetOperator('sec1', 'أ', PIN));
  var good = JSON.parse(env.state.props.QUEUE_OPERATORS)[0];
  var smuggled = Object.assign({}, good, { pinPlain: PIN_NON_HEX, secret: env.state.props.QUEUE_SESSION_SECRET, extra: { a: 1 } });
  must(env.repo.saveOperator(smuggled));
  var stored = JSON.parse(env.state.props.QUEUE_OPERATORS)[0];
  assert.deepStrictEqual(Object.keys(stored).sort(), ['enabled', 'hash', 'id', 'label', 'salt', 'sessionsNotBeforeMs']);
  assert.ok(!env.state.props.QUEUE_OPERATORS.includes(PIN_NON_HEX));
});

// ═════════════════════════════════════════════════════════════
// QM-31 — الدخول
// ═════════════════════════════════════════════════════════════

test('QM-31a: نجاح الدخول — شكل الرمز والحمولة وعمر 12 ساعة وفرادة الـ nonce', function() {
  var env = ready();
  var data = loginOk(env);
  assert.deepStrictEqual(Object.keys(data).sort(), ['expiresAtMs', 'operator', 'token']);
  assert.deepStrictEqual(data.operator, { id: 'sec1', label: 'السكرتيرة' });

  var parts = data.token.split('.');
  assert.strictEqual(parts.length, 3);
  assert.strictEqual(parts[0], 'v1');
  assert.ok(/^[A-Za-z0-9_-]+$/.test(parts[1]));
  assert.ok(/^[0-9a-f]{64}$/.test(parts[2]));
  var payload = JSON.parse(unb64u(parts[1]));
  assert.deepStrictEqual(Object.keys(payload), ['v', 'op', 'iat', 'exp', 'ep', 'n']);
  assert.strictEqual(payload.v, 1);
  assert.strictEqual(payload.op, 'sec1');
  assert.strictEqual(payload.iat, BASE_MS);
  assert.strictEqual(payload.exp, BASE_MS + 12 * HOUR);
  assert.strictEqual(payload.ep, 1);
  assert.ok(/^[0-9a-f]{16}$/.test(payload.n) && payload.n.length <= 24);
  assert.strictEqual(data.expiresAtMs, payload.exp);
  assert.strictEqual(parts[2], hmacHex(env.state.props.QUEUE_SESSION_SECRET, 'v1.' + parts[1]));

  var again = loginOk(env);
  assert.notStrictEqual(again.token, data.token, 'same-millisecond logins differ by nonce');
  assert.ok(!JSON.stringify(data).includes(env.state.props.QUEUE_SESSION_SECRET));
});

test('QM-31b: عمر الجلسة من QUEUE_SESSION_TTL_HOURS مع سقف 24 وافتراضي 12 عند القيم غير الصالحة', function() {
  var cases = [['2', 2], ['0.5', 0.5], ['24', 24], ['48', 24], ['abc', 12], ['0', 12], ['-5', 12], ['', 12], ['NaN', 12], ['Infinity', 12]];
  cases.forEach(function(c) {
    var env = ready();
    env.state.props.QUEUE_SESSION_TTL_HOURS = c[0];
    var data = loginOk(env);
    assert.strictEqual(data.expiresAtMs - BASE_MS, c[1] * HOUR, 'ttl "' + c[0] + '"');
  });
});

test('QM-31c: رسالة الفشل موحّدة لا تكشف أي الحقلين خاطئ', function() {
  var variants = [
    function(e) { return e.svc.login('sec1', 'wrong-pin'); },
    function(e) { return e.svc.login('ghost', PIN); },
    function(e) { e.owner(true); must(e.svc.ownerSetOperator('off1', 'م', PIN)); must(e.svc.ownerDisableOperator('off1')); e.owner(false); return e.svc.login('off1', PIN); },
    function(e) { return e.svc.login('A B', PIN); },
    function(e) { return e.svc.login(null, PIN); },
    function(e) { return e.svc.login('sec1', 123456); },
    function(e) { return e.svc.login('sec1', '12345'); },
    function(e) { return e.svc.login('sec1', undefined); },
    function(e) { return e.svc.login({}, []); }
  ];
  variants.forEach(function(run, i) {
    var env = ready();
    assert.deepStrictEqual(plain(run(env)), UNIFORM_FAILURE, 'variant ' + i);
  });
});

test('QM-31d: بعد 5 محاولات فاشلة يُقفل المعرّف 15 دقيقة (لكل معرّف) ولا يتمدد القفل', function() {
  var env = ready([['sec1', 'أ', PIN], ['sec2', 'ب', PIN]]);
  for (var i = 0; i < 5; i++) {
    assert.deepStrictEqual(plain(env.svc.login('sec1', 'wrong' + i + 'zz')), UNIFORM_FAILURE, 'attempt ' + (i + 1));
  }
  var locked = plain(env.svc.login('sec1', PIN));
  assert.strictEqual(locked.error.code, 'QUEUE_LOGIN_LOCKED');
  assert.strictEqual(locked.error.details.retryAfterSec, 900, 'even the right PIN is refused while locked');
  assert.strictEqual(code(env.svc.login('sec2', PIN)), 'OK', 'lock is per operator id');

  env.advance(10 * MIN);
  assert.strictEqual(plain(env.svc.login('sec1', 'wrong-again')).error.details.retryAfterSec, 300, 'locked attempts do not extend the lock');
  env.advance(5 * MIN - 1000);
  assert.strictEqual(plain(env.svc.login('sec1', PIN)).error.details.retryAfterSec, 1);
  env.advance(1000);
  assert.strictEqual(code(env.svc.login('sec1', PIN)), 'OK', 'unlocked after exactly 15 minutes');
});

test('QM-31e: النجاح يصفّر العدّاد', function() {
  var env = ready();
  for (var i = 0; i < 4; i++) assert.strictEqual(code(env.svc.login('sec1', 'bad-pin-' + i)), 'QUEUE_LOGIN_FAILED');
  assert.strictEqual(code(env.svc.login('sec1', PIN)), 'OK');
  for (var j = 0; j < 4; j++) assert.strictEqual(code(env.svc.login('sec1', 'bad-pin-' + j)), 'QUEUE_LOGIN_FAILED', 'counter restarted at 0');
  assert.strictEqual(code(env.svc.login('sec1', 'bad-pin-5')), 'QUEUE_LOGIN_FAILED', 'fifth failure since reset');
  assert.strictEqual(code(env.svc.login('sec1', PIN)), 'QUEUE_LOGIN_LOCKED');
});

test('QM-31f: المحاولات الأقدم من نافذة 15 دقيقة لا تتراكم', function() {
  var env = ready();
  for (var i = 0; i < 4; i++) env.svc.login('sec1', 'bad-pin-' + i);
  env.advance(16 * MIN);
  for (var j = 0; j < 4; j++) assert.strictEqual(code(env.svc.login('sec1', 'bad-pin-' + j)), 'QUEUE_LOGIN_FAILED');
  assert.strictEqual(code(env.svc.login('sec1', PIN)), 'OK');
});

test('QM-31g: المعرّف المجهول يُقيَّد تماماً كالمعروف (لا تعداد للمعرّفات)', function() {
  var known = ready();
  var unknown = ready();
  var a = [];
  var b = [];
  for (var i = 0; i < 7; i++) {
    a.push(plain(known.svc.login('sec1', 'wrong-' + i + 'q')));
    b.push(plain(unknown.svc.login('ghost', 'wrong-' + i + 'q')));
  }
  assert.deepStrictEqual(a, b);
  assert.strictEqual(a[5].error.code, 'QUEUE_LOGIN_LOCKED');
});

test('QM-31h: المعرّفات غير الصالحة الشكل لا تنشئ مدخلات في الكاش', function() {
  var env = ready();
  ['A B', 'x'.repeat(100), '', null, undefined, 5, {}, 'bad!', 'عربي', 'a'].forEach(function(bad) {
    assert.deepStrictEqual(plain(env.svc.login(bad, PIN)), UNIFORM_FAILURE);
  });
  assert.strictEqual(env.state.cache.size, 0);
});

test('QM-31i: المعرّف يُطبَّع (trim + أحرف لاتينية صغيرة فقط) وتُحتسب المحاولات على المعرّف المطبَّع', function() {
  var env = ready();
  var data = loginOk(env, '  SEC1  ', PIN);
  assert.strictEqual(data.operator.id, 'sec1');
  assert.strictEqual(code(env.svc.login('ＳＥＣ１', PIN)), 'QUEUE_LOGIN_FAILED', 'full-width letters are not folded');
  for (var i = 0; i < 5; i++) env.svc.login(i % 2 ? 'SEC1' : 'sec1', 'bad-pin-' + i);
  assert.strictEqual(code(env.svc.login('sec1', PIN)), 'QUEUE_LOGIN_LOCKED');
});

test('QM-31j: الواجهة المعطّلة → QUEUE_DISABLED قبل أي احتساب للمحاولات', function() {
  var env = ready();
  env.owner(true);
  must(env.svc.ownerSetEnabled(false));
  env.owner(false);
  for (var i = 0; i < 8; i++) {
    assert.strictEqual(code(env.svc.login('sec1', i % 2 ? PIN : 'wrong-pin')), 'QUEUE_DISABLED');
  }
  assert.strictEqual(env.state.cache.size, 0, 'no counters while disabled');
  env.owner(true);
  must(env.svc.ownerSetEnabled(true));
  env.owner(false);
  assert.strictEqual(code(env.svc.login('sec1', 'wrong-pin')), 'QUEUE_LOGIN_FAILED');
  assert.strictEqual(code(env.svc.login('sec1', PIN)), 'OK');
});

test('QM-31k: تعطّل الكاش (أفضل جهد): الدخول يعمل والفشل موحّد ولا استثناء', function() {
  [{ cacheRead: true, cacheWrite: true }, { cacheThrows: true }].forEach(function(mode) {
    var env = ready();
    Object.keys(mode).forEach(function(k) { env.state.fail[k] = true; });
    assert.strictEqual(code(env.svc.login('sec1', PIN)), 'OK');
    assert.deepStrictEqual(plain(env.svc.login('sec1', 'wrong-pin')), UNIFORM_FAILURE);
    for (var i = 0; i < 8; i++) env.svc.login('sec1', 'wrong-pin');
    assert.strictEqual(code(env.svc.login('sec1', PIN)), 'OK', 'best effort: no lockout without a cache');
  });
});

test('QM-31m: إعادة تعيين المالك للـ PIN تفكّ قفل الدخول القائم لذلك المعرّف فقط', function() {
  var env = ready([['sec1', 'أ', PIN], ['sec2', 'ب', PIN]]);
  for (var i = 0; i < 5; i++) { env.svc.login('sec1', 'bad-pin-' + i); env.svc.login('sec2', 'bad-pin-' + i); }
  assert.strictEqual(code(env.svc.login('sec1', PIN)), 'QUEUE_LOGIN_LOCKED');
  assert.strictEqual(code(env.svc.login('sec2', PIN)), 'QUEUE_LOGIN_LOCKED');
  env.owner(true);
  must(env.svc.ownerSetOperator('sec1', 'أ', '246810'));
  env.owner(false);
  assert.strictEqual(code(env.svc.login('sec1', '246810')), 'OK', 'owner reset clears the lock for sec1');
  assert.strictEqual(code(env.svc.login('sec2', PIN)), 'QUEUE_LOGIN_LOCKED', 'other ids stay locked');
});

test('QM-31l: ما يُخزَّن في الكاش عدّاد فقط (لا PIN ولا سر ولا رمز)', function() {
  var env = ready();
  env.svc.login('sec1', 'wrong-pin-Zq');
  env.svc.login('sec1', 'wrong-pin-Zq');
  assert.strictEqual(env.state.cache.size, 1);
  var entry = Array.from(env.state.cache.entries())[0];
  assert.strictEqual(entry[0], 'qlogin:sec1');
  assert.deepStrictEqual(Object.keys(JSON.parse(entry[1].value)).sort(), ['c', 'f', 'u']);
  assert.ok(!entry[1].value.includes('wrong-pin'));
});

// ═════════════════════════════════════════════════════════════
// QM-32 — الرمز (الجلسة)
// ═════════════════════════════════════════════════════════════

test('QM-32a: رمز سليم يُرجع هوية المشغّل من الرمز الموقّع وحده', function() {
  var env = ready();
  var token = loginOk(env).token;
  var data = must(env.svc.verifyToken(token));
  assert.deepStrictEqual(data, {
    id: 'sec1', label: 'السكرتيرة', operatorId: 'queue:sec1',
    issuedAtMs: BASE_MS, expiresAtMs: BASE_MS + 12 * HOUR
  });
  assert.deepStrictEqual(must(env.svc.verifyToken(token, 'other-op', { id: 'x' })), data, 'extra arguments are ignored');
});

test('QM-32b: أي تلاعب بالتوقيع أو الحمولة أو الصيغة يُرفض QUEUE_TOKEN_INVALID', function() {
  var env = ready([['sec1', 'أ', PIN], ['sec2', 'ب', PIN]]);
  var a = loginOk(env, 'sec1').token.split('.');
  var b = loginOk(env, 'sec2').token.split('.');
  var payloadA = JSON.parse(unb64u(a[1]));

  var flipLast = a[2].slice(0, -1) + (a[2].slice(-1) === '0' ? '1' : '0');
  var flipFirst = (a[2][0] === '0' ? '1' : '0') + a[2].slice(1);
  var later = JSON.parse(JSON.stringify(payloadA)); later.exp += 1e9;
  var otherEp = JSON.parse(JSON.stringify(payloadA)); otherEp.ep = 2;

  var bad = [
    ['v1', a[1], flipLast].join('.'),
    ['v1', a[1], flipFirst].join('.'),
    ['v1', b[1], a[2]].join('.'),                       // حمولة مشغّل آخر بتوقيع الأول
    ['v1', b64u(JSON.stringify(later)), a[2]].join('.'),
    ['v1', b64u(JSON.stringify(otherEp)), a[2]].join('.'),
    ['v1', a[1], b[2]].join('.'),
    ['v1', a[1], a[2].toUpperCase()].join('.'),
    ['v1', a[1]].join('.'),
    ['v1', a[1], a[2], 'extra'].join('.'),
    ['v2', a[1], a[2]].join('.'),
    ['V1', a[1], a[2]].join('.'),
    ['', a[1], a[2]].join('.'),
    ['v1', '', a[2]].join('.'),
    ['v1', a[1], ''].join('.'),
    ['v1', a[1] + '=', a[2]].join('.'),
    ['v1', a[1].replace(/[A-Za-z]/, '+'), a[2]].join('.'),
    '..', '.', 'v1..', 'garbage', 'x'.repeat(5000), '😀.😀.😀',
    undefined, null, 0, 1, true, {}, [], [a.join('.')], function() {}
  ];
  bad.forEach(function(token, i) {
    assert.strictEqual(code(env.svc.verifyToken(token)), 'QUEUE_TOKEN_INVALID', 'variant ' + i);
  });
});

test('QM-32c: حد الانتهاء — قبل exp صالح، وعنده فصاعداً QUEUE_TOKEN_EXPIRED', function() {
  var env = ready();
  var data = loginOk(env);
  env.setNow(data.expiresAtMs - 1);
  assert.strictEqual(code(env.svc.verifyToken(data.token)), 'OK');
  env.setNow(data.expiresAtMs);
  assert.strictEqual(code(env.svc.verifyToken(data.token)), 'QUEUE_TOKEN_EXPIRED');
  env.setNow(data.expiresAtMs + 30 * 24 * HOUR);
  assert.strictEqual(code(env.svc.verifyToken(data.token)), 'QUEUE_TOKEN_EXPIRED');
});

test('QM-32d: تدوير EPOCH (ownerRevokeSessions) يُسقط كل الجلسات وتعمل الجلسات الجديدة', function() {
  var env = ready([['sec1', 'أ', PIN], ['sec2', 'ب', PIN]]);
  var a = loginOk(env, 'sec1').token;
  var b = loginOk(env, 'sec2').token;
  env.owner(true);
  var revoked = must(env.svc.ownerRevokeSessions());
  assert.deepStrictEqual(revoked, { revoked: true, epoch: 2 });
  assert.strictEqual(env.state.props.QUEUE_SESSION_EPOCH, '2');
  env.owner(false);
  assert.strictEqual(code(env.svc.verifyToken(a)), 'QUEUE_TOKEN_INVALID');
  assert.strictEqual(code(env.svc.verifyToken(b)), 'QUEUE_TOKEN_INVALID');
  var fresh = loginOk(env, 'sec1').token;
  assert.strictEqual(code(env.svc.verifyToken(fresh)), 'OK');
  assert.strictEqual(JSON.parse(unb64u(fresh.split('.')[1])).ep, 2);
});

test('QM-32e: مشغّل غير موجود في التخزين → الرمز غير صالح', function() {
  var env = ready();
  var token = loginOk(env).token;
  delete env.state.props.QUEUE_OPERATORS;
  assert.strictEqual(code(env.svc.verifyToken(token)), 'QUEUE_TOKEN_INVALID');
});

test('QM-32f: ترتيب الفحص — علم التفعيل ثم التوقيع ثم الانتهاء ثم EPOCH ثم المشغّل', function() {
  var env = ready();
  var data = loginOk(env);
  var parts = data.token.split('.');
  var tampered = ['v1', parts[1], parts[2].slice(0, -1) + (parts[2].slice(-1) === '0' ? '1' : '0')].join('.');

  // (i) توقيع تالف + منتهٍ ← INVALID (التوقيع قبل الانتهاء)
  env.setNow(data.expiresAtMs + HOUR);
  assert.strictEqual(code(env.svc.verifyToken(tampered)), 'QUEUE_TOKEN_INVALID');
  // (ii) توقيع صحيح، منتهٍ، وEPOCH غير مطابق ← EXPIRED (الانتهاء قبل EPOCH)
  assert.strictEqual(code(env.svc.verifyToken(forge(env, basePayload(env, { iat: BASE_MS, exp: BASE_MS + HOUR, ep: 99 })))), 'QUEUE_TOKEN_EXPIRED');
  env.setNow(BASE_MS);
  // (iii) توقيع صحيح، غير منتهٍ، EPOCH غير مطابق + مشغّل مجهول ← INVALID
  assert.strictEqual(code(env.svc.verifyToken(forge(env, basePayload(env, { ep: 99, op: 'ghost' })))), 'QUEUE_TOKEN_INVALID');
  // (iv) كل شيء صحيح لكن المشغّل مجهول / معطّل ← INVALID
  assert.strictEqual(code(env.svc.verifyToken(forge(env, basePayload(env, { op: 'ghost' })))), 'QUEUE_TOKEN_INVALID');
  // (v) علم التفعيل أولاً: حتى الرمز التالف يعطي QUEUE_DISABLED
  env.owner(true);
  must(env.svc.ownerSetEnabled(false));
  env.owner(false);
  assert.strictEqual(code(env.svc.verifyToken(tampered)), 'QUEUE_DISABLED');
  assert.strictEqual(code(env.svc.verifyToken(data.token)), 'QUEUE_DISABLED');
  assert.strictEqual(code(env.svc.verifyToken(undefined)), 'QUEUE_DISABLED');
});

test('QM-32g: حمولة موقّعة بشكل صحيح لكن حقولها غير صالحة تُرفض', function() {
  var env = ready();
  var variants = [
    { v: 2 }, { v: '1' }, { v: undefined }, { op: 'BAD OP' }, { op: 123 }, { op: undefined },
    { iat: 'x' }, { iat: null }, { exp: null }, { exp: 'later' }, { ep: 1.5 }, { ep: '1' }, { ep: undefined },
    { n: '' }, { n: 5 }, { n: undefined }
  ];
  variants.forEach(function(over, i) {
    var p = basePayload(env, over);
    Object.keys(over).forEach(function(k) { if (over[k] === undefined) delete p[k]; });
    assert.strictEqual(code(env.svc.verifyToken(forge(env, p))), 'QUEUE_TOKEN_INVALID', 'payload variant ' + i);
  });
  ['null', '[]', '"text"', '5', 'not json at all', '{"v":1}'].forEach(function(body) {
    assert.strictEqual(code(env.svc.verifyToken(forge(env, body))), 'QUEUE_TOKEN_INVALID', 'body ' + body);
  });
  assert.strictEqual(code(env.svc.verifyToken(forge(env, basePayload(env)))), 'OK', 'control: well-formed forged-by-test payload passes');
});

test('QM-32h: مقارنات السر والتوقيع ثابتة الزمن عبر QueueCrypto.constantTimeEqual', function() {
  var env = ready();
  var data = loginOk(env);
  var parts = data.token.split('.');

  env.clearLog();
  must(env.svc.verifyToken(data.token));
  var sigCompare = env.state.ctCalls.filter(function(c) { return c[1] === parts[2] && c[0] === parts[2]; });
  assert.ok(sigCompare.length >= 1, 'token signature compared with constantTimeEqual');

  env.clearLog();
  env.owner(true);
  var key = env.state.props.QUEUE_ENTRY_KEY;
  env.owner(false);
  must(env.svc.verifyEntry(key));
  assert.deepStrictEqual(env.state.ctCalls[0], [key, key], 'entry key compared with constantTimeEqual');
  env.svc.verifyEntry('wrong-key-xyz');
  assert.strictEqual(env.state.ctCalls.length, 2, 'the comparison also runs for wrong keys (no early exit)');

  env.clearLog();
  env.svc.login('sec1', 'wrong-pin');
  env.svc.login('ghost', 'wrong-pin');
  assert.strictEqual(env.state.ctCalls.length, 2, 'PIN hash compared for known and unknown operators alike');
  assert.ok(/^[0-9a-f]{64}$/.test(env.state.ctCalls[1][0]) && env.state.ctCalls[1][1] === '0'.repeat(64));

  var code0 = stripComments(readSource(SERVICE_FILE));
  assert.ok(!/(parts\[2\]|\.hash|expectedSignature|candidate|stored|secretRead\.data)\s*[!=]==?/.test(code0), 'no ===/!== on secrets or signatures');
  assert.ok(!/[!=]==?\s*(parts\[2\]|\w+\.hash|expectedSignature|candidate|stored|secretRead\.data)/.test(code0), 'no ===/!== (reverse) on secrets or signatures');
});

// ═════════════════════════════════════════════════════════════
// QM-33 — مفتاح الإيقاف وبوابة الدخول (جزء P2)
// ═════════════════════════════════════════════════════════════

test('QM-33a: verifyEntry يشترط علماً مفعّلاً ومفتاحاً مطابقاً، وكل رفض متطابق', function() {
  var DENIED = { ok: false, data: null, error: { code: 'QUEUE_ENTRY_DENIED', message: 'Queue entry denied', details: null } };

  // غير مهيّأ
  var fresh = createEnv();
  assert.deepStrictEqual(plain(fresh.svc.verifyEntry('anything')), DENIED);
  assert.deepStrictEqual(plain(fresh.svc.verifyEntry('')), DENIED);

  // مهيّأ لكن معطّل
  var env = createEnv();
  env.owner(true);
  must(env.svc.ownerInit());
  var key = env.state.props.QUEUE_ENTRY_KEY;
  assert.deepStrictEqual(plain(env.svc.verifyEntry(key)), DENIED, 'flag still off');

  must(env.svc.ownerSetEnabled(true));
  env.owner(false);
  assert.deepStrictEqual(plain(env.svc.verifyEntry(key)), { ok: true, data: { entry: true }, error: null });
  [key.slice(0, -1), key + '0', key.toUpperCase(), ' ' + key, '', undefined, null, 5, true, {}, [key], 'x'.repeat(10000)]
    .forEach(function(wrong, i) {
      assert.deepStrictEqual(plain(env.svc.verifyEntry(wrong)), DENIED, 'wrong key variant ' + i);
    });
});

test('QM-33b: القيمة النصية true حرفياً هي الوحيدة التي تفعّل الواجهة', function() {
  var env = ready();
  var key = (function() { env.owner(true); var k = plain(env.svc.ownerStatus()).data.entryKey; env.owner(false); return k; })();
  ['TRUE', 'True', '1', 'yes', ' true', 'true ', '', 'false', 'null'].forEach(function(value) {
    env.state.props.QUEUE_UI_ENABLED = value;
    assert.strictEqual(code(env.svc.login('sec1', PIN)), 'QUEUE_DISABLED', 'value "' + value + '"');
    assert.strictEqual(code(env.svc.verifyEntry(key)), 'QUEUE_ENTRY_DENIED');
  });
  delete env.state.props.QUEUE_UI_ENABLED;
  assert.strictEqual(code(env.svc.login('sec1', PIN)), 'QUEUE_DISABLED', 'absent => disabled');
  env.state.props.QUEUE_UI_ENABLED = 'true';
  assert.strictEqual(code(env.svc.login('sec1', PIN)), 'OK');
  assert.strictEqual(code(env.svc.verifyEntry(key)), 'OK');
});

test('QM-33c: ownerSetEnabled(false) يوقف الدخول والتحقق والبوابة فوراً، وقيمته الصارمة منطقية', function() {
  var env = ready();
  var token = loginOk(env).token;
  env.owner(true);
  var key = plain(env.svc.ownerStatus()).data.entryKey;

  ['true', 'false', 1, 0, null, undefined, {}, []].forEach(function(bad) {
    assert.strictEqual(code(env.svc.ownerSetEnabled(bad)), 'QUEUE_ARGUMENT_INVALID');
  });
  assert.strictEqual(env.state.props.QUEUE_UI_ENABLED, 'true', 'invalid values do not flip the flag');

  assert.deepStrictEqual(must(env.svc.ownerSetEnabled(false)), { enabled: false });
  env.owner(false);
  assert.strictEqual(code(env.svc.login('sec1', PIN)), 'QUEUE_DISABLED');
  assert.strictEqual(code(env.svc.verifyToken(token)), 'QUEUE_DISABLED');
  assert.strictEqual(code(env.svc.verifyEntry(key)), 'QUEUE_ENTRY_DENIED');

  env.owner(true);
  must(env.svc.ownerSetEnabled(true));
  env.owner(false);
  assert.strictEqual(code(env.svc.verifyToken(token)), 'OK', 'kill switch is temporary; revocation is ownerRevokeSessions');
});

test('QM-33d: الافتراضي معطّل بعد ownerInit وحده', function() {
  var env = createEnv();
  env.owner(true);
  must(env.svc.ownerInit());
  must(env.svc.ownerSetOperator('sec1', 'أ', PIN));
  assert.strictEqual(code(env.svc.login('sec1', PIN)), 'QUEUE_DISABLED');
  assert.strictEqual(plain(env.svc.ownerStatus()).data.enabled, false);
});

// ═════════════════════════════════════════════════════════════
// دوال المالك
// ═════════════════════════════════════════════════════════════

test('P2-owner-a: كل دالة مالك تُرجع ONLY_OWNER قبل أي قراءة تخزين أو قفل', function() {
  var env = ready();
  env.owner(false);
  var calls = [
    function() { return env.svc.ownerInit(); },
    function() { return env.svc.ownerSetOperator('bad id', '', 1); },
    function() { return env.svc.ownerSetOperator('sec9', 'اسم', PIN); },
    function() { return env.svc.ownerDisableOperator('sec1'); },
    function() { return env.svc.ownerSetEnabled(true); },
    function() { return env.svc.ownerSetEnabled('garbage'); },
    function() { return env.svc.ownerRevokeSessions(); },
    function() { return env.svc.ownerStatus(); }
  ];
  var before = JSON.stringify(env.state.props);
  env.clearLog();
  calls.forEach(function(call, i) {
    var r = plain(call());
    assert.strictEqual(r.error.code, 'ONLY_OWNER', 'call ' + i);
    assert.strictEqual(r.error.details, null);
  });
  assert.strictEqual(env.state.propLog.length, 0, 'no storage access before the owner check');
  assert.strictEqual(env.state.lockAcquisitions, 0);
  assert.strictEqual(JSON.stringify(env.state.props), before);
});

test('P2-owner-b: isOwnerContext الصارم — أي قيمة غير true أو أي استثناء = ONLY_OWNER', function() {
  var env = ready();
  [false, 'yes', 1, {}, null, undefined, 'true'].forEach(function(value) {
    env.owner(value);
    assert.strictEqual(code(env.svc.ownerStatus()), 'ONLY_OWNER', 'value ' + String(value));
  });
  env.owner(true);
  env.state.fail.ownerThrows = true;
  assert.strictEqual(code(env.svc.ownerStatus()), 'ONLY_OWNER');
  assert.strictEqual(code(env.svc.ownerRevokeSessions()), 'ONLY_OWNER');
});

test('P2-owner-c: ownerStatus — الشكل، ومفتاح الدخول وحده يظهر، ولا سرّ ولا hash ولا salt ولا PIN', function() {
  var env = createEnv();
  env.owner(true);
  var before = must(env.svc.ownerStatus());
  assert.deepStrictEqual(before, {
    enabled: false, entryKey: null, sessionSecretSet: false, epoch: 1, sessionTtlHours: 12, operators: []
  });

  must(env.svc.ownerInit());
  must(env.svc.ownerSetOperator('sec1', 'السكرتيرة', PIN_NON_HEX));
  must(env.svc.ownerSetOperator('sec2', 'الدكتور', '135790'));
  must(env.svc.ownerDisableOperator('sec2'));
  env.state.props.QUEUE_SESSION_TTL_HOURS = '8';
  var status = must(env.svc.ownerStatus());
  assert.deepStrictEqual(Object.keys(status), ['enabled', 'entryKey', 'sessionSecretSet', 'epoch', 'sessionTtlHours', 'operators']);
  assert.strictEqual(status.entryKey, env.state.props.QUEUE_ENTRY_KEY);
  assert.strictEqual(status.sessionSecretSet, true);
  assert.strictEqual(status.sessionTtlHours, 8);
  assert.deepStrictEqual(status.operators, [
    { id: 'sec1', label: 'السكرتيرة', enabled: true },
    { id: 'sec2', label: 'الدكتور', enabled: false }
  ]);

  var text = JSON.stringify(status);
  var records = JSON.parse(env.state.props.QUEUE_OPERATORS);
  assert.ok(!text.includes(env.state.props.QUEUE_SESSION_SECRET));
  records.forEach(function(r) { assert.ok(!text.includes(r.hash) && !text.includes(r.salt)); });
  assert.ok(!text.includes(PIN_NON_HEX) && !text.includes('135790'));
});

// ═════════════════════════════════════════════════════════════
// QM-37 — لا أسرار ولا تتبّع مكدّس في الردود (ديناميكي)
// ═════════════════════════════════════════════════════════════

test('QM-37a: سيناريو كامل — لا سرّ ولا hash ولا salt ولا PIN في أي رد (والمفتاح في ownerStatus وحده)', function() {
  var env = createEnv();
  env.owner(true);
  var log = [];
  function rec(result) { log.push(plain(result)); return result; }

  rec(env.svc.ownerInit());
  rec(env.svc.ownerSetOperator('sec1', 'السكرتيرة', PIN_NON_HEX));
  rec(env.svc.ownerSetOperator('sec2', 'الدكتور', 'Kp82#mT'));
  rec(env.svc.ownerSetEnabled(true));
  env.owner(false);
  var key = env.state.props.QUEUE_ENTRY_KEY;
  var tokenData = rec(env.svc.login('sec1', PIN_NON_HEX));
  rec(env.svc.login('sec1', 'wrong-pin-Q1'));
  rec(env.svc.login('ghost', 'wrong-pin-Q2'));
  rec(env.svc.verifyToken(plain(tokenData).data.token));
  rec(env.svc.verifyToken('garbage'));
  rec(env.svc.verifyEntry(key));
  rec(env.svc.verifyEntry('wrong'));
  env.owner(true);
  rec(env.svc.ownerDisableOperator('sec2'));
  rec(env.svc.ownerRevokeSessions());
  var statusResult = env.svc.ownerStatus();
  env.owner(false);
  rec(env.svc.login('sec1', PIN_NON_HEX));

  var forbidden = [env.state.props.QUEUE_SESSION_SECRET, PIN_NON_HEX, 'Kp82#mT', 'wrong-pin-Q1', 'wrong-pin-Q2']
    .concat(JSON.parse(env.state.props.QUEUE_OPERATORS).reduce(function(all, r) { return all.concat([r.hash, r.salt]); }, []));
  var text = JSON.stringify(log);
  forbidden.forEach(function(secret) { assert.ok(!text.includes(secret), 'leaked: ' + secret.slice(0, 6) + '…'); });
  assert.ok(!text.includes(key), 'entry key appears only in ownerStatus');
  assert.ok(JSON.stringify(plain(statusResult)).includes(key), 'ownerStatus does expose the entry key for the link');
});

test('QM-37b: أخطاء التخزين والتشفير الداخلية لا تسرّب نص الاستثناء ولا تتبّع المكدّس', function() {
  var modes = [{ propsRead: true }, { propsWrite: true }, { cryptoThrows: true }, { cacheThrows: true }];
  modes.forEach(function(mode) {
    var env = ready([['sec1', 'أ', PIN]]);
    var token = loginOk(env).token;
    Object.keys(mode).forEach(function(k) { env.state.fail[k] = true; });
    var results = [];
    env.owner(false);
    results.push(env.svc.verifyEntry('x'), env.svc.login('sec1', PIN), env.svc.login('sec1', 'bad-pin-1'),
      env.svc.verifyToken(token), env.svc.verifyToken('garbage'));
    env.owner(true);
    results.push(env.svc.ownerInit(), env.svc.ownerSetOperator('sec7', 'ن', PIN), env.svc.ownerDisableOperator('sec1'),
      env.svc.ownerSetEnabled(false), env.svc.ownerRevokeSessions(), env.svc.ownerStatus());
    results.push(env.repo.isEnabled(), env.repo.getEntryKey(), env.repo.getSessionSecret(), env.repo.getEpoch(),
      env.repo.getSessionTtlHours(), env.repo.listOperators(), env.repo.findOperator('sec1'),
      env.repo.bumpEpoch(), env.repo.initSecretsIfMissing());
    var text = JSON.stringify(plain(results));
    assert.ok(!text.includes(MARKER), 'raw exception text leaked in mode ' + JSON.stringify(mode));
    assert.ok(!/\n\s+at\s|\.js:\d+/.test(text), 'stack trace leaked in mode ' + JSON.stringify(mode));
    assert.strictEqual(env.state.lockHeld, false, 'lock released after failure');
  });
});

test('QM-37c: الأخطاء الداخلية تتحول إلى QUEUE_INTERNAL_ERROR بلا details حساسة', function() {
  var env = ready();
  env.state.fail.propsRead = true;
  var r = plain(env.svc.login('sec1', PIN));
  assert.strictEqual(r.error.code, 'QUEUE_INTERNAL_ERROR');
  assert.strictEqual(r.error.details, null);
  env.state.fail.propsRead = false;
  env.state.fail.cryptoThrows = true;
  var c = plain(env.svc.login('sec1', PIN));
  assert.strictEqual(c.error.code, 'QUEUE_INTERNAL_ERROR');
  assert.strictEqual(c.error.details, 'Error', 'only the error class name');
});

// ═════════════════════════════════════════════════════════════
// المتانة وشكل Result
// ═════════════════════════════════════════════════════════════

const FUZZ = [
  undefined, null, true, false, 0, 1, -1, NaN, Infinity, '', ' ', 'a', 'sec1', '__proto__', 'constructor',
  'x'.repeat(1000), 'x'.repeat(100000), '\u0000', '\n', 'v1..', 'v1.a.b', '😀', {}, [], ['sec1'],
  { id: 'sec1' }, { toString: function() { throw new Error('boom'); } }, function() { return 1; }, Symbol('s'), BigInt(10)
];

function assertResultShape(value, label) {
  assert.ok(value && typeof value === 'object', label + ': not an object');
  assert.strictEqual(typeof value.ok, 'boolean', label + ': ok must be boolean');
  if (value.ok) {
    assert.strictEqual(value.error, null, label + ': ok result carries an error');
  } else {
    assert.strictEqual(typeof value.error.code, 'string', label + ': code');
    assert.strictEqual(typeof value.error.message, 'string', label + ': message');
  }
}

test('P2-robust-a: كل دالة عامة تُرجع Result ولا ترمي أبداً مهما كان المدخل (حالتان للنظام)', function() {
  var calls = 0;
  [true, false].forEach(function(enabledAndOwner) {
    var env = ready();
    env.owner(enabledAndOwner);
    if (!enabledAndOwner) { env.owner(true); must(env.svc.ownerSetEnabled(false)); env.owner(false); }
    var key = env.state.props.QUEUE_ENTRY_KEY;
    var svc = env.svc;
    FUZZ.forEach(function(v) {
      [
        function() { return svc.verifyEntry(v); },
        function() { return svc.login(v, v); },
        function() { return svc.login('sec1', v); },
        function() { return svc.login(v, PIN); },
        function() { return svc.verifyToken(v); },
        function() { return svc.ownerSetOperator(v, 'lbl', 'pin123'); },
        function() { return svc.ownerSetOperator('okid', v, 'pin123'); },
        function() { return svc.ownerSetOperator('okid', 'lbl', v); },
        function() { return svc.ownerDisableOperator(v); },
        function() { return svc.ownerSetEnabled(v); }
      ].forEach(function(fn, idx) {
        var out;
        try { out = fn(); } catch (e) { assert.fail('threw for fuzz value (call #' + idx + '): ' + e.message); }
        assertResultShape(out, 'fuzz call #' + idx);
        calls++;
      });
    });
    assert.ok(key);
  });
  assert.ok(calls > 400);
});

test('P2-robust-b: دوال المستودع العامة تُرجع Result، وlistOperators عرض عام بلا salt/hash', function() {
  var env = ready();
  var repo = env.repo;
  [
    repo.isEnabled(), repo.getEntryKey(), repo.getSessionSecret(), repo.getEpoch(), repo.getSessionTtlHours(),
    repo.listOperators(), repo.findOperator('sec1'), repo.findOperator('ghost'),
    repo.saveOperator(null), repo.saveOperator({}), repo.setEnabled('x'), repo.disableOperator('sec1', 'x'),
    repo.disableOperator('ghost', 1), repo.bumpEpoch(), repo.initSecretsIfMissing()
  ].forEach(function(r, i) { assertResultShape(r, 'repo call #' + i); });

  var list = plain(repo.listOperators()).data;
  assert.deepStrictEqual(list, [{ id: 'sec1', label: 'السكرتيرة', enabled: true }]);
  var full = plain(repo.findOperator('sec1')).data;
  assert.deepStrictEqual(Object.keys(full).sort(), ['enabled', 'hash', 'id', 'label', 'salt', 'sessionsNotBeforeMs']);
  assert.strictEqual(plain(repo.findOperator('ghost')).error.code, 'QUEUE_OPERATOR_NOT_FOUND');
  assert.strictEqual(plain(repo.saveOperator({ id: 'sec1' })).error.code, 'QUEUE_OPERATOR_INVALID');
});

test('P2-robust-c: سجل مشغّل قديم بلا sessionsNotBeforeMs يُقبل (القيمة 0)', function() {
  var env = ready();
  var record = JSON.parse(env.state.props.QUEUE_OPERATORS)[0];
  delete record.sessionsNotBeforeMs;
  env.state.props.QUEUE_OPERATORS = JSON.stringify([record]);
  assert.strictEqual(code(env.svc.login('sec1', PIN)), 'OK');
  assert.strictEqual(plain(env.repo.findOperator('sec1')).data.sessionsNotBeforeMs, 0);
});

// ═════════════════════════════════════════════════════════════
// فحوص بنيوية (QM-37 جزء static، وقواعد الدستور ذات الصلة)
// ═════════════════════════════════════════════════════════════

test('QM-37d (static): لا تسجيل ولا Date ولا Math.random ولا eval ولا Sheets/Calendar/UrlFetch في ملفَّي P2', function() {
  [SERVICE_FILE, REPO_FILE].forEach(function(rel) {
    var src = readSource(rel);
    new vm.Script(src, { filename: rel });   // صياغة صحيحة (ما يعادل node --check)
    var code1 = stripComments(src);
    [
      [/\bnew\s+Date\s*\(\s*\)/, 'new Date()'],
      [/\bDate\s*\.\s*now\s*\(/, 'Date.now()'],
      [/Math\s*\.\s*random/, 'Math.random'],
      [/\beval\s*\(/, 'eval'],
      [/new\s+Function\b/, 'new Function'],
      [/SpreadsheetApp|CalendarApp|UrlFetchApp|GoogleSheets|GoogleCalendar|CalendarRepository|WhatsAppAdapter|Calendar\s*\./, 'Sheets/Calendar/UrlFetch/WhatsApp'],
      [/\bLogger\b|console\s*\.|LogRepository|LogService|SYSTEM_LOG|DriveApp|MailApp/, 'logging or unrelated services'],
      [/CacheService/, 'CacheService (only QueueCache may touch it)']
    ].forEach(function(rule) {
      assert.ok(!rule[0].test(code1), rel + ' contains forbidden ' + rule[1]);
    });
  });
});

test('QM-37e (static): QueueAccessService لا يعرف PropertiesService ولا Lock ولا LockService (حدّها المستودع)', function() {
  var svc = stripComments(readSource(SERVICE_FILE));
  assert.ok(!/PropertiesService|LockService|\bLock\s*\./.test(svc));
  assert.ok(/Clock\s*\.\s*now\s*\(\s*\)/.test(svc), 'time comes from Clock.now()');
  assert.ok(/QueueCrypto\s*\.\s*constantTimeEqual/.test(svc));
  assert.ok(/QueueOwnerContext\s*\.\s*isOwnerContext/.test(svc));

  var repo = stripComments(readSource(REPO_FILE));
  assert.ok(/PropertiesService\s*\.\s*getScriptProperties/.test(repo));
  assert.ok(/Lock\s*\.\s*runExclusive/.test(repo));
  assert.ok(!/\b[A-Z][A-Za-z]+Service\b/.test(repo.replace(/PropertiesService/g, '')), 'repository must not depend on any Application service');
  assert.ok(!/QueueAccessService/.test(repo), 'dependency direction: Repository must not call Application');
});

test('QM-37f (static): لا أسرار أو قيم سرية ثابتة في المصدر (غير الأصفار الوهمية)', function() {
  [SERVICE_FILE, REPO_FILE].forEach(function(rel) {
    var literals = stripComments(readSource(rel)).match(/[0-9a-fA-F]{24,}/g) || [];
    literals.forEach(function(lit) {
      assert.ok(/^0+$/.test(lit), rel + ' embeds a hex-looking constant: ' + lit.slice(0, 8));
    });
  });
});

test('QM-65 (جزء P2): كل ملف يعرّف اسماً عاماً واحداً فقط، وهو فريد في المستودع (مساحة أسماء Apps Script واحدة)', function() {
  var declared = {};
  function scan(dir) {
    fs.readdirSync(path.join(ROOT, dir), { withFileTypes: true }).forEach(function(entry) {
      var rel = dir ? dir + '/' + entry.name : entry.name;
      if (entry.isDirectory()) {
        if (['tests', 'node_modules', '.git', '.github', 'docs'].indexOf(entry.name) >= 0) return;
        scan(rel);
      } else if (entry.name.endsWith('.js') && !entry.name.endsWith('.test.js')) {
        stripComments(readSource(rel)).split('\n').forEach(function(line) {
          var m = /^(?:const|let|var|function|class)\s+([A-Za-z_$][\w$]*)/.exec(line);
          if (m) (declared[m[1]] = declared[m[1]] || []).push(rel);
        });
      }
    });
  }
  scan('');
  assert.deepStrictEqual(declared.QueueAccessService, [SERVICE_FILE]);
  assert.deepStrictEqual(declared.QueueOperatorRepository, [REPO_FILE]);

  [SERVICE_FILE, REPO_FILE].forEach(function(rel) {
    var names = [];
    stripComments(readSource(rel)).split('\n').forEach(function(line) {
      var m = /^(?:const|let|var|function|class)\s+([A-Za-z_$][\w$]*)/.exec(line);
      if (m) names.push(m[1]);
    });
    assert.strictEqual(names.length, 1, rel + ' must declare exactly one top-level name: ' + names.join(','));
  });
});

// ─────────────────────────────────────────────────────────────
// المشغّل
// ─────────────────────────────────────────────────────────────

var passed = 0;
var failures = [];
tests.forEach(function(t) {
  try {
    t.fn();
    passed += 1;
    console.log('PASS: ' + t.name);
  } catch (e) {
    failures.push(t.name);
    console.log('FAIL: ' + t.name + '\n      ' + String(e && e.stack ? e.stack : e).split('\n').slice(0, 6).join('\n      '));
  }
});

console.log('\nAutomated QM-1 P2 (access & operators) acceptance: ' + passed + '/' + tests.length + ' PASS');
if (failures.length) {
  console.log('FAILED: ' + failures.length);
  process.exit(1);
}
