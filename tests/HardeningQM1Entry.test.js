'use strict';

/**
 * HardeningQM1Entry.test.js
 * HAMZAWE-QM1-QUEUE-MANAGEMENT-v1 — الحزمة P5: طبقة الدخول والبوابة
 *
 * يغطي معايير القبول QM-33 إلى QM-37 (وQM-38 جزئيًا: اللمسة الوحيدة لـ doPost
 * هي ألا يعرّفه هذا الملف ولا يشير إليه؛ تجزئة الملفات المحمية تتولاها P8).
 *   QueueWebApp.js : doGet + QUEUE_login/getBoard/mark/revealPhone + QUEUE_owner*
 *   Diagnostics: arbitrary service and Apps Script exception messages must never enter SYSTEM_LOG.
 *
 * العالم: الاختبار يحمّل في vm الملفات الحقيقية لـ P1 (QueueCrypto، QueueCache،
 * QueueOwnerContext، QueueBookingToken) وP2 (QueueOperatorRepository،
 * QueueAccessService) وP3 (QueueBoardService، BusNumberCalculator) فوق بدائل
 * Apps Script (Utilities، Session، CacheService، PropertiesService، LockService،
 * HtmlService، ContentService، GoogleSheets بمراقب قراءة).
 * P4 على مستويين: (1) اختبارات الوحدة تستعمل بديلًا لتواقيع §6.3 يسجّل السياق
 * الواصل بالضبط ويحقن الأعطال بسهولة؛ (2) اختبارات «P4 الحقيقية» (createWorld
 * بخيار realAttendance) تحمّل Application/AttendanceService.js الحقيقي فوق
 * مخزن وهمي يقبل الكتابتين المشروعتين فقط (تحديث صف الموعد وإلحاق التدقيق)،
 * فتُثبت أن ما تبنيه P5 تقبله P4 وأن ما تعيده P4 تترجمه P5.
 *
 * التشغيل: TZ=Asia/Baghdad node tests/HardeningQM1Entry.test.js
 */

const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.resolve(__dirname, '..');

const DAY = '20260904';
const NOW_MS = Date.parse('2026-09-04T13:30:00.000Z');   // 16:30 بتوقيت العيادة
const OWNER_EMAIL = 'owner@example.com';

const PIN_1 = '246810';
const PIN_2 = '135790';

const AVAILABILITY_HEADERS = [
  'slot_id', 'date', 'time', 'sort_key', 'status', 'is_available', 'patient_name',
  'phone', 'calendar_event_id', 'Reminder_sent', 'whatsapp_message_id',
  'reserved_until', 'reserved_until_unix'
];
const AUDIT_HEADERS = [
  'operator_id', 'calendar_event_id', 'calendar_id', 'slot_id', 'decision',
  'from_status', 'to_status', 'outcome', 'error_code', 'timestamp'
];
const DEFAULT_SETTINGS = { work_start: '16:00', work_end: '20:00', 'Slot Duration (min)': 15 };

// ملفات الإنتاج الحقيقية (بترتيب الاعتماد). QueueWebApp.js آخرها.
// ملفات P4 الحقيقية وما تحتاجه (تُحمَّل عند realAttendance فقط).
const REAL_ATTENDANCE_FILES = [
  ['StateMachine.js', 'StateMachine'],
  ['Domain/Validators.js', 'Validators'],
  ['AppointmentRepository.js', 'AppointmentRepository'],
  ['Application/AttendanceService.js', 'AttendanceService']
];

const REAL_FILES = [
  ['Result.js', 'Result'],
  ['Config.js', 'Config'],
  ['Utils/LegacySlotTimeParser.js', 'LegacySlotTimeParser'],
  ['Utils/DateUtils.js', 'DateUtils'],
  ['Infrastructure/QueueCrypto.js', 'QueueCrypto'],
  ['Infrastructure/QueueCache.js', 'QueueCache'],
  ['Infrastructure/QueueOwnerContext.js', 'QueueOwnerContext'],
  ['Infrastructure/Lock.js', 'Lock'],
  ['LogRepository.js', 'LogRepository'],
  ['Repositories/SlotRepository.js', 'SlotRepository'],
  ['SettingsRepository.js', 'SettingsRepository'],
  ['Repositories/AttendanceAuditRepository.js', 'AttendanceAuditRepository'],
  ['Repositories/AttendanceAuditReadRepository.js', 'AttendanceAuditReadRepository'],
  ['Repositories/QueueOperatorRepository.js', 'QueueOperatorRepository'],
  ['BusNumberCalculator.js', 'BusNumberCalculator'],
  ['Application/QueueBookingToken.js', 'QueueBookingToken'],
  ['Application/QueueBoardService.js', 'QueueBoardService'],
  ['Application/QueueAccessService.js', 'QueueAccessService'],
  ['QueueWebApp.js', 'QueueWebApp']
];

// أي لمسة لهذه المراجع خرق: تقويم، شبكة، جداول مباشرة.
const TRIPWIRES = ['CalendarApp', 'GoogleCalendar', 'CalendarRepository', 'UrlFetchApp', 'SpreadsheetApp', 'Logger'];

const PUBLIC_FUNCTIONS = [
  'doGet', 'QUEUE_login', 'QUEUE_getBoard', 'QUEUE_mark', 'QUEUE_revealPhone',
  'QUEUE_ownerInit', 'QUEUE_ownerSetOperator', 'QUEUE_ownerDisableOperator',
  'QUEUE_ownerSetEnabled', 'QUEUE_ownerRevokeSessions', 'QUEUE_ownerStatus'
];

// ══════════════════════════════════════════════════════════
// أدوات عامة
// ══════════════════════════════════════════════════════════

// شرط مسبق صريح: هذا الاختبار تكاملي (يحمّل P1 وP2 وP3 وP4 الحقيقية). إن غابت
// ملفات منها يفشل فورًا برسالة واضحة بدل أخطاء تحميل مبهمة.
const PREREQUISITES = REAL_FILES.concat(REAL_ATTENDANCE_FILES).map(function(entry) { return entry[0]; })
  .filter(function(file) { return file !== 'QueueWebApp.js'; });
const MISSING_PREREQUISITES = PREREQUISITES.filter(function(file) { return !fs.existsSync(path.join(ROOT, file)); });
if (MISSING_PREREQUISITES.length) {
  console.log('FAIL  HardeningQM1Entry needs the P1-P4 modules in the tree; missing: ' + MISSING_PREREQUISITES.join(', '));
  process.exit(1);
}

const tests = [];
function test(name, fn) {
  tests.push({ name: name, fn: fn });
}

function plain(value) {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
}

function pad(n, width) {
  return String(n).padStart(width, '0');
}

function text(value) {
  return (value === null || value === undefined) ? '' : String(value);
}

function stripComments(source) {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:\\'"`])\/\/[^\n]*/g, '$1');
}

function toSignedBytes(buffer) {
  return Array.from(buffer, function(b) { return b > 127 ? b - 256 : b; });
}

// ══════════════════════════════════════════════════════════
// تجهيزات الصفوف
// ══════════════════════════════════════════════════════════

let slotSeq = 0;
function slotRow(time, status, overrides) {
  slotSeq += 1;
  return Object.assign({
    slot_id: 'SLT_' + pad(slotSeq, 4),
    date: '2026-09-04',
    time: time,
    sort_key: DAY + time.replace(':', ''),
    status: status,
    is_available: true,
    patient_name: '',
    phone: '',
    calendar_event_id: '',
    Reminder_sent: '',
    whatsapp_message_id: '',
    reserved_until: '',
    reserved_until_unix: ''
  }, overrides || {});
}

function person(n) {
  const code = pad(n, 3);
  return { patient_name: 'مراجع ' + n, phone: '9647700000' + code, calendar_event_id: 'EVT_' + code };
}

/** يوم صغير: خمسة مراجعين بحالات متنوعة. */
function smallDayRows() {
  return [
    slotRow('16:00', 'CONFIRMED', Object.assign(person(1), { slot_id: 'SLT_A' })),
    slotRow('16:15', 'CONFIRMED', Object.assign(person(2), { slot_id: 'SLT_B' })),
    slotRow('16:30', 'CONFIRMED', Object.assign(person(3), { slot_id: 'SLT_C' })),
    slotRow('16:45', 'COMPLETED', Object.assign(person(4), { slot_id: 'SLT_D' })),
    slotRow('17:00', 'FREE', { slot_id: 'SLT_E' })
  ];
}

// ══════════════════════════════════════════════════════════
// عالم الاختبار
// ══════════════════════════════════════════════════════════

function makeTripwire(name, state) {
  return new Proxy(function() {}, {
    get: function(target, prop) {
      if (prop === Symbol.toPrimitive || prop === 'then') return undefined;
      state.forbidden.push(name + '.' + String(prop));
      throw new Error('FORBIDDEN_TOUCH: ' + name + '.' + String(prop));
    },
    apply: function() {
      state.forbidden.push(name + '()');
      throw new Error('FORBIDDEN_CALL: ' + name);
    }
  });
}

function createWorld(options) {
  const opts = options || {};
  const state = {
    nowMs: NOW_MS,
    clockCalls: 0,
    props: {},
    propReads: 0,
    propWrites: 0,
    cache: {},
    activeEmail: OWNER_EMAIL,
    effectiveEmail: OWNER_EMAIL,
    lockFail: false,
    failLog: false,
    sheets: {
      Availability: { headers: AVAILABILITY_HEADERS.slice(), rows: [] },
      Settings: { headers: Object.keys(DEFAULT_SETTINGS), rows: [JSON.parse(JSON.stringify(DEFAULT_SETTINGS))] },
      ATTENDANCE_AUDIT: { headers: AUDIT_HEADERS.slice(), rows: [] }
    },
    logRows: [],
    writes: [],
    forbidden: [],
    consoleCalls: 0,
    calls: [],              // سجل مرتب لاستدعاءات الخدمات المراقَبة
    html: { files: [], titles: [], metas: [], xframe: [], templates: [] },
    content: { texts: [] },
    htmlCreateFails: false,
    attendanceContexts: [], // ما وصل بديل P4 (للتحقق من بناء السياق)
    attendanceFail: null,   // { code, details } لحقن فشل
    attendanceThrow: null,
    sheetWrites: [],        // الكتابتان المشروعتان فقط عبر مخزن P4 الحقيقي
    lockAcquires: 0,
    lockFailOnAcquire: 0,   // رقم الاستحواذ الذي يفشل (0 = لا شيء)
    swallowWrite: false,    // F-14: تقرير نجاح كتابة لا تُحفظ
    auditFail: false
  };

  function numbered(sheetName) {
    return state.sheets[sheetName].rows.map(function(row, index) {
      return Object.assign({}, row, { _rowNumber: index + 2 });
    });
  }

  const readApi = {
    getAllRows: function(sheetName) { return numbered(sheetName); },
    queryRows: function(sheetName, predicate) { return numbered(sheetName).filter(predicate); },
    findRowByColumn: function(sheetName, columnName, value) {
      const rows = numbered(sheetName);
      for (let i = 0; i < rows.length; i++) {
        if (String(rows[i][columnName]) === String(value)) return rows[i];
      }
      return null;
    },
    getHeaders: function(sheetName) {
      if (!state.sheets[sheetName]) throw new Error('SHEET_NOT_FOUND: ' + sheetName);
      return state.sheets[sheetName].headers.slice();
    },
    // كتابتا مسار P4 الحقيقي فقط (تُسجَّل في sheetWrites): تحديث صف الموعد وإلحاق التدقيق.
    updateRowByColumn: function(sheetName, columnName, value, fields) {
      state.sheetWrites.push({ op: 'updateRowByColumn', sheet: sheetName, fields: JSON.parse(JSON.stringify(fields)) });
      if (sheetName !== 'Availability') {
        state.writes.push('updateRowByColumn:' + String(sheetName));
        throw new Error('READ_ONLY_VIOLATION: updateRowByColumn ' + String(sheetName));
      }
      const row = state.sheets.Availability.rows.filter(function(r) { return String(r[columnName]) === String(value); })[0];
      if (!row) return false;
      if (state.swallowWrite) return true;
      Object.keys(fields).forEach(function(key) { if (AVAILABILITY_HEADERS.indexOf(key) !== -1) row[key] = fields[key]; });
      return true;
    },
    appendRows: function(sheetName, rows) {
      state.sheetWrites.push({ op: 'appendRows', sheet: sheetName, count: rows.length });
      if (sheetName !== 'ATTENDANCE_AUDIT') {
        state.writes.push('appendRows:' + String(sheetName));
        throw new Error('READ_ONLY_VIOLATION: appendRows ' + String(sheetName));
      }
      if (state.auditFail) return sandbox.Result.fail('APPEND_FAILED', 'injected audit failure');
      rows.forEach(function(values) {
        const object = {};
        sandbox.AttendanceAuditRepository.HEADERS.forEach(function(header, i) { object[header] = values[i]; });
        state.sheets.ATTENDANCE_AUDIT.rows.push(object);
      });
      return sandbox.Result.ok({ inserted: rows.length });
    },
    getOrCreateSheet: function(sheetName) {
      state.sheetWrites.push({ op: 'getOrCreateSheet', sheet: sheetName });
    },
    // الكتابة الوحيدة المسموحة: سطر تشخيص في SYSTEM_LOG عبر LogRepository.
    appendRow: function(sheetName, entry) {
      if (sheetName !== 'SYSTEM_LOG') {
        state.writes.push('appendRow:' + String(sheetName));
        throw new Error('READ_ONLY_VIOLATION: appendRow ' + String(sheetName));
      }
      if (state.failLog) throw new Error('LOG_SHEET_UNAVAILABLE');
      state.logRows.push(JSON.parse(JSON.stringify(entry)));
    }
  };
  const googleSheets = new Proxy(readApi, {
    get: function(target, prop) {
      if (Object.prototype.hasOwnProperty.call(target, prop)) return target[prop];
      return function() {
        state.writes.push(String(prop));
        throw new Error('READ_ONLY_VIOLATION: GoogleSheets.' + String(prop));
      };
    }
  });

  const scriptProperties = {
    getProperty: function(key) {
      state.propReads += 1;
      return Object.prototype.hasOwnProperty.call(state.props, key) ? state.props[key] : null;
    },
    setProperty: function(key, value) {
      state.propWrites += 1;
      state.props[key] = String(value);
    }
  };

  const sandbox = {
    GoogleSheets: googleSheets,
    Clock: { now: function() { state.clockCalls += 1; return new Date(state.nowMs); } },
    ULID: { generate: function() { return 'TEST_ULID'; } },
    console: {
      log: function() { state.consoleCalls += 1; },
      info: function() { state.consoleCalls += 1; },
      warn: function() { state.consoleCalls += 1; },
      error: function() { state.consoleCalls += 1; }
    },
    Utilities: {
      DigestAlgorithm: { SHA_256: 'SHA_256' },
      Charset: { UTF_8: 'UTF_8' },
      computeDigest: function(algorithm, value) {
        return toSignedBytes(crypto.createHash('sha256').update(value, 'utf8').digest());
      },
      computeHmacSha256Signature: function(value, key) {
        if (typeof key !== 'string' || key === '') throw new Error('Empty key');
        return toSignedBytes(crypto.createHmac('sha256', Buffer.from(key, 'utf8')).update(value, 'utf8').digest());
      },
      base64EncodeWebSafe: function(data) {
        return Buffer.from(data, 'utf8').toString('base64').replace(/\+/g, '-').replace(/\//g, '_');
      },
      base64DecodeWebSafe: function(encoded) {
        if (typeof encoded !== 'string' || encoded.length % 4 !== 0 || !/^[A-Za-z0-9_-]*={0,2}$/.test(encoded)) {
          throw new Error('Invalid base64 input');
        }
        return toSignedBytes(Buffer.from(encoded.replace(/-/g, '+').replace(/_/g, '/'), 'base64'));
      },
      newBlob: function(bytes) {
        return {
          getDataAsString: function() {
            return Buffer.from(Array.from(bytes, function(b) { return b & 0xFF; })).toString('utf8');
          }
        };
      },
      getUuid: function() { return crypto.randomUUID(); }
    },
    Session: {
      getActiveUser: function() { return { getEmail: function() { return state.activeEmail; } }; },
      getEffectiveUser: function() { return { getEmail: function() { return state.effectiveEmail; } }; }
    },
    CacheService: {
      getScriptCache: function() {
        return {
          get: function(key) { return Object.prototype.hasOwnProperty.call(state.cache, key) ? state.cache[key] : null; },
          put: function(key, value) { state.cache[key] = value; },
          remove: function(key) { delete state.cache[key]; }
        };
      }
    },
    PropertiesService: { getScriptProperties: function() { return scriptProperties; } },
    LockService: {
      getScriptLock: function() {
        return {
          waitLock: function() {
            state.lockAcquires += 1;
            if (state.lockFail || (state.lockFailOnAcquire && state.lockAcquires === state.lockFailOnAcquire)) throw new Error('Lock timeout');
          },
          releaseLock: function() {}
        };
      }
    },
    HtmlService: {
      createHtmlOutputFromFile: function(file) {
        if (state.htmlCreateFails) throw new Error('No HTML file named ' + file);
        state.html.files.push(file);
        const output = {
          kind: 'html',
          file: file,
          setTitle: function(title) { state.html.titles.push(title); return output; },
          addMetaTag: function(name, content) { state.html.metas.push([name, content]); return output; },
          setXFrameOptionsMode: function(mode) { state.html.xframe.push(mode); return output; }
        };
        return output;
      },
      createTemplateFromFile: function(file) { state.html.templates.push(file); throw new Error('templates are not allowed'); },
      createTemplate: function() { state.html.templates.push('inline'); throw new Error('templates are not allowed'); },
      createHtmlOutput: function() { state.html.templates.push('inline-output'); throw new Error('inline HTML is not allowed'); },
      XFrameOptionsMode: { ALLOWALL: 'ALLOWALL', DEFAULT: 'DEFAULT' }
    },
    ContentService: {
      MimeType: { TEXT: 'TEXT' },
      createTextOutput: function(value) {
        state.content.texts.push(value);
        return { kind: 'text', text: value };
      }
    }
  };
  TRIPWIRES.forEach(function(name) { sandbox[name] = makeTripwire(name, state); });

  vm.createContext(sandbox);
  // أحد الأمرين: Date من نطاق vm نفسه كما في Apps Script (نطاق V8 واحد).
  const SandboxDate = vm.runInContext('Date', sandbox);
  sandbox.Clock.now = function() { state.clockCalls += 1; return new SandboxDate(state.nowMs); };

  REAL_FILES.concat(opts.realAttendance ? REAL_ATTENDANCE_FILES : []).forEach(function(entry) {
    const source = fs.readFileSync(path.join(ROOT, entry[0]), 'utf8');
    vm.runInContext(source + '\n;this.' + entry[1] + ' = ' + entry[1] + ';', sandbox, { filename: entry[0] });
  });

  if (!opts.realAttendance) installAttendanceDouble(sandbox, state);

  const world = {
    sb: sandbox,
    state: state,
    setAvailability: function(rows) { state.sheets.Availability.rows = JSON.parse(JSON.stringify(rows)); return world; },
    setAudit: function(rows) { state.sheets.ATTENDANCE_AUDIT.rows = JSON.parse(JSON.stringify(rows)); return world; },
    setSettings: function(row) { state.sheets.Settings.rows = row ? [JSON.parse(JSON.stringify(row))] : []; return world; },
    asOwner: function() { state.activeEmail = OWNER_EMAIL; state.effectiveEmail = OWNER_EMAIL; return world; },
    asVisitor: function() { state.activeEmail = ''; state.effectiveEmail = OWNER_EMAIL; return world; },
    /** يستدعي دالة عامة ويعيد المغلّف ككائن عادي. */
    call: function(name) {
      const args = Array.prototype.slice.call(arguments, 1);
      return plain(sandbox[name].apply(null, args));
    },
    /** يستدعي دالة عامة ويعيد الرد الخام (كائنات vm). */
    callRaw: function(name) {
      const args = Array.prototype.slice.call(arguments, 1);
      return sandbox[name].apply(null, args);
    },
    /** تهيئة كاملة بصفة المالك ثم عودة لصفة الزائر. */
    bootstrap: function(options) {
      const opts = options || {};
      world.asOwner();
      assertOk(world.call('QUEUE_ownerInit'), 'ownerInit');
      (opts.operators || [['sec1', 'السكرتيرة', PIN_1]]).forEach(function(op) {
        assertOk(world.call('QUEUE_ownerSetOperator', op[0], op[1], op[2]), 'ownerSetOperator ' + op[0]);
      });
      if (opts.enabled !== false) assertOk(world.call('QUEUE_ownerSetEnabled', true), 'ownerSetEnabled');
      world.asVisitor();
      return world;
    },
    token: function(id, pin) {
      const envelope = world.call('QUEUE_login', id || 'sec1', pin || PIN_1);
      assertOk(envelope, 'login');
      return envelope.data.token;
    },
    /** يغلّف دوال الخدمات ليُسجَّل ترتيب استدعائها في state.calls. */
    spy: function(objectName, methodNames) {
      methodNames.forEach(function(method) {
        const target = sandbox[objectName];
        const original = target[method];
        target[method] = function() {
          state.calls.push(objectName + '.' + method);
          return original.apply(target, arguments);
        };
      });
    },
    entryKey: function() { return state.props.QUEUE_ENTRY_KEY; }
  };
  return world;
}

/**
 * بديل P4: يطبّق تواقيع §6.3 بالحد الأدنى. يسجّل السياق الذي وصله بالضبط،
 * ويتحقق من أن المشغّل ضمن المفعّلين ومن رمز الحجز، ويكتب مباشرة في الورقة
 * الوهمية، ويعيد صفًا طازجًا خامًا كما يعيده المسار الحقيقي.
 */
function installAttendanceDouble(sandbox, state) {
  function run(decision, context) {
    state.calls.push('AttendanceService.' + (decision === 'MARK_COMPLETED' ? 'markCompletedBySlot' : 'markNoShowBySlot'));
    state.attendanceContexts.push(JSON.parse(JSON.stringify(context)));
    if (state.attendanceThrow) throw state.attendanceThrow;
    if (state.attendanceFail) {
      return sandbox.Result.fail(state.attendanceFail.code, 'injected failure', state.attendanceFail.details);
    }

    const target = decision === 'MARK_COMPLETED' ? 'COMPLETED' : 'NO_SHOW';
    const trusted = context.deployment.trustedQueueOperators;
    if (trusted.indexOf(context.operator.operatorId) === -1) {
      return sandbox.Result.fail('ATTENDANCE_OPERATOR_UNAUTHORIZED', 'operator is not trusted');
    }
    const read = sandbox.SlotRepository.findByIdResult(context.slot.slotId);
    if (!read.ok || !read.data) return sandbox.Result.fail('ATTENDANCE_BOOKING_CHANGED', 'slot is gone');
    const row = read.data;
    if (sandbox.QueueBookingToken.compute(row) !== context.slot.bk) {
      return sandbox.Result.fail('ATTENDANCE_BOOKING_CHANGED', 'booking token mismatch');
    }
    if (row.status === target) {
      return sandbox.Result.ok({ status: target, applied: false, alreadyApplied: true, auditRecorded: true, entry: row });
    }
    if (row.status !== 'CONFIRMED') return sandbox.Result.fail('INVALID_TRANSITION', 'terminal state');

    const stored = state.sheets.Availability.rows.filter(function(r) { return r.slot_id === row.slot_id; })[0];
    stored.status = target;
    const fresh = sandbox.SlotRepository.findByIdResult(row.slot_id).data;
    return sandbox.Result.ok({
      status: target,
      applied: true,
      alreadyApplied: false,
      auditRecorded: state.attendanceAuditRecorded !== false,
      entry: fresh
    });
  }
  sandbox.AttendanceService = {
    markCompletedBySlot: function(context) { return run('MARK_COMPLETED', context); },
    markNoShowBySlot: function(context) { return run('MARK_NO_SHOW', context); }
  };
}

// ══════════════════════════════════════════════════════════
// أدوات التحقق
// ══════════════════════════════════════════════════════════

function assertOk(envelope, label) {
  assert.strictEqual(envelope.ok, true, (label || 'call') + ' must succeed: ' + JSON.stringify(envelope));
}

const FAILURE_KEYS = ['ok', 'code', 'message', 'retryable'];

function assertFail(envelope, code, retryable, message) {
  assert.strictEqual(envelope.ok, false, 'expected a failure envelope, got ' + JSON.stringify(envelope));
  assert.strictEqual(envelope.code, code);
  assert.strictEqual(typeof envelope.message, 'string');
  assert.ok(envelope.message.length > 0);
  assert.strictEqual(envelope.retryable, retryable, code + ' retryable');
  if (message !== undefined) assert.strictEqual(envelope.message, message, code + ' message');
  const expectedKeys = FAILURE_KEYS.concat(envelope.retryAfterSec !== undefined ? ['retryAfterSec'] : []);
  assert.deepStrictEqual(Object.keys(envelope), expectedKeys, 'failure envelope has exactly the contract keys');
}

function assertNoSideEffects(world, label, options) {
  assert.deepStrictEqual(world.state.writes, [], (label || '') + ' wrote to storage: ' + world.state.writes.join(','));
  if (!(options && options.allowSheetWrites)) {
    assert.deepStrictEqual(world.state.sheetWrites, [], (label || '') + ' changed sheets: ' + JSON.stringify(world.state.sheetWrites));
  }
  assert.deepStrictEqual(world.state.forbidden, [], (label || '') + ' touched a forbidden service: ' + world.state.forbidden.join(','));
  assert.strictEqual(world.state.consoleCalls, 0, (label || '') + ' wrote to the console');
}

/** كل الأسرار الحيّة في العالم (بلا مفتاح الدخول: يظهر عمدًا في ownerStatus). */
function liveSecrets(world) {
  const secrets = [];
  const props = world.state.props;
  if (props.QUEUE_SESSION_SECRET) secrets.push(props.QUEUE_SESSION_SECRET);
  if (props.QUEUE_OPERATORS) {
    JSON.parse(props.QUEUE_OPERATORS).forEach(function(op) {
      if (op.salt) secrets.push(op.salt);
      if (op.hash) secrets.push(op.hash);
    });
  }
  return secrets;
}

function assertNoLeak(world, serialized, extraSecrets, label) {
  liveSecrets(world).concat(extraSecrets || []).forEach(function(secret) {
    assert.strictEqual(serialized.indexOf(secret), -1, (label || '') + ' leaked a secret: ' + String(secret).slice(0, 8) + '…');
  });
  assert.ok(!/\bat\s+\S+\s*\(.*:\d+:\d+\)/.test(serialized), (label || '') + ' contains a stack frame');
  assert.ok(!/"stack"/.test(serialized), (label || '') + ' contains a stack field');
  assert.ok(!/"details"/.test(serialized), (label || '') + ' contains raw details');
}

// ══════════════════════════════════════════════════════════
// الاختبارات
// ══════════════════════════════════════════════════════════

function assertPlainJsonData(value, where) {
  const kind = Object.prototype.toString.call(value);
  if (value === null) return;
  if (kind === '[object Array]') {
    value.forEach(function(item, i) { assertPlainJsonData(item, where + '[' + i + ']'); });
    return;
  }
  if (kind === '[object Object]') {
    Object.keys(value).forEach(function(key) { assertPlainJsonData(value[key], where + '.' + key); });
    return;
  }
  assert.ok(
    kind === '[object String]' || kind === '[object Boolean]' || (kind === '[object Number]' && isFinite(value)),
    'non-JSON value at ' + where + ' (' + kind + ')'
  );
}

const NEUTRAL = { kind: 'text', text: 'Not found' };

// ── QM-34: doGet ──────────────────────────────────────────────────────

test('QM-34 — doGet: كل أسباب الرفض تعيد النص المحايد نفسه بلا HtmlOutput وبلا سجل وبلا كتابة', function() {
  const world = createWorld().bootstrap();
  const key = world.entryKey();
  const writesBefore = world.state.propWrites;

  const rejected = [
    ['no event', undefined], ['null event', null], ['no parameter', {}], ['no k', { parameter: {} }],
    ['empty k', { parameter: { k: '' } }], ['wrong k', { parameter: { k: 'wrong' } }],
    ['prefix of key', { parameter: { k: key.slice(0, -1) } }], ['key + suffix', { parameter: { k: key + 'x' } }],
    ['uppercase key', { parameter: { k: key.toUpperCase() } }],
    ['array k', { parameter: { k: [key] } }], ['number k', { parameter: { k: 123 } }],
    ['object k', { parameter: { k: {} } }], ['key only in parameters', { parameters: { k: [key] } }],
    ['other param name', { parameter: { key: key } }]
  ];
  rejected.forEach(function(pair) {
    assert.deepStrictEqual(plain(world.sb.doGet(pair[1])), NEUTRAL, pair[0]);
  });

  // المفتاح صحيح لكن علم التفعيل ليس 'true' حرفيًا.
  ['false', 'TRUE', '1', 'yes', ''].forEach(function(flag) {
    world.state.props.QUEUE_UI_ENABLED = flag;
    assert.deepStrictEqual(plain(world.sb.doGet({ parameter: { k: key } })), NEUTRAL, 'flag=' + JSON.stringify(flag));
  });
  delete world.state.props.QUEUE_UI_ENABLED;
  assert.deepStrictEqual(plain(world.sb.doGet({ parameter: { k: key } })), NEUTRAL, 'flag missing');

  // عيادة لم تُهيَّأ بعد: لا مفتاح مخزَّن، فلا قيمة k تفتح الباب.
  const fresh = createWorld();
  ['', 'undefined', 'null', '0', 'true'].forEach(function(k) {
    assert.deepStrictEqual(plain(fresh.sb.doGet({ parameter: { k: k } })), NEUTRAL, 'uninitialized k=' + k);
  });

  [world, fresh].forEach(function(w) {
    assert.deepStrictEqual(w.state.html.files, [], 'no HtmlOutput is ever created for a rejected visitor');
    assert.deepStrictEqual(w.state.logRows, [], 'a rejected visitor leaves no log row');
    assertNoSideEffects(w, 'doGet rejection');
  });
  assert.strictEqual(world.state.propWrites, writesBefore, 'doGet never writes properties');
  assert.ok(world.state.content.texts.every(function(t) { return t === 'Not found'; }));
});

test('QM-34 — doGet بالمفتاح الصحيح والواجهة مفعّلة تعيد صفحة QueueUI بعنوانها وmeta viewport ودون تضمين خارجي', function() {
  const world = createWorld().bootstrap();
  const key = world.entryKey();
  const writesBefore = world.state.propWrites;

  [{ parameter: { k: key } }, { parameter: { k: key, foo: 'bar', operatorId: 'queue:x' } }].forEach(function(event) {
    const output = world.sb.doGet(event);
    assert.strictEqual(output.kind, 'html');
    assert.strictEqual(output.file, 'QueueUI');
  });
  assert.deepStrictEqual(world.state.html.files, ['QueueUI', 'QueueUI']);
  assert.deepStrictEqual(world.state.html.titles, ['طابور المراجعين', 'طابور المراجعين']);
  assert.deepStrictEqual(world.state.html.metas, [
    ['viewport', 'width=device-width, initial-scale=1'],
    ['viewport', 'width=device-width, initial-scale=1']
  ]);
  assert.deepStrictEqual(world.state.html.xframe, [], 'never relaxes frame options (no external embedding)');
  assert.deepStrictEqual(world.state.html.templates, [], 'static file only: no templates, no inline HTML');
  assert.deepStrictEqual(world.state.content.texts, []);
  assert.strictEqual(world.state.propWrites, writesBefore, 'serving the page is read-only');
  assert.deepStrictEqual(world.state.logRows, [], 'success is never logged');
  assertNoSideEffects(world, 'doGet success');
});

test('QM-34 — فشل الصفحة بعد نجاح البوابتين: نص محايد وسطر تشخيص منقّح بلا المفتاح؛ واستثناء البوابة لا يسجّل شيئًا', function() {
  const world = createWorld().bootstrap();
  const key = world.entryKey();

  world.state.htmlCreateFails = true;
  assert.deepStrictEqual(plain(world.sb.doGet({ parameter: { k: key } })), NEUTRAL);
  assert.strictEqual(world.state.logRows.length, 1);
  const row = world.state.logRows[0];
  assert.strictEqual(row.command, 'QUEUE_doGet');
  assert.strictEqual(row.success, false);
  assert.strictEqual(row.phone, '');
  assert.strictEqual(row.slotId, '');
  const diagnostic = JSON.parse(row.error);
  assert.deepStrictEqual(Object.keys(diagnostic), ['reason', 'source', 'detail']);
  assert.strictEqual(diagnostic.reason, 'QUEUE_INTERNAL_ERROR');
  assert.strictEqual(diagnostic.source, 'PAGE_UNAVAILABLE');
  assert.strictEqual(JSON.stringify(world.state.logRows).indexOf(key), -1, 'the entry key never reaches the log');
  assert.strictEqual(diagnostic.detail, '', 'arbitrary HtmlService exception text is not logged');

  // Even if an Apps Script exception embeds patient-identifying text, only the stable marker is logged.
  world.state.logRows.length = 0;
  world.sb.HtmlService.createHtmlOutputFromFile = function() {
    throw new Error('Patient Secret 9647701234567');
  };
  assert.deepStrictEqual(plain(world.sb.doGet({ parameter: { k: key } })), NEUTRAL);
  const hostilePageDiagnostic = JSON.parse(world.state.logRows[0].error);
  assert.strictEqual(hostilePageDiagnostic.detail, '');
  assert.strictEqual(JSON.stringify(hostilePageDiagnostic).indexOf('Patient Secret'), -1);
  assert.strictEqual(JSON.stringify(hostilePageDiagnostic).indexOf('9647701234567'), -1);

  // استثناء داخل البوابة نفسها: رفض بلا سجل (الزائر لم يثبت امتلاك المفتاح بعد).
  world.state.htmlCreateFails = false;
  world.state.logRows.length = 0;
  world.sb.QueueAccessService.verifyEntry = function() { throw new Error('boom ' + key); };
  assert.deepStrictEqual(plain(world.sb.doGet({ parameter: { k: key } })), NEUTRAL);
  assert.deepStrictEqual(world.state.logRows, []);

  // تعذّر كتابة السجل لا يغيّر الرد ولا يرمي.
  const failing = createWorld().bootstrap();
  failing.state.htmlCreateFails = true;
  failing.state.failLog = true;
  assert.deepStrictEqual(plain(failing.sb.doGet({ parameter: { k: failing.entryKey() } })), NEUTRAL);
});

// ── QM-33: علم التفعيل ────────────────────────────────────────────────

test('QM-33 — QUEUE_UI_ENABLED غير true يوقف login وgetBoard وmark وrevealPhone فورًا دون استدعاء خدمة؛ ودوال المالك تبقى', function() {
  const world = createWorld().bootstrap().setAvailability(smallDayRows());
  const token = world.token();
  const entry = world.call('QUEUE_getBoard', token, DAY).data.entries[0];
  world.spy('QueueBoardService', ['getBoard', 'revealPhone', 'toEntry']);
  world.spy('AttendanceService', ['markCompletedBySlot', 'markNoShowBySlot']);
  world.spy('QueueOperatorRepository', ['listOperators']);
  const mark = { slotId: entry.slotId, bk: entry.bk, decision: 'MARK_COMPLETED' };

  function allDisabled(label) {
    world.state.calls.length = 0;
    const writesBefore = world.state.propWrites;
    [
      world.call('QUEUE_login', 'sec1', PIN_1),
      world.call('QUEUE_getBoard', token, DAY),
      world.call('QUEUE_mark', token, mark),
      world.call('QUEUE_revealPhone', token, entry.slotId, entry.bk)
    ].forEach(function(envelope, index) {
      assertFail(envelope, 'QUEUE_DISABLED', false, 'الخدمة متوقفة حاليًا. راجع المشرف.');
      assert.ok(index >= 0, label);
    });
    assert.deepStrictEqual(world.state.calls, [], label + ': no downstream service is reached');
    assert.strictEqual(world.state.propWrites, writesBefore, label + ': disabled calls write nothing');
    assert.deepStrictEqual(plain(world.sb.doGet({ parameter: { k: world.entryKey() } })), NEUTRAL, label + ': doGet too');
  }

  ['false', 'TRUE', '1', 'yes', ''].forEach(function(flag) {
    world.state.props.QUEUE_UI_ENABLED = flag;
    allDisabled('flag=' + JSON.stringify(flag));
  });
  delete world.state.props.QUEUE_UI_ENABLED;
  allDisabled('flag missing');

  // المالك يبقى قادرًا على الإدارة والتشغيل أثناء الإيقاف، وإعادة التفعيل تعيد الرمز القديم للعمل.
  world.asOwner();
  const status = world.call('QUEUE_ownerStatus');
  assertOk(status, 'ownerStatus while disabled');
  assert.strictEqual(status.data.enabled, false);
  assertOk(world.call('QUEUE_ownerSetEnabled', true), 'ownerSetEnabled(true)');
  world.asVisitor();
  assertOk(world.call('QUEUE_getBoard', token, DAY), 'the previously issued token works again');
  assertOk(world.call('QUEUE_mark', token, mark), 'mark works again');
  assertNoSideEffects(world, 'enabled/disabled cycle');
});

// ── المغلّف وجدول §6.4 ────────────────────────────────────────────────

const MESSAGE_TABLE = [
  ['QUEUE_DISABLED', 'الخدمة متوقفة حاليًا. راجع المشرف.', false],
  ['QUEUE_LOGIN_FAILED', 'بيانات الدخول غير صحيحة.', false],
  ['QUEUE_LOGIN_LOCKED', 'تم إيقاف الدخول مؤقتًا. حاول بعد قليل.', false],
  ['QUEUE_TOKEN_INVALID', 'انتهت الجلسة. سجّل الدخول من جديد.', false],
  ['QUEUE_TOKEN_EXPIRED', 'انتهت الجلسة. سجّل الدخول من جديد.', false],
  ['QUEUE_BOARD_READ_FAILED', 'تعذّر تحميل القائمة. أعد المحاولة.', true],
  ['QUEUE_DAY_INVALID', 'تاريخ غير صالح.', false],
  ['QUEUE_DAY_OUT_OF_RANGE', 'اليوم المطلوب خارج نطاق العرض المسموح.', false],
  ['QUEUE_ENTRY_ROW_INVALID', 'تعذّر التحقق من بيانات أحد المواعيد. راجع المشرف.', false],
  ['ATTENDANCE_BOOKING_CHANGED', 'تغيّر هذا الحجز. تم تحديث القائمة.', false],
  ['INVALID_TRANSITION', 'سُجّل قرار نهائي مختلف لهذا المراجع مسبقًا.', false],
  ['ATTENDANCE_BLOCKED_BY_LIFECYCLE', 'هناك طلب إلغاء أو تغيير قيد التنفيذ لهذا المراجع. انتظر ثم أعد المحاولة.', true],
  ['ATTENDANCE_LIFECYCLE_CHECK_FAILED', 'تعذّر التحقق من حالة الطلب. أعد المحاولة.', true],
  ['ATTENDANCE_WRITE_NOT_CONFIRMED', 'لم يتأكد الحفظ. تحقّق من الحالة قبل المحاولة مجددًا.', false],
  ['LOCK_TIMEOUT', 'النظام مشغول لحظيًا. أعد المحاولة.', true],
  ['ATTENDANCE_OPERATOR_UNAUTHORIZED', 'غير مصرّح لك بهذا الإجراء.', false],
  ['ATTENDANCE_TRUST_POLICY_UNCONFIGURED', 'لم تُضبط صلاحيات التسجيل. راجع المشرف.', false],
  ['ATTENDANCE_SLOT_CONTEXT_INVALID', 'طلب غير صالح.', false],
  ['ATTENDANCE_DECISION_INVALID', 'طلب غير صالح.', false],
  ['ONLY_OWNER', 'هذه الوظيفة للمالك فقط.', false],
  ['QUEUE_INTERNAL_ERROR', 'حدث خطأ غير متوقع. أعد المحاولة.', true]
];

const STACK_TEXT = 'Error: leak\n    at secretFunction (/home/project/Secret.js:10:5)\n    at other (/home/project/Other.js:3:1)';

test('المغلّف: نجاح {ok,data,serverNowMs} وفشل {ok,code,message,retryable} فقط، بلا Result ولا details ولا Date', function() {
  const world = createWorld().bootstrap().setAvailability(smallDayRows());
  const login = world.callRaw('QUEUE_login', 'sec1', PIN_1);
  assert.deepStrictEqual(Object.keys(login), ['ok', 'data', 'serverNowMs']);
  assert.strictEqual(login.serverNowMs, NOW_MS, 'serverNowMs comes from Clock.now()');
  assertPlainJsonData(login, 'login');

  const board = world.callRaw('QUEUE_getBoard', login.data.token, DAY);
  assert.deepStrictEqual(Object.keys(board), ['ok', 'data', 'serverNowMs']);
  assert.strictEqual(typeof board.serverNowMs, 'number');
  assertPlainJsonData(board, 'board');
  assert.deepStrictEqual(plain(board), JSON.parse(JSON.stringify(board)));

  const failure = world.callRaw('QUEUE_login', 'sec1', 'wrong-pin');
  assertFail(plain(failure), 'QUEUE_LOGIN_FAILED', false, 'بيانات الدخول غير صحيحة.');
  ['error', 'details', 'data', 'serverNowMs', 'stack'].forEach(function(key) {
    assert.strictEqual(Object.prototype.hasOwnProperty.call(failure, key), false, 'failure must not carry ' + key);
  });
  assertPlainJsonData(failure, 'failure');
});

test('جدول §6.4: الرموز المعلنة بالضبط، لكل منها نصه العربي الحرفي وقابليته للإعادة، ولا تخرج details ولا stack', function() {
  const world = createWorld().bootstrap();
  const token = world.token();
  const declared = world.sb.QueueWebApp.MESSAGES;
  assert.deepStrictEqual(Object.keys(declared).sort(), MESSAGE_TABLE.map(function(row) { return row[0]; }).sort(),
    'the table holds exactly the contract codes');

  MESSAGE_TABLE.forEach(function(row) {
    world.sb.QueueBoardService.getBoard = function() {
      return world.sb.Result.fail(row[0], 'internal message that must not leak', { stack: STACK_TEXT, phone: '9647700000001' });
    };
    const envelope = world.call('QUEUE_getBoard', token, DAY);
    assertFail(envelope, row[0], row[2], row[1]);
    assertNoLeak(world, JSON.stringify(envelope), ['9647700000001', 'internal message'], row[0]);
  });
});

test('retryAfterSec: لـ QUEUE_LOGIN_LOCKED وحده وبقيمة صحيحة موجبة مقصوصة', function() {
  const world = createWorld().bootstrap();

  // حالة حقيقية: خمس محاولات خاطئة ثم السادسة (حتى الصحيحة) مقفلة.
  for (let i = 0; i < 5; i++) world.call('QUEUE_login', 'sec1', '000000');
  const locked = world.call('QUEUE_login', 'sec1', PIN_1);
  assertFail(locked, 'QUEUE_LOGIN_LOCKED', false, 'تم إيقاف الدخول مؤقتًا. حاول بعد قليل.');
  assert.ok(Number.isInteger(locked.retryAfterSec) && locked.retryAfterSec >= 1 && locked.retryAfterSec <= 900, 'retryAfterSec=' + locked.retryAfterSec);

  // قيم حدّية عبر بديل: غير الصالح يُحذف، والكبير يُقصّ، والكسر يُقرَّب للأعلى.
  const cases = [[0, undefined], [-3, undefined], [NaN, undefined], ['5', undefined], [null, undefined], [undefined, undefined],
    [1e9, 86400], [12.2, 13], [1, 1], [900, 900]];
  cases.forEach(function(pair) {
    world.sb.QueueAccessService.login = function() {
      return world.sb.Result.fail('QUEUE_LOGIN_LOCKED', 'locked', { retryAfterSec: pair[0] });
    };
    const envelope = world.call('QUEUE_login', 'sec1', PIN_1);
    assert.strictEqual(envelope.retryAfterSec, pair[1], 'retryAfterSec=' + String(pair[0]));
  });

  // رمز آخر يحمل retryAfterSec لا يُمرَّره.
  world.sb.QueueAccessService.login = function() {
    return world.sb.Result.fail('QUEUE_LOGIN_FAILED', 'failed', { retryAfterSec: 5 });
  };
  assert.strictEqual(world.call('QUEUE_login', 'sec1', PIN_1).retryAfterSec, undefined);
});

test('رمز غير معروف أو رد بلا بنية Result ⇒ QUEUE_INTERNAL_ERROR بلا details ولا stack مع سطر تشخيص منقّح واحد', function() {
  const world = createWorld().bootstrap();
  const token = world.token();
  const stubs = [
    function(r) { return r.fail('SOMETHING_UNLISTED', 'x', { stack: STACK_TEXT }); },
    function(r) { return r.fail('QUEUE_PIN_INVALID', 'owner-only code must not surface here'); },
    function(r) { return r.fail('constructor', 'prototype name'); },
    function(r) { return r.fail('__proto__', 'prototype name'); },
    function(r) { return r.fail('has spaces & symbols!', 'unsafe code'); },
    function() { return undefined; },
    function() { return null; },
    function() { return {}; },
    function() { return { ok: false }; },
    function() { return { ok: false, error: null }; },
    function() { return { ok: false, error: 'text' }; },
    function() { return { ok: 'yes' }; },
    function() { return 42; },
    function() { return 'text'; }
  ];

  stubs.forEach(function(make, index) {
    world.sb.QueueBoardService.getBoard = function() { return make(world.sb.Result); };
    const before = world.state.logRows.length;
    const envelope = world.call('QUEUE_getBoard', token, DAY);
    assertFail(envelope, 'QUEUE_INTERNAL_ERROR', true, 'حدث خطأ غير متوقع. أعد المحاولة.');
    assert.strictEqual(world.state.logRows.length, before + 1, 'stub ' + index + ': exactly one diagnostic row');
    const row = world.state.logRows[world.state.logRows.length - 1];
    assert.strictEqual(row.command, 'QUEUE_getBoard');
    assert.strictEqual(row.success, false);
    assert.strictEqual(row.phone, '');
    assert.strictEqual(row.timestamp, new Date(NOW_MS).toISOString(), 'the log timestamp comes from Clock.now()');
    const diagnostic = JSON.parse(row.error);
    assert.strictEqual(diagnostic.reason, 'QUEUE_INTERNAL_ERROR');
    assert.ok(/^[A-Za-z0-9_]{1,64}$/.test(diagnostic.source) || diagnostic.source === 'UNSAFE_CODE', 'source is a safe code: ' + diagnostic.source);
    assert.ok(diagnostic.detail.length <= 160);
    assert.strictEqual(JSON.stringify(row).indexOf('Secret.js'), -1, 'no stack frame reaches the log');
    assert.strictEqual(JSON.stringify(row).indexOf('/home/project'), -1);
  });
});

test('الاستثناء من أي خدمة (واحدةً واحدة) ⇒ QUEUE_INTERNAL_ERROR ولا يرمي، والتشخيص بلا PIN ولا رمز ولا هاتف ولا مفتاح', function() {
  const ALNUM_PIN = 'abC9xZ';    // لا يطابق نمط الأرقام الطويلة: يُحذف بحذف الأسرار المعروفة
  // الرابع: الأسرار التي يستلمها الاستدعاء نفسه (تُحذف حرفيًا من التشخيص مهما كان شكلها).
  const targets = [
    ['QUEUE_login', 'QueueAccessService', 'login', function() { return ['sec1', ALNUM_PIN]; }, function() { return [ALNUM_PIN]; }],
    ['QUEUE_getBoard', 'QueueAccessService', 'verifyToken', function(t) { return [t, DAY]; }, function(t) { return [t]; }],
    ['QUEUE_getBoard', 'QueueBoardService', 'getBoard', function(t) { return [t, DAY]; }, function(t) { return [t]; }],
    ['QUEUE_revealPhone', 'QueueBoardService', 'revealPhone', function(t) { return [t, 'SLT_A', 'x']; }, function(t) { return [t]; }],
    ['QUEUE_mark', 'QueueOperatorRepository', 'listOperators', function(t) { return [t, MARK_REQUEST]; }, function(t) { return [t]; }],
    ['QUEUE_mark', 'AttendanceService', 'markCompletedBySlot', function(t) { return [t, MARK_REQUEST]; }, function(t) { return [t]; }],
    ['QUEUE_mark', 'QueueBoardService', 'toEntry', function(t) { return [t, MARK_REQUEST]; }, function(t) { return [t]; }],
    ['QUEUE_ownerInit', 'QueueAccessService', 'ownerInit', function() { return []; }, function() { return []; }],
    ['QUEUE_ownerSetOperator', 'QueueAccessService', 'ownerSetOperator', function() { return ['sec9', 'x', ALNUM_PIN]; }, function() { return [ALNUM_PIN]; }],
    ['QUEUE_ownerDisableOperator', 'QueueAccessService', 'ownerDisableOperator', function() { return ['sec1']; }, function() { return []; }],
    ['QUEUE_ownerSetEnabled', 'QueueAccessService', 'ownerSetEnabled', function() { return [true]; }, function() { return []; }],
    ['QUEUE_ownerRevokeSessions', 'QueueAccessService', 'ownerRevokeSessions', function() { return []; }, function() { return []; }],
    ['QUEUE_ownerStatus', 'QueueAccessService', 'ownerStatus', function() { return []; }, function() { return []; }]
  ];

  targets.forEach(function(target) {
    const world = createWorld().bootstrap().setAvailability(smallDayRows());
    const token = world.token();
    const bk = world.call('QUEUE_getBoard', token, DAY).data.entries[0].bk;
    const key = world.entryKey();
    world.state.markBk = bk;
    if (target[0].indexOf('owner') !== -1) world.asOwner();

    world.sb[target[1]][target[2]] = function() {
      throw new Error('boom token=' + token + ' pin=' + ALNUM_PIN + ' phone=9647700000001 key=' + key + ' mail=a@b.com\n    at deep (/home/Secret.js:1:1)');
    };
    world.state.logRows.length = 0;
    const args = [target[0]].concat(target[3](token));
    if (target[0] === 'QUEUE_mark') args[2] = Object.assign({}, MARK_REQUEST, { slotId: 'SLT_A', bk: bk });
    const envelope = world.call.apply(world, args);

    assertFail(envelope, 'QUEUE_INTERNAL_ERROR', true, 'حدث خطأ غير متوقع. أعد المحاولة.');
    assert.strictEqual(world.state.logRows.length, 1, target[0] + '/' + target[2] + ': one diagnostic');
    const serialized = JSON.stringify(world.state.logRows) + JSON.stringify(envelope);
    target[4](token).concat(['9647700000001', key, 'a@b.com', 'Secret.js', 'at deep']).forEach(function(secret) {
      assert.strictEqual(serialized.indexOf(secret), -1, target[0] + '/' + target[2] + ' leaked "' + secret + '"');
    });
    assert.ok(JSON.parse(world.state.logRows[0].error).detail.length <= 160);
  });
});

const MARK_REQUEST = { slotId: 'SLT_A', bk: 'placeholder', decision: 'MARK_COMPLETED', clientRequestId: 'r-1' };

test('منقّح التشخيص: سطر أول فقط، بلا تحكّم ولا بريد ولا رمز طويل ولا أرقام طويلة ولا الأسرار المعروفة، ومقصوص', function() {
  const scrub = createWorld().sb.QueueWebApp._scrub;
  const cases = [
    ['first line\nsecond line SECRETWORD', undefined, 'first line'],
    ['first line\r\nsecond SECRETWORD', undefined, 'first line'],
    ['ctrl\u0000char\u0007here', undefined, 'ctrl char here'],
    ['mail a.b@example.com done', undefined, 'mail [redacted] done'],
    ['token ' + 'A1b2C3d4E5f6G7h8I9j0K1' + ' end', undefined, 'token [redacted] end'],
    ['phone 9647701234567 end', undefined, 'phone [redacted] end'],
    ['short 12345 stays', undefined, 'short 12345 stays'],
    ['pin abC9xZ here', ['abC9xZ'], 'pin [redacted] here'],
    ['pin abC9xZ and abC9xZ again', ['abC9xZ'], 'pin [redacted] and [redacted] again'],
    ['short secret ab stays', ['ab'], 'short secret ab stays'],
    ['value Error: boom\n    at f (/x/y.js:1:2)', undefined, 'value Error: boom'],
    [new Error('from error object'), undefined, 'from error object'],
    [{ message: 'from message field' }, undefined, 'from message field'],
    [{ name: 'TypeError' }, undefined, 'TypeError'],
    [{ other: 'x' }, undefined, ''],
    [undefined, undefined, ''], [null, undefined, ''], [42, undefined, ''], [[], undefined, '']
  ];
  cases.forEach(function(row, index) {
    assert.strictEqual(scrub(row[0], row[1]), row[2], 'case ' + index + ': ' + JSON.stringify(row[0]));
  });
  assert.strictEqual(scrub('x'.repeat(500)), '[redacted]', 'a long unbroken string is treated as a token and redacted');
  assert.strictEqual(scrub('x '.repeat(300)).length, 160, 'long text is cut to 160 characters');
  assert.strictEqual(scrub(('word ').repeat(100)).length, 160);
});

test('التشخيص العام يسجل رمز الخطأ فقط ولا يكتب تفاصيل قد تحمل بيانات مريض', function() {
  const world = createWorld().bootstrap();
  world.sb.QueueWebApp._respond('QUEUE_probe',
    world.sb.Result.fail('QUEUE_INTERNAL_ERROR', 'internal', { message: 'Patient Secret 9647701234567' }), false, []);
  world.sb.QueueWebApp._respond('QUEUE_probe',
    world.sb.Result.fail('UNLISTED_CODE', 'unlisted', { patientName: 'Patient Secret' }), false, []);
  assert.strictEqual(world.state.logRows.length, 2);
  // Force the envelope mapper itself to throw; its exception message is untrusted too.
  const originalRowFor = world.sb.QueueWebApp._rowFor;
  world.sb.QueueWebApp._rowFor = function() { throw new Error('Patient Secret 9647701234567'); };
  world.sb.QueueWebApp._respond('QUEUE_probe',
    world.sb.Result.fail('QUEUE_INTERNAL_ERROR', 'internal', { message: 'untrusted' }), false, []);
  world.sb.QueueWebApp._rowFor = originalRowFor;
  assert.strictEqual(world.state.logRows.length, 3);
  world.state.logRows.forEach(function(row) {
    const detail = JSON.parse(row.error);
    assert.strictEqual(detail.detail, '');
    assert.strictEqual(JSON.stringify(detail).indexOf('Patient Secret'), -1);
    assert.strictEqual(JSON.stringify(detail).indexOf('9647701234567'), -1);
  });
});

test('تعذّر كتابة التشخيص (ورقة السجل معطّلة) لا يغيّر الرد ولا يرمي', function() {
  const world = createWorld().bootstrap();
  const token = world.token();
  world.state.failLog = true;
  world.sb.QueueBoardService.getBoard = function() { return world.sb.Result.fail('UNLISTED_CODE', 'x'); };
  assertFail(world.call('QUEUE_getBoard', token, DAY), 'QUEUE_INTERNAL_ERROR', true);
  world.sb.QueueBoardService.getBoard = function() { throw new Error('boom'); };
  assertFail(world.call('QUEUE_getBoard', token, DAY), 'QUEUE_INTERNAL_ERROR', true);
  assert.deepStrictEqual(world.state.logRows, []);
  world.state.failLog = false;
  world.sb.LogRepository.write = function() { throw new Error('log repository down'); };
  assertFail(world.call('QUEUE_getBoard', token, DAY), 'QUEUE_INTERNAL_ERROR', true);
});

test('بيانات غير قابلة للتسلسل من خدمة (مرجع دائري) ⇒ QUEUE_INTERNAL_ERROR لا استثناء', function() {
  const world = createWorld().bootstrap();
  const token = world.token();
  world.sb.QueueBoardService.getBoard = function() {
    const circular = {};
    circular.self = circular;
    return world.sb.Result.ok(circular);
  };
  assertFail(world.call('QUEUE_getBoard', token, DAY), 'QUEUE_INTERNAL_ERROR', true);
  assert.strictEqual(world.state.logRows.length, 1);
  assert.strictEqual(JSON.parse(world.state.logRows[0].error).source, 'ENVELOPE_FAILED');
});

// ── QM-35: الرمز قبل أي خدمة، والمالك خارج سياقه ─────────────────────

test('QM-35 — رمز مرفوض لا يستدعي لوحة ولا حضورًا ولا مشغّلين في getBoard وrevealPhone وmark (وكل الأشكال الفاسدة)', function() {
  const world = createWorld().bootstrap().setAvailability(smallDayRows());
  const good = world.token();
  world.spy('QueueBoardService', ['getBoard', 'revealPhone', 'toEntry']);
  world.spy('QueueOperatorRepository', ['listOperators']);

  const parts = good.split('.');
  const flipLast = good.slice(0, -2) + (good.slice(-2) === 'AA' ? 'BB' : 'AA');
  const bad = [undefined, null, '', ' ', 123, {}, [], true, 'abc', 'v1.', 'v1.a.b', good + 'x', flipLast,
    parts[0] + '.' + parts[1], parts[1] + '.' + parts[2], 'v2.' + parts[1] + '.' + parts[2], good.toUpperCase(), good.slice(0, 20)];

  bad.forEach(function(candidate) {
    [
      ['QUEUE_getBoard', candidate, DAY],
      ['QUEUE_revealPhone', candidate, 'SLT_A', 'x'],
      ['QUEUE_mark', candidate, { slotId: 'SLT_A', bk: 'x', decision: 'MARK_COMPLETED' }]
    ].forEach(function(call) {
      world.state.calls.length = 0;
      const envelope = world.call.apply(world, call);
      assert.strictEqual(envelope.ok, false, call[0] + ' with ' + JSON.stringify(candidate));
      assert.ok(['QUEUE_TOKEN_INVALID', 'QUEUE_TOKEN_EXPIRED'].indexOf(envelope.code) !== -1, envelope.code);
      assert.strictEqual(envelope.message, 'انتهت الجلسة. سجّل الدخول من جديد.');
      assert.deepStrictEqual(world.state.calls, [], call[0] + ' reached a service with a rejected token');
    });
  });

  // رمز منتهي الصلاحية (بعد 13 ساعة من عمر 12 ساعة) كذلك.
  world.state.nowMs = NOW_MS + 13 * 3600000;
  world.state.calls.length = 0;
  assertFail(world.call('QUEUE_getBoard', good, DAY), 'QUEUE_TOKEN_EXPIRED', false, 'انتهت الجلسة. سجّل الدخول من جديد.');
  assertFail(world.call('QUEUE_mark', good, { slotId: 'SLT_A', bk: 'x', decision: 'MARK_NO_SHOW' }), 'QUEUE_TOKEN_EXPIRED', false);
  assert.deepStrictEqual(world.state.calls, []);
  assertNoSideEffects(world, 'rejected tokens');
});

test('QM-35 — ترتيب الاستدعاء: verifyToken أولًا ثم الخدمة (mark: المشغّلون ثم الحضور ثم toEntry)', function() {
  const world = createWorld().bootstrap().setAvailability(smallDayRows());
  const token = world.token();
  const entry = world.call('QUEUE_getBoard', token, DAY).data.entries[0];
  world.spy('QueueAccessService', ['verifyToken']);
  world.spy('QueueBoardService', ['getBoard', 'revealPhone', 'toEntry']);
  world.spy('QueueOperatorRepository', ['listOperators']);

  world.state.calls.length = 0;
  world.call('QUEUE_getBoard', token, DAY);
  assert.deepStrictEqual(world.state.calls, ['QueueAccessService.verifyToken', 'QueueBoardService.getBoard']);

  world.state.calls.length = 0;
  world.call('QUEUE_revealPhone', token, entry.slotId, entry.bk);
  assert.deepStrictEqual(world.state.calls, ['QueueAccessService.verifyToken', 'QueueBoardService.revealPhone']);

  world.state.calls.length = 0;
  assertOk(world.call('QUEUE_mark', token, { slotId: entry.slotId, bk: entry.bk, decision: 'MARK_COMPLETED' }), 'mark');
  assert.deepStrictEqual(world.state.calls, [
    'QueueAccessService.verifyToken', 'QueueOperatorRepository.listOperators',
    'AttendanceService.markCompletedBySlot', 'QueueBoardService.toEntry'
  ]);

  world.state.calls.length = 0;
  world.call('QUEUE_login', 'sec1', PIN_1);
  assert.deepStrictEqual(world.state.calls, [], 'login needs no token and touches no board/attendance service');
});

test('QM-35 — دوال المالك الست ترفض خارج سياق المالك بـ ONLY_OWNER قبل أي خدمة أو تخزين، وتعمل للمالك', function() {
  const world = createWorld();
  world.asVisitor();
  world.spy('QueueAccessService', ['ownerInit', 'ownerSetOperator', 'ownerDisableOperator', 'ownerSetEnabled', 'ownerRevokeSessions', 'ownerStatus']);
  const calls = [
    ['QUEUE_ownerInit'], ['QUEUE_ownerSetOperator', 'sec1', 'x', PIN_1], ['QUEUE_ownerDisableOperator', 'sec1'],
    ['QUEUE_ownerSetEnabled', true], ['QUEUE_ownerRevokeSessions'], ['QUEUE_ownerStatus']
  ];
  const readsBefore = world.state.propReads;

  function expectAllRejected(label) {
    calls.forEach(function(call) {
      assertFail(world.call.apply(world, call), 'ONLY_OWNER', false, 'هذه الوظيفة للمالك فقط.');
    });
    assert.deepStrictEqual(world.state.calls, [], label + ': no service was reached');
    assert.strictEqual(world.state.propReads, readsBefore, label + ': storage was not even read');
    assert.strictEqual(world.state.propWrites, 0, label + ': storage was not written');
  }

  expectAllRejected('anonymous visitor');
  world.state.activeEmail = 'other@example.com';
  expectAllRejected('another account');
  world.state.activeEmail = '';
  world.state.effectiveEmail = '';
  expectAllRejected('both emails empty (fail closed)');
  world.asOwner();
  world.sb.Session.getActiveUser = function() { throw new Error('no session'); };
  expectAllRejected('session API throwing');
  ['yes', 1, {}, undefined, null, 'true'].forEach(function(value) {
    world.sb.QueueOwnerContext.isOwnerContext = function() { return value; };
    expectAllRejected('isOwnerContext returned ' + String(value) + ' (only a literal true counts)');
  });
  world.sb.QueueOwnerContext.isOwnerContext = function() { throw new Error('boom'); };
  expectAllRejected('isOwnerContext throwing');

  const owner = createWorld().asOwner();
  assertOk(owner.call('QUEUE_ownerInit'), 'owner init');
  assertOk(owner.call('QUEUE_ownerSetOperator', 'sec1', 'السكرتيرة', PIN_1), 'owner set operator');
  assertOk(owner.call('QUEUE_ownerSetEnabled', true), 'owner enable');
  assertOk(owner.call('QUEUE_ownerStatus'), 'owner status');
  assertOk(owner.call('QUEUE_ownerRevokeSessions'), 'owner revoke');
  assertOk(owner.call('QUEUE_ownerDisableOperator', 'sec1'), 'owner disable');
});

// ── QM-36: الهوية من الرمز وحده ───────────────────────────────────────

test('QM-36 — سياق الحضور يُبنى في الخادم: المشغّل من الرمز والمفعّلون من المستودع وslotId/bk/clientRequestId من الطلب فقط', function() {
  const world = createWorld()
    .bootstrap({ operators: [['sec1', 'أ', PIN_1], ['sec2', 'ب', PIN_2], ['sec3', 'ج', '112233']] })
    .setAvailability(smallDayRows());
  world.asOwner();
  assertOk(world.call('QUEUE_ownerDisableOperator', 'sec3'), 'disable sec3');
  world.asVisitor();

  const token1 = world.token('sec1', PIN_1);
  const token2 = world.token('sec2', PIN_2);
  const a = world.call('QUEUE_getBoard', token1, DAY).data.entries[0];
  assert.strictEqual(a.slotId, 'SLT_A');

  const spoofed = {
    slotId: 'SLT_A', bk: a.bk, decision: 'MARK_COMPLETED', clientRequestId: 'req-1',
    operatorId: 'queue:sec2', operator: { operatorId: 'queue:admin', role: 'owner' },
    deployment: { trustedQueueOperators: ['queue:evil'] }, trustedQueueOperators: ['queue:evil'],
    slot: { slotId: 'SLT_OTHER', bk: 'zzz', operatorId: 'queue:evil' }, request: { operatorId: 'queue:evil' },
    token: token2, isOwner: true, userEmail: OWNER_EMAIL, role: 'owner'
  };
  assertOk(world.call('QUEUE_mark', token1, spoofed), 'mark with spoofed identity fields');
  assert.deepStrictEqual(world.state.attendanceContexts, [{
    operator: { operatorId: 'queue:sec1' },
    deployment: { trustedQueueOperators: ['queue:sec1', 'queue:sec2'] },
    slot: { slotId: 'SLT_A', bk: a.bk },
    request: { clientRequestId: 'req-1' }
  }], 'the context holds exactly the four server-built parts');

  // مشغّل آخر برمزه يُسجَّل باسمه لا باسم غيره.
  const b = world.call('QUEUE_getBoard', token2, DAY).data.entries[1];
  assertOk(world.call('QUEUE_mark', token2, { slotId: 'SLT_B', bk: b.bk, decision: 'MARK_NO_SHOW', operatorId: 'queue:sec1' }), 'mark by sec2');
  assert.strictEqual(world.state.attendanceContexts[1].operator.operatorId, 'queue:sec2');

  // مشغّل عُطِّل بعد إصدار رمزه: يسقط رمزه فلا يصل شيء للحضور.
  world.asOwner();
  assertOk(world.call('QUEUE_ownerDisableOperator', 'sec2'), 'disable sec2');
  world.asVisitor();
  const c = world.call('QUEUE_getBoard', token1, DAY).data.entries[2];
  assertFail(world.call('QUEUE_mark', token2, { slotId: 'SLT_C', bk: c.bk, decision: 'MARK_COMPLETED' }), 'QUEUE_TOKEN_INVALID', false);
  assertFail(world.call('QUEUE_getBoard', token2, DAY), 'QUEUE_TOKEN_INVALID', false);
  assert.strictEqual(world.state.attendanceContexts.length, 2, 'a disabled operator never reaches the attendance service');

  // والمعطَّل لا يدخل قائمة الموثوقين لمن بقي.
  assertOk(world.call('QUEUE_mark', token1, { slotId: 'SLT_C', bk: c.bk, decision: 'MARK_COMPLETED' }), 'mark after disabling');
  assert.deepStrictEqual(world.state.attendanceContexts[2].deployment.trustedQueueOperators, ['queue:sec1']);
  assertNoSideEffects(world, 'identity flows');
});

test('QM-36 — لا يُقبل الرمز من داخل الطلب، وتُهمل الوسائط الزائدة في getBoard وrevealPhone', function() {
  const world = createWorld().bootstrap().setAvailability(smallDayRows());
  const token = world.token();
  const a = world.call('QUEUE_getBoard', token, DAY).data.entries[0];

  assertFail(world.call('QUEUE_mark', null, { token: token, slotId: 'SLT_A', bk: a.bk, decision: 'MARK_COMPLETED' }), 'QUEUE_TOKEN_INVALID', false);
  assertFail(world.call('QUEUE_mark', undefined, { token: token, slotId: 'SLT_A', bk: a.bk, decision: 'MARK_COMPLETED' }), 'QUEUE_TOKEN_INVALID', false);
  assert.deepStrictEqual(world.state.attendanceContexts, []);

  const seen = [];
  const original = world.sb.QueueBoardService.getBoard;
  world.sb.QueueBoardService.getBoard = function(request) {
    seen.push(Object.keys(request).sort());
    return original.apply(this, arguments);
  };
  assertOk(world.call('QUEUE_getBoard', token, DAY, undefined, 'queue:admin', { operatorId: 'queue:admin' }), 'getBoard with extra args');
  assert.deepStrictEqual(seen, [['dayKey', 'sinceVersion']], 'only dayKey/sinceVersion reach the board service');

  const revealed = world.call('QUEUE_revealPhone', token, 'SLT_A', a.bk, 'queue:admin', { operatorId: 'queue:admin' });
  assertOk(revealed, 'revealPhone with extra args');
  assert.deepStrictEqual(revealed.data, { phone: '9647700000001' });
});

// ── مسار التسجيل ─────────────────────────────────────────────────────

function markFixture() {
  const world = createWorld().bootstrap().setAvailability(smallDayRows());
  const token = world.token();
  const board = world.call('QUEUE_getBoard', token, DAY).data;
  const byId = {};
  board.entries.forEach(function(entry) { byId[entry.slotId] = entry; });
  return { world: world, token: token, board: board, byId: byId };
}

const ENTRY_KEYS = ['slotId', 'busNumber', 'patientName', 'phoneMasked', 'status', 'bookingState', 'attendanceState', 'bk', 'flags'];

test('mark — مسار كامل: بطاقة محدّثة من entry المرتجع (bk وباص ثابتان) تطابق اللوحة اللاحقة، والإحصائيات متسقة', function() {
  const f = markFixture();
  assert.strictEqual(f.board.stats.awaiting, 3);
  assert.strictEqual(f.board.stats.present, 1);

  const envelope = f.world.call('QUEUE_mark', f.token, { slotId: 'SLT_A', bk: f.byId.SLT_A.bk, decision: 'MARK_COMPLETED', clientRequestId: 'c-1' });
  assertOk(envelope, 'mark');
  assert.deepStrictEqual(Object.keys(envelope), ['ok', 'data', 'serverNowMs']);
  assert.deepStrictEqual(Object.keys(envelope.data), ['status', 'applied', 'alreadyApplied', 'auditRecorded', 'entry']);
  assert.strictEqual(envelope.data.status, 'COMPLETED');
  assert.strictEqual(envelope.data.applied, true);
  assert.strictEqual(envelope.data.alreadyApplied, false);
  assert.strictEqual(envelope.data.auditRecorded, true);

  const entry = envelope.data.entry;
  assert.deepStrictEqual(Object.keys(entry), ENTRY_KEYS);
  assert.strictEqual(entry.status, 'COMPLETED');
  assert.strictEqual(entry.attendanceState, 'PRESENT');
  assert.strictEqual(entry.bookingState, 'BOOKED');
  assert.strictEqual(entry.bk, f.byId.SLT_A.bk, 'the booking token is status-independent');
  assert.strictEqual(entry.busNumber, 1);
  assert.strictEqual(JSON.stringify(envelope).indexOf('9647700000001'), -1, 'no full phone in the mark response');

  const after = f.world.call('QUEUE_getBoard', f.token, DAY).data;
  assert.deepStrictEqual(after.entries.filter(function(e) { return e.slotId === 'SLT_A'; })[0], entry,
    'the card the UI updates from the response equals the next board entry');
  assert.strictEqual(after.stats.present, 2);
  assert.strictEqual(after.stats.awaiting, 2);

  const noShow = f.world.call('QUEUE_mark', f.token, { slotId: 'SLT_B', bk: f.byId.SLT_B.bk, decision: 'MARK_NO_SHOW' });
  assertOk(noShow, 'no-show');
  assert.strictEqual(noShow.data.status, 'NO_SHOW');
  assert.strictEqual(noShow.data.entry.attendanceState, 'NO_SHOW');
  assertNoSideEffects(f.world, 'mark flow');
});

test('mark — تكرار الطلب نفسه: alreadyApplied=true بلا كتابة ثانية والبطاقة نفسها (متساوي القوة)', function() {
  const f = markFixture();
  const request = { slotId: 'SLT_A', bk: f.byId.SLT_A.bk, decision: 'MARK_COMPLETED' };
  const first = f.world.call('QUEUE_mark', f.token, request);
  const second = f.world.call('QUEUE_mark', f.token, request);
  assertOk(second, 'repeat');
  assert.strictEqual(first.data.applied, true);
  assert.strictEqual(second.data.applied, false);
  assert.strictEqual(second.data.alreadyApplied, true);
  assert.deepStrictEqual(second.data.entry, first.data.entry);
});

test('mark — قرار مخالف بعد قرار نهائي: INVALID_TRANSITION؛ وحجز تغيّر منذ رسم اللوحة: ATTENDANCE_BOOKING_CHANGED', function() {
  const f = markFixture();
  assertOk(f.world.call('QUEUE_mark', f.token, { slotId: 'SLT_A', bk: f.byId.SLT_A.bk, decision: 'MARK_COMPLETED' }), 'first decision');
  assertFail(
    f.world.call('QUEUE_mark', f.token, { slotId: 'SLT_A', bk: f.byId.SLT_A.bk, decision: 'MARK_NO_SHOW' }),
    'INVALID_TRANSITION', false, 'سُجّل قرار نهائي مختلف لهذا المراجع مسبقًا.'
  );

  // الهاتف تغيّر في الورقة (إلغاء ثم حجز لمريض آخر): الرمز القديم لا يُقبل.
  const rows = smallDayRows();
  rows[1].phone = '9647799999999';
  f.world.setAvailability(rows);
  assertFail(
    f.world.call('QUEUE_mark', f.token, { slotId: 'SLT_B', bk: f.byId.SLT_B.bk, decision: 'MARK_COMPLETED' }),
    'ATTENDANCE_BOOKING_CHANGED', false, 'تغيّر هذا الحجز. تم تحديث القائمة.'
  );
});

test('mark — القرار غير الصالح يُرفض قبل أي قراءة (ATTENDANCE_DECISION_INVALID) ولا يصل مشغّلون ولا حضور', function() {
  const f = markFixture();
  f.world.spy('QueueAccessService', ['verifyToken']);
  f.world.spy('QueueOperatorRepository', ['listOperators']);
  const base = { slotId: 'SLT_A', bk: f.byId.SLT_A.bk };

  [
    undefined, null, 'MARK', 'mark_completed', 'MARK_PRESENT', 'COMPLETED', '', 1, {}, [], true
  ].forEach(function(decision) {
    f.world.state.calls.length = 0;
    assertFail(f.world.call('QUEUE_mark', f.token, Object.assign({}, base, { decision: decision })),
      'ATTENDANCE_DECISION_INVALID', false, 'طلب غير صالح.');
    assert.deepStrictEqual(f.world.state.calls, ['QueueAccessService.verifyToken'], 'only the token check ran for ' + JSON.stringify(decision));
  });
  [undefined, null, 'text', [], 5, true].forEach(function(request) {
    f.world.state.calls.length = 0;
    assertFail(f.world.call('QUEUE_mark', f.token, request), 'ATTENDANCE_DECISION_INVALID', false);
    assert.deepStrictEqual(f.world.state.calls, ['QueueAccessService.verifyToken']);
  });
  assert.deepStrictEqual(f.world.state.attendanceContexts, []);
});

test('mark — slotId أو bk غير صالح: ATTENDANCE_SLOT_CONTEXT_INVALID قبل قراءة المشغّلين', function() {
  const f = markFixture();
  f.world.spy('QueueOperatorRepository', ['listOperators']);
  const good = { slotId: 'SLT_A', bk: f.byId.SLT_A.bk, decision: 'MARK_COMPLETED' };
  const broken = [
    { slotId: undefined }, { slotId: null }, { slotId: '' }, { slotId: '   ' }, { slotId: 5 }, { slotId: {} },
    { slotId: 'S'.repeat(129) }, { bk: undefined }, { bk: null }, { bk: '' }, { bk: '   ' }, { bk: 5 }, { bk: [] },
    { bk: 'b'.repeat(129) }
  ];
  broken.forEach(function(patch) {
    f.world.state.calls.length = 0;
    assertFail(f.world.call('QUEUE_mark', f.token, Object.assign({}, good, patch)), 'ATTENDANCE_SLOT_CONTEXT_INVALID', false, 'طلب غير صالح.');
    assert.deepStrictEqual(f.world.state.calls, [], JSON.stringify(patch) + ' must stop before the operators list');
  });
  assert.deepStrictEqual(f.world.state.attendanceContexts, []);
});

test('mark — رموز فشل P4 تُترجَم بالجدول وحده، والمجهول خطأ داخلي مشخَّص، ولا details ولا stack تخرج', function() {
  const f = markFixture();
  const p4Codes = [
    'ATTENDANCE_BOOKING_CHANGED', 'ATTENDANCE_BLOCKED_BY_LIFECYCLE', 'ATTENDANCE_LIFECYCLE_CHECK_FAILED', 'INVALID_TRANSITION',
    'ATTENDANCE_WRITE_NOT_CONFIRMED', 'LOCK_TIMEOUT', 'ATTENDANCE_OPERATOR_UNAUTHORIZED',
    'ATTENDANCE_TRUST_POLICY_UNCONFIGURED', 'ATTENDANCE_SLOT_CONTEXT_INVALID', 'ATTENDANCE_DECISION_INVALID'
  ];
  const request = { slotId: 'SLT_A', bk: f.byId.SLT_A.bk, decision: 'MARK_COMPLETED' };

  p4Codes.forEach(function(code) {
    const row = MESSAGE_TABLE.filter(function(r) { return r[0] === code; })[0];
    f.world.state.attendanceFail = { code: code, details: { stack: STACK_TEXT, phone: '9647700000001' } };
    const envelope = f.world.call('QUEUE_mark', f.token, request);
    assertFail(envelope, code, row[2], row[1]);
    assertNoLeak(f.world, JSON.stringify(envelope), ['9647700000001'], code);
  });
  assert.deepStrictEqual(f.world.state.logRows, [], 'table codes are expected outcomes: nothing is logged for them');

  f.world.state.attendanceFail = { code: 'ATTENDANCE_SOMETHING_NEW', details: STACK_TEXT };
  assertFail(f.world.call('QUEUE_mark', f.token, request), 'QUEUE_INTERNAL_ERROR', true);
  assert.strictEqual(f.world.state.logRows.length, 1);
  assert.strictEqual(JSON.parse(f.world.state.logRows[0].error).source, 'ATTENDANCE_SOMETHING_NEW');
  assert.strictEqual(JSON.stringify(f.world.state.logRows).indexOf('Secret.js'), -1);
});

test('mark — auditRecorded=false يمر تحذيرًا؛ وغياب العلم يُعامَل false؛ وكل حقل منطقي يُقرأ حرفيًا', function() {
  const f = markFixture();
  f.world.state.attendanceAuditRecorded = false;
  const warned = f.world.call('QUEUE_mark', f.token, { slotId: 'SLT_A', bk: f.byId.SLT_A.bk, decision: 'MARK_COMPLETED' });
  assertOk(warned, 'mark with unrecorded audit');
  assert.strictEqual(warned.data.applied, true);
  assert.strictEqual(warned.data.auditRecorded, false);

  f.world.sb.AttendanceService.markCompletedBySlot = function(context) {
    const fresh = f.world.sb.SlotRepository.findByIdResult(context.slot.slotId).data;
    return f.world.sb.Result.ok({ status: 'COMPLETED', applied: 'yes', alreadyApplied: 1, entry: fresh });
  };
  const odd = f.world.call('QUEUE_mark', f.token, { slotId: 'SLT_B', bk: f.byId.SLT_B.bk, decision: 'MARK_COMPLETED' });
  assertOk(odd, 'mark with sloppy flags');
  assert.strictEqual(odd.data.applied, false, 'only a literal true counts');
  assert.strictEqual(odd.data.alreadyApplied, false);
  assert.strictEqual(odd.data.auditRecorded, false, 'a missing flag is shown as needing review, never hidden');
});

test('mark — تعذّر بناء البطاقة بعد نجاح الكتابة: QUEUE_INTERNAL_ERROR بتشخيص ENTRY_CONVERSION_FAILED', function() {
  const f = markFixture();
  const request = { slotId: 'SLT_A', bk: f.byId.SLT_A.bk, decision: 'MARK_COMPLETED' };
  [undefined, null, {}, { slot_id: 'SLT_A', status: 'FREE' }, { status: 'COMPLETED' }].forEach(function(badEntry, index) {
    f.world.sb.AttendanceService.markCompletedBySlot = function() {
      return f.world.sb.Result.ok({ status: 'COMPLETED', applied: true, alreadyApplied: false, auditRecorded: true, entry: badEntry });
    };
    const before = f.world.state.logRows.length;
    assertFail(f.world.call('QUEUE_mark', f.token, request), 'QUEUE_INTERNAL_ERROR', true, 'حدث خطأ غير متوقع. أعد المحاولة.');
    assert.strictEqual(f.world.state.logRows.length, before + 1, 'case ' + index);
    assert.strictEqual(JSON.parse(f.world.state.logRows[before].error).source, 'ENTRY_CONVERSION_FAILED');
  });
});

test('mark — clientRequestId للتشخيص فقط: شكل ضيق يمر وغيره يُهمل دون رفض الطلب', function() {
  const f = markFixture();
  const cases = [['req-1', 'req-1'], ['a.b:c_d-9', 'a.b:c_d-9'], ['', ''], ['has space', ''], ['x'.repeat(65), ''],
    [123, ''], [{}, ''], [null, ''], [undefined, ''], ['<script>', '']];
  const ids = ['SLT_A', 'SLT_B', 'SLT_C'];
  cases.forEach(function(pair, index) {
    // كل حالة على موعد قابل للتسجيل؛ بعد استهلاك الثلاثة نعيد تهيئة الورقة.
    if (index % ids.length === 0) f.world.setAvailability(smallDayRows());
    const slotId = ids[index % ids.length];
    f.world.state.attendanceContexts.length = 0;
    assertOk(f.world.call('QUEUE_mark', f.token, { slotId: slotId, bk: f.byId[slotId].bk, decision: 'MARK_COMPLETED', clientRequestId: pair[0] }), 'case ' + index);
    assert.strictEqual(f.world.state.attendanceContexts[0].request.clientRequestId, pair[1], 'clientRequestId=' + JSON.stringify(pair[0]));
  });
});

test('mark — شكل جلسة أو قائمة مشغّلين غير متوقع يفشل مغلقًا بعلامة تشخيص ودون استدعاء الحضور', function() {
  const f = markFixture();
  const request = { slotId: 'SLT_A', bk: f.byId.SLT_A.bk, decision: 'MARK_COMPLETED' };

  const verify = f.world.sb.QueueAccessService.verifyToken;
  [{ operatorId: 'bad' }, { operatorId: 'queue:' }, { operatorId: 'queue:UPPER' }, { operatorId: 5 }, {}, null].forEach(function(data) {
    f.world.sb.QueueAccessService.verifyToken = function() { return f.world.sb.Result.ok(data); };
    const before = f.world.state.logRows.length;
    assertFail(f.world.call('QUEUE_mark', f.token, request), 'QUEUE_INTERNAL_ERROR', true);
    assert.strictEqual(JSON.parse(f.world.state.logRows[before].error).source, 'OPERATOR_ID_SHAPE', JSON.stringify(data));
  });
  f.world.sb.QueueAccessService.verifyToken = verify;

  const listFailures = [
    [function() { return f.world.sb.Result.fail('QUEUE_STORAGE_UNAVAILABLE', 'props down', STACK_TEXT); }, 'QUEUE_STORAGE_UNAVAILABLE'],
    [function() { return f.world.sb.Result.ok(null); }, 'OPERATORS_SHAPE'],
    [function() { return f.world.sb.Result.ok({}); }, 'OPERATORS_SHAPE'],
    [function() { return undefined; }, 'OPERATORS_SHAPE']
  ];
  listFailures.forEach(function(pair, index) {
    f.world.sb.QueueOperatorRepository.listOperators = pair[0];
    const before = f.world.state.logRows.length;
    const envelope = f.world.call('QUEUE_mark', f.token, request);
    assertFail(envelope, 'QUEUE_INTERNAL_ERROR', true);
    assert.strictEqual(JSON.parse(f.world.state.logRows[before].error).source, pair[1], 'case ' + index);
    assertNoLeak(f.world, JSON.stringify(envelope) + JSON.stringify(f.world.state.logRows), [], 'case ' + index);
  });
  assert.deepStrictEqual(f.world.state.attendanceContexts, [], 'the attendance service is never reached on a malformed session or operators list');
});

// ── P4 الحقيقية: تكامل P5 مع AttendanceService الحقيقي ────────────────

function realFixture(options) {
  const world = createWorld({ realAttendance: true }).bootstrap(options).setAvailability(smallDayRows());
  const token = world.token();
  const board = world.call('QUEUE_getBoard', token, DAY).data;
  const byId = {};
  board.entries.forEach(function(entry) { byId[entry.slotId] = entry; });
  assert.deepStrictEqual(world.state.sheetWrites, [], 'login and board reads write nothing');
  return { world: world, token: token, board: board, byId: byId };
}

function legitWrites(world) {
  return world.state.sheetWrites.filter(function(w) { return w.op !== 'getOrCreateSheet'; });
}
function auditRows(world) { return world.state.sheets.ATTENDANCE_AUDIT.rows; }
function storedRow(world, slotId) {
  return world.state.sheets.Availability.rows.filter(function(r) { return r.slot_id === slotId; })[0];
}
function realRequest(f, slotId, decision) {
  return { slotId: slotId, bk: f.byId[slotId].bk, decision: decision || 'MARK_COMPLETED' };
}

test('P4 الحقيقية — حضر: صف الموعد وصف التدقيق وبطاقة الرد واللوحة اللاحقة وآخر حاضر متسقة، بكتابتين مشروعتين فقط', function() {
  const f = realFixture();
  const before = JSON.parse(JSON.stringify(storedRow(f.world, 'SLT_A')));
  const envelope = f.world.call('QUEUE_mark', f.token, Object.assign(realRequest(f, 'SLT_A'), { clientRequestId: 'req-77' }));
  assertOk(envelope, 'mark through the real attendance service');
  assert.deepStrictEqual(Object.keys(envelope.data), ['status', 'applied', 'alreadyApplied', 'auditRecorded', 'entry']);
  assert.strictEqual(envelope.data.status, 'COMPLETED');
  assert.strictEqual(envelope.data.applied, true);
  assert.strictEqual(envelope.data.alreadyApplied, false);
  assert.strictEqual(envelope.data.auditRecorded, true);
  assert.deepStrictEqual(Object.keys(envelope.data.entry), ENTRY_KEYS);

  const after = storedRow(f.world, 'SLT_A');
  assert.strictEqual(after.status, 'COMPLETED');
  assert.deepStrictEqual(Object.assign({}, after, { status: 'CONFIRMED' }), before, 'only the status column changed');

  assert.deepStrictEqual(legitWrites(f.world), [
    { op: 'updateRowByColumn', sheet: 'Availability', fields: { status: 'COMPLETED' } },
    { op: 'appendRows', sheet: 'ATTENDANCE_AUDIT', count: 1 }
  ]);
  assert.ok(f.world.state.sheetWrites.every(function(w) { return w.op !== 'getOrCreateSheet' || w.sheet === 'ATTENDANCE_AUDIT'; }));

  const audit = auditRows(f.world);
  assert.strictEqual(audit.length, 1);
  assert.strictEqual(audit[0].operator_id, 'queue:sec1');
  assert.strictEqual(audit[0].slot_id, 'SLT_A');
  assert.strictEqual(audit[0].decision, 'MARK_COMPLETED');
  assert.strictEqual(audit[0].from_status, 'CONFIRMED');
  assert.strictEqual(audit[0].to_status, 'COMPLETED');
  assert.strictEqual(audit[0].outcome, 'APPLIED');
  assert.strictEqual(audit[0].calendar_event_id, 'EVT_001');
  assert.ok(audit[0].calendar_id === '' || audit[0].calendar_id === null, 'the queue path has no calendar id');
  assert.strictEqual(new Date(audit[0].timestamp).getTime(), NOW_MS);

  const next = f.world.call('QUEUE_getBoard', f.token, DAY).data;
  assert.deepStrictEqual(next.entries.filter(function(e) { return e.slotId === 'SLT_A'; })[0], envelope.data.entry,
    'the card in the mark response equals the next board entry');
  assert.strictEqual(next.stats.present, 2);
  assert.strictEqual(next.stats.awaiting, 2);
  assert.deepStrictEqual(next.stats.lastPresent, { slotId: 'SLT_A', busNumber: 1, atMs: NOW_MS });
  assert.deepStrictEqual(next.degraded, []);
  assertNoSideEffects(f.world, 'real attendance flow', { allowSheetWrites: true });
});

test('P4 الحقيقية — لم يحضر ثم تكرار الطلب: alreadyApplied بلا كتابة ثانية للموعد، وصف تدقيق ALREADY_APPLIED، ولا يتغير آخر حاضر', function() {
  const f = realFixture();
  const request = realRequest(f, 'SLT_B', 'MARK_NO_SHOW');
  const first = f.world.call('QUEUE_mark', f.token, request);
  const second = f.world.call('QUEUE_mark', f.token, request);
  assertOk(first, 'first');
  assertOk(second, 'repeat');
  assert.strictEqual(first.data.status, 'NO_SHOW');
  assert.strictEqual(first.data.applied, true);
  assert.strictEqual(second.data.applied, false);
  assert.strictEqual(second.data.alreadyApplied, true);
  assert.deepStrictEqual(second.data.entry, first.data.entry);
  assert.strictEqual(legitWrites(f.world).filter(function(w) { return w.op === 'updateRowByColumn'; }).length, 1, 'the slot row is written once');
  assert.deepStrictEqual(auditRows(f.world).map(function(r) { return r.outcome; }), ['APPLIED', 'ALREADY_APPLIED']);
  const next = f.world.call('QUEUE_getBoard', f.token, DAY).data;
  assert.strictEqual(next.stats.noShow, 1);
  assert.strictEqual(next.stats.lastPresent, null, 'a no-show is never the last present');
  assert.deepStrictEqual(next.degraded, []);
});

test('P4 الحقيقية — قرار مخالف بعد نهائي: INVALID_TRANSITION بصف رفض في التدقيق دون تغيير الموعد', function() {
  const f = realFixture();
  assertOk(f.world.call('QUEUE_mark', f.token, realRequest(f, 'SLT_A', 'MARK_COMPLETED')), 'first decision');
  assertFail(
    f.world.call('QUEUE_mark', f.token, realRequest(f, 'SLT_A', 'MARK_NO_SHOW')),
    'INVALID_TRANSITION', false, 'سُجّل قرار نهائي مختلف لهذا المراجع مسبقًا.'
  );
  assert.strictEqual(storedRow(f.world, 'SLT_A').status, 'COMPLETED');
  assert.deepStrictEqual(auditRows(f.world).map(function(r) { return r.outcome; }), ['APPLIED', 'REJECTED_INVALID_TRANSITION']);
});

test('P4 الحقيقية — شاشة قديمة (هاتف الموعد تغيّر): ATTENDANCE_BOOKING_CHANGED بلا كتابة للموعد وبصف REJECTED_CORRELATION_LOST ولا هاتف في الرد', function() {
  const f = realFixture();
  storedRow(f.world, 'SLT_B').phone = '9647799999999';
  const envelope = f.world.call('QUEUE_mark', f.token, realRequest(f, 'SLT_B'));
  assertFail(envelope, 'ATTENDANCE_BOOKING_CHANGED', false, 'تغيّر هذا الحجز. تم تحديث القائمة.');
  assert.strictEqual(storedRow(f.world, 'SLT_B').status, 'CONFIRMED');
  assert.strictEqual(legitWrites(f.world).filter(function(w) { return w.op === 'updateRowByColumn'; }).length, 0);
  assert.deepStrictEqual(auditRows(f.world).map(function(r) { return r.outcome; }), ['REJECTED_CORRELATION_LOST']);
  const serialized = JSON.stringify(envelope) + JSON.stringify(f.world.state.logRows);
  ['9647799999999', '9647700000002'].forEach(function(phone) {
    assert.strictEqual(serialized.indexOf(phone), -1, 'phone ' + phone + ' must not appear');
  });
});

test('P4 الحقيقية — طلب إلغاء/تغيير (6B) قيد التنفيذ يحجب التسجيل بلا أي كتابة، وبعد زواله تنجح الإعادة', function() {
  const f = realFixture();
  const claimKey = f.world.sb.AppointmentRepository._b6LifecycleClaimKey('9647700000001');
  f.world.state.props[claimKey] = JSON.stringify({ ownershipState: 'CANCEL_IN_PROGRESS' });
  const request = realRequest(f, 'SLT_A');

  assertFail(
    f.world.call('QUEUE_mark', f.token, request),
    'ATTENDANCE_BLOCKED_BY_LIFECYCLE', true, 'هناك طلب إلغاء أو تغيير قيد التنفيذ لهذا المراجع. انتظر ثم أعد المحاولة.'
  );
  assert.deepStrictEqual(legitWrites(f.world), [], 'a blocked attendance writes nothing');
  assert.strictEqual(storedRow(f.world, 'SLT_A').status, 'CONFIRMED');
  assert.deepStrictEqual(auditRows(f.world), []);

  f.world.state.props[claimKey] = JSON.stringify({ ownershipState: 'RELEASED' });
  assertOk(f.world.call('QUEUE_mark', f.token, request), 'retry after the claim is released');
  assert.strictEqual(storedRow(f.world, 'SLT_A').status, 'COMPLETED');
});

test('P4 الحقيقية — فشل القفل المشترك يمنع الحضور، ثم تنجح الإعادة باستحواذ واحد', function() {
  const f = realFixture();
  const request = realRequest(f, 'SLT_A');

  // B6 ownership and attendance now share the SAME ScriptLock. There is no
  // preliminary B6 lock acquisition and therefore only one acquisition exists.
  f.world.state.lockAcquires = 0;
  f.world.state.lockFailOnAcquire = 1;
  assertFail(f.world.call('QUEUE_mark', f.token, request), 'LOCK_TIMEOUT', true, 'النظام مشغول لحظيًا. أعد المحاولة.');
  assert.strictEqual(f.world.state.lockAcquires, 1, 'one shared ScriptLock acquisition');
  assert.deepStrictEqual(legitWrites(f.world), []);
  assert.strictEqual(storedRow(f.world, 'SLT_A').status, 'CONFIRMED');

  f.world.state.lockAcquires = 0;
  f.world.state.lockFailOnAcquire = 0;
  const retried = f.world.call('QUEUE_mark', f.token, request);
  assertOk(retried, 'retry once the shared lock is free');
  assert.strictEqual(retried.data.applied, true);
  assert.strictEqual(f.world.state.lockAcquires, 1, 'retry also uses one shared ScriptLock acquisition');
});

test('P4 الحقيقية — كتابة لم تُحفظ (F-14): ATTENDANCE_WRITE_NOT_CONFIRMED بلا صف APPLIED، وبعد زوال العطل تنجح الإعادة', function() {
  const f = realFixture();
  const request = realRequest(f, 'SLT_A');
  f.world.state.swallowWrite = true;
  assertFail(f.world.call('QUEUE_mark', f.token, request), 'ATTENDANCE_WRITE_NOT_CONFIRMED', false, 'لم يتأكد الحفظ. تحقّق من الحالة قبل المحاولة مجددًا.');
  assert.strictEqual(storedRow(f.world, 'SLT_A').status, 'CONFIRMED');
  assert.ok(auditRows(f.world).every(function(r) { return r.outcome !== 'APPLIED'; }), 'no APPLIED row for an unconfirmed write');

  f.world.state.swallowWrite = false;
  assert.strictEqual(f.world.call('QUEUE_mark', f.token, request).data.applied, true);
});

test('P4 الحقيقية — فشل إلحاق التدقيق: نجاح مع auditRecorded=false، واللوحة تعرض الحالة، وسطر تشخيص من P4 بلا أسرار', function() {
  const f = realFixture();
  f.world.state.auditFail = true;
  const envelope = f.world.call('QUEUE_mark', f.token, realRequest(f, 'SLT_C'));
  assertOk(envelope, 'mark with a failing audit append');
  assert.strictEqual(envelope.data.applied, true);
  assert.strictEqual(envelope.data.auditRecorded, false);
  assert.strictEqual(envelope.data.entry.status, 'COMPLETED');
  assert.strictEqual(storedRow(f.world, 'SLT_C').status, 'COMPLETED');
  assert.deepStrictEqual(auditRows(f.world), []);
  const next = f.world.call('QUEUE_getBoard', f.token, DAY).data;
  assert.strictEqual(next.stats.present, 2);
  assert.strictEqual(next.stats.lastPresent, null, 'no audit row, so no timestamp to show');
  assert.deepStrictEqual(next.degraded, [], 'a readable audit sheet is not a degraded read');
  assert.ok(f.world.state.logRows.some(function(r) { return r.command.indexOf('ATTENDANCE_QUEUE_') === 0; }), 'P4 logged the audit failure');
});

test('P4 الحقيقية — QM-37 على المسار الكامل: لا PIN ولا رمز ولا سر ولا هاتف ولا اسم مراجع في أي رد أو سطر SYSTEM_LOG (سجلات P4 وP5 معًا)', function() {
  const f = realFixture();
  const envelopes = [];
  function rec(envelope) { envelopes.push(envelope); return envelope; }

  rec(f.world.call('QUEUE_mark', f.token, realRequest(f, 'SLT_A', 'MARK_COMPLETED')));
  rec(f.world.call('QUEUE_mark', f.token, realRequest(f, 'SLT_A', 'MARK_COMPLETED')));
  rec(f.world.call('QUEUE_mark', f.token, realRequest(f, 'SLT_A', 'MARK_NO_SHOW')));
  storedRow(f.world, 'SLT_B').phone = '9647799999999';
  rec(f.world.call('QUEUE_mark', f.token, realRequest(f, 'SLT_B')));
  f.world.state.auditFail = true;
  rec(f.world.call('QUEUE_mark', f.token, realRequest(f, 'SLT_C')));
  f.world.state.auditFail = false;
  f.world.state.swallowWrite = true;
  const late = rec(f.world.call('QUEUE_getBoard', f.token, DAY));
  f.world.state.swallowWrite = false;
  assertOk(late, 'board');

  const logs = JSON.stringify(f.world.state.logRows);
  assert.ok(f.world.state.logRows.some(function(r) { return r.command.indexOf('ATTENDANCE_QUEUE_') === 0; }), 'P4 diagnostics are part of this scan');
  const forbidden = liveSecrets(f.world).concat([PIN_1, f.token, '9647700000001', '9647700000002', '9647700000003', '9647799999999', 'مراجع 1', 'مراجع 2', 'مراجع 3', 'مراجع 4', f.world.entryKey()]);
  forbidden.forEach(function(secret) {
    assert.strictEqual(logs.indexOf(secret), -1, 'SYSTEM_LOG leaked "' + String(secret).slice(0, 10) + '…"');
  });
  assert.ok(!/\bat\s+\S+\s*\(.*:\d+:\d+\)/.test(logs), 'no stack frame in the log');
  envelopes.forEach(function(envelope, index) {
    if (envelope.ok === false) {
      const serialized = JSON.stringify(envelope);
      forbidden.forEach(function(secret) {
        assert.strictEqual(serialized.indexOf(secret), -1, 'failure envelope #' + index + ' leaked "' + String(secret).slice(0, 10) + '…"');
      });
      assertNoLeak(f.world, serialized, [], 'failure envelope #' + index);
    }
  });
  assertNoSideEffects(f.world, 'real attendance scan', { allowSheetWrites: true });
});

test('mark — رموز P4 الداخلية (سياق، اعتماد ناقص، قراءة/تحديث المستودع) تتحول إلى QUEUE_INTERNAL_ERROR بعلامة تشخيص ولا تسريب', function() {
  const f = markFixture();
  const request = { slotId: 'SLT_A', bk: f.byId.SLT_A.bk, decision: 'MARK_COMPLETED' };
  ['ATTENDANCE_CONTEXT_INVALID', 'ATTENDANCE_QUEUE_DEPENDENCY_MISSING', 'SLOT_READ_FAILED', 'UPDATE_FAILED', 'UNEXPECTED_ERROR', 'SLOT_NOT_FOUND']
    .forEach(function(code) {
      f.world.state.attendanceFail = { code: code, details: { stack: STACK_TEXT, phone: '9647700000001' } };
      const before = f.world.state.logRows.length;
      const envelope = f.world.call('QUEUE_mark', f.token, request);
      assertFail(envelope, 'QUEUE_INTERNAL_ERROR', true, 'حدث خطأ غير متوقع. أعد المحاولة.');
      assert.strictEqual(f.world.state.logRows.length, before + 1, code);
      assert.strictEqual(JSON.parse(f.world.state.logRows[before].error).source, code);
      assertNoLeak(f.world, JSON.stringify(envelope) + JSON.stringify(f.world.state.logRows[before]), ['9647700000001', 'Secret.js'], code);
    });
});

test('انجراف P4 — كل رمز ATTENDANCE_* في مسار P4 بالـ slot موجود في جدول P5 أو معلن داخليًا (لا يخرج رمز بلا رسالة)', function() {
  const source = stripComments(fs.readFileSync(path.join(ROOT, 'Application/AttendanceService.js'), 'utf8'));
  const start = source.indexOf('_applyAttendanceBySlot: function');
  const end = source.indexOf('_validateOperator: function');
  assert.ok(start > 0 && end > start, 'the by-slot region of AttendanceService is where this guard expects it');
  const used = Array.from(new Set((source.slice(start, end).match(/'ATTENDANCE_[A-Z_]+'/g) || [])
    .map(function(literal) { return literal.slice(1, -1); }))).filter(function(code) { return code !== 'ATTENDANCE_QUEUE_'; });
  const table = Object.keys(createWorld().sb.QueueWebApp.MESSAGES);
  const internal = ['ATTENDANCE_CONTEXT_INVALID', 'ATTENDANCE_QUEUE_DEPENDENCY_MISSING'];

  assert.ok(used.length >= 8, 'the guard found the by-slot codes: ' + used.join(','));
  used.forEach(function(code) {
    assert.ok(table.indexOf(code) !== -1 || internal.indexOf(code) !== -1,
      code + ' is returned by AttendanceService but has no user message in QueueWebApp.MESSAGES');
  });
  internal.forEach(function(code) {
    assert.strictEqual(table.indexOf(code), -1, code + ' is internal and must not have a user message');
  });
});

// ── اللوحة وكشف الهاتف والدخول ───────────────────────────────────────

test('getBoard — لوحة كاملة ثم unchanged عند تطابق النسخة؛ تاريخ سيئ QUEUE_DAY_INVALID؛ فشل القراءة QUEUE_BOARD_READ_FAILED قابل للإعادة ولا يُسجَّل', function() {
  const f = markFixture();
  const full = f.world.call('QUEUE_getBoard', f.token, DAY);
  assertOk(full, 'board');
  assert.deepStrictEqual(Object.keys(full.data), ['dayKey', 'todayDayKey', 'readOnly', 'generatedAtMs', 'boardVersion', 'entries', 'stats', 'degraded']);
  assert.strictEqual(full.data.entries.length, 4);

  const same = f.world.call('QUEUE_getBoard', f.token, DAY, full.data.boardVersion);
  assertOk(same, 'unchanged');
  assert.deepStrictEqual(Object.keys(same.data), ['dayKey', 'todayDayKey', 'readOnly', 'generatedAtMs', 'boardVersion', 'unchanged']);
  assert.strictEqual(same.data.unchanged, true);

  assertFail(f.world.call('QUEUE_getBoard', f.token, 'bad'), 'QUEUE_DAY_INVALID', false, 'تاريخ غير صالح.');
  assert.strictEqual(f.world.call('QUEUE_getBoard', f.token).data.dayKey, DAY, 'the default day is the clinic day');

  f.world.sb.SlotRepository.queryResult = function() { return f.world.sb.Result.fail('UNEXPECTED_ERROR', 'sheet down', STACK_TEXT); };
  const failed = f.world.call('QUEUE_getBoard', f.token, DAY);
  assertFail(failed, 'QUEUE_BOARD_READ_FAILED', true, 'تعذّر تحميل القائمة. أعد المحاولة.');
  assertNoLeak(f.world, JSON.stringify(failed), [], 'board read failure');
  assert.deepStrictEqual(f.world.state.logRows, [], 'an expected retryable read failure is not logged');
});

test('revealPhone — الهاتف الكامل بـ bk صحيح فقط؛ bk مخالف أو موعد زال ATTENDANCE_BOOKING_CHANGED؛ مدخل فاسد ATTENDANCE_SLOT_CONTEXT_INVALID', function() {
  const f = markFixture();
  const revealed = f.world.call('QUEUE_revealPhone', f.token, 'SLT_A', f.byId.SLT_A.bk);
  assertOk(revealed, 'reveal');
  assert.deepStrictEqual(revealed.data, { phone: '9647700000001' });

  const failures = [
    f.world.call('QUEUE_revealPhone', f.token, 'SLT_A', '0'.repeat(24)),
    f.world.call('QUEUE_revealPhone', f.token, 'SLT_NOPE', f.byId.SLT_A.bk),
    f.world.call('QUEUE_revealPhone', f.token, 'SLT_E', f.byId.SLT_A.bk)
  ];
  failures.forEach(function(envelope) {
    assertFail(envelope, 'ATTENDANCE_BOOKING_CHANGED', false, 'تغيّر هذا الحجز. تم تحديث القائمة.');
  });
  [['', 'x'], [null, 'x'], ['SLT_A', ''], ['SLT_A', 5]].forEach(function(args) {
    assertFail(f.world.call('QUEUE_revealPhone', f.token, args[0], args[1]), 'ATTENDANCE_SLOT_CONTEXT_INVALID', false, 'طلب غير صالح.');
  });
  assert.strictEqual(JSON.stringify(failures).indexOf('9647700000001'), -1, 'a refused reveal never carries the number');
  assertNoSideEffects(f.world, 'reveal flow');
});

test('login — نجاح: token وexpiresAtMs وoperator وحدها؛ فشل موحّد لا يكشف أي الحقلين خاطئ؛ ولا PIN في أي رد', function() {
  const world = createWorld().bootstrap({ operators: [['sec1', 'السكرتيرة', PIN_1]] });
  const ok = world.call('QUEUE_login', 'sec1', PIN_1);
  assertOk(ok, 'login');
  assert.deepStrictEqual(Object.keys(ok.data), ['token', 'expiresAtMs', 'operator']);
  assert.deepStrictEqual(ok.data.operator, { id: 'sec1', label: 'السكرتيرة' });
  assert.strictEqual(ok.data.expiresAtMs, NOW_MS + 12 * 3600000);
  assert.ok(/^v1\./.test(ok.data.token));

  const failures = [
    world.call('QUEUE_login', 'sec1', 'bad000'),
    world.call('QUEUE_login', 'ghost', PIN_1),
    world.call('QUEUE_login', '', ''),
    world.call('QUEUE_login', {}, []),
    world.call('QUEUE_login')
  ];
  failures.forEach(function(envelope) {
    assert.deepStrictEqual(envelope, failures[0], 'one uniform failure, whichever field was wrong');
  });
  assertFail(failures[0], 'QUEUE_LOGIN_FAILED', false, 'بيانات الدخول غير صحيحة.');
  assert.strictEqual(JSON.stringify(failures).indexOf(PIN_1), -1);
  assert.deepStrictEqual(world.state.logRows, [], 'failed logins are throttled by the access service, never logged here');
});

test('خدمة مفعّلة قبل التهيئة: login خطأ داخلي مشخَّص بـ QUEUE_NOT_CONFIGURED، وdoGet نص محايد', function() {
  const world = createWorld().asOwner();
  assertOk(world.call('QUEUE_ownerSetEnabled', true), 'enable before init');
  world.asVisitor();
  assertFail(world.call('QUEUE_login', 'sec1', PIN_1), 'QUEUE_INTERNAL_ERROR', true);
  assert.strictEqual(world.state.logRows.length, 1);
  assert.strictEqual(JSON.parse(world.state.logRows[0].error).source, 'QUEUE_NOT_CONFIGURED');
  assert.deepStrictEqual(plain(world.sb.doGet({ parameter: { k: 'anything' } })), NEUTRAL);
});

// ── دوال المالك ───────────────────────────────────────────────────────

test('المالك — تهيئة وتشغيل كاملان: لا أسرار في الردود، ومفتاح الدخول يظهر في ownerStatus وحده', function() {
  const world = createWorld().asOwner();
  const envelopes = [];
  function rec(envelope) { envelopes.push(envelope); return envelope; }

  const first = rec(world.call('QUEUE_ownerInit'));
  const second = rec(world.call('QUEUE_ownerInit'));
  rec(world.call('QUEUE_ownerSetOperator', 'sec1', 'السكرتيرة', PIN_1));
  rec(world.call('QUEUE_ownerSetOperator', 'sec2', 'الثانية', PIN_2));
  rec(world.call('QUEUE_ownerSetEnabled', true));
  const status = rec(world.call('QUEUE_ownerStatus'));
  rec(world.call('QUEUE_ownerRevokeSessions'));
  rec(world.call('QUEUE_ownerDisableOperator', 'sec2'));

  envelopes.forEach(function(envelope, index) { assertOk(envelope, 'owner call #' + index); });
  assert.deepStrictEqual(first.data, { entryKeyCreated: true, sessionSecretCreated: true, epochInitialized: true });
  assert.deepStrictEqual(second.data, { entryKeyCreated: false, sessionSecretCreated: false, epochInitialized: false });

  const key = world.entryKey();
  assert.strictEqual(status.data.entryKey, key, 'the entry key is shown to the owner to compose the link');
  assert.deepStrictEqual(Object.keys(status.data), ['enabled', 'entryKey', 'sessionSecretSet', 'epoch', 'sessionTtlHours', 'operators']);
  status.data.operators.forEach(function(op) { assert.deepStrictEqual(Object.keys(op), ['id', 'label', 'enabled']); });

  envelopes.forEach(function(envelope, index) {
    const serialized = JSON.stringify(envelope);
    if (envelope !== status) assert.strictEqual(serialized.indexOf(key), -1, 'entry key leaked in owner call #' + index);
    assertNoLeak(world, serialized, [PIN_1, PIN_2], 'owner call #' + index);
  });
});

test('المالك — رموز أخطاء دوال المالك تُمرَّر برسائلها العربية، وفي غير دوال المالك تتحول إلى خطأ داخلي', function() {
  const world = createWorld().asOwner();
  assertFail(world.call('QUEUE_ownerSetOperator', 'sec1', 'x', PIN_1), 'QUEUE_NOT_CONFIGURED', false, 'لم تُهيّأ الواجهة بعد. شغّل QUEUE_ownerInit أولًا.');
  assertOk(world.call('QUEUE_ownerInit'), 'init');

  const cases = [
    [['QUEUE_ownerSetOperator', 'X', 'a', PIN_1], 'QUEUE_OPERATOR_ID_INVALID', 'معرّف المشغّل غير صالح.'],
    [['QUEUE_ownerSetOperator', 'sec3', '', PIN_1], 'QUEUE_OPERATOR_LABEL_INVALID', 'اسم المشغّل غير صالح.'],
    [['QUEUE_ownerSetOperator', 'sec3', 'a', '12345'], 'QUEUE_PIN_INVALID', 'رمز PIN غير صالح.'],
    [['QUEUE_ownerSetEnabled', 'yes'], 'QUEUE_ARGUMENT_INVALID', 'مدخل غير صالح.'],
    [['QUEUE_ownerDisableOperator', 'ghost'], 'QUEUE_OPERATOR_NOT_FOUND', 'المشغّل غير موجود.']
  ];
  cases.forEach(function(row) {
    const envelope = world.call.apply(world, row[0]);
    assertFail(envelope, row[1], false, row[2]);
    assert.strictEqual(JSON.stringify(envelope).indexOf(PIN_1), -1);
  });
  assert.deepStrictEqual(world.state.logRows, [], 'owner input mistakes are not diagnostics');
  assert.deepStrictEqual(Object.keys(world.sb.QueueWebApp.OWNER_MESSAGES).sort(), [
    'QUEUE_ARGUMENT_INVALID', 'QUEUE_NOT_CONFIGURED', 'QUEUE_OPERATORS_STORAGE_FULL', 'QUEUE_OPERATOR_ID_INVALID',
    'QUEUE_OPERATOR_LABEL_INVALID', 'QUEUE_OPERATOR_NOT_FOUND', 'QUEUE_PIN_INVALID'
  ]);

  // الرموز نفسها لا تظهر خارج دوال المالك: تصير خطأ داخليًا مشخَّصًا.
  const visitor = createWorld().bootstrap();
  const token = visitor.token();
  Object.keys(visitor.sb.QueueWebApp.OWNER_MESSAGES).forEach(function(code) {
    visitor.sb.QueueBoardService.getBoard = function() { return visitor.sb.Result.fail(code, 'owner-only code'); };
    const before = visitor.state.logRows.length;
    assertFail(visitor.call('QUEUE_getBoard', token, DAY), 'QUEUE_INTERNAL_ERROR', true);
    assert.strictEqual(visitor.state.logRows.length, before + 1, code);
  });
});

test('المالك — إبطال الجلسات وتعطيل مشغّل وإيقاف الخدمة تسري فورًا على الرموز الصادرة', function() {
  const world = createWorld().bootstrap({ operators: [['sec1', 'أ', PIN_1], ['sec2', 'ب', PIN_2]] }).setAvailability(smallDayRows());
  const t1 = world.token('sec1', PIN_1);
  const t2 = world.token('sec2', PIN_2);
  assertOk(world.call('QUEUE_getBoard', t1, DAY), 'before revoke');

  world.asOwner();
  assertOk(world.call('QUEUE_ownerRevokeSessions'), 'revoke');
  world.asVisitor();
  assertFail(world.call('QUEUE_getBoard', t1, DAY), 'QUEUE_TOKEN_INVALID', false);
  assertFail(world.call('QUEUE_getBoard', t2, DAY), 'QUEUE_TOKEN_INVALID', false);

  const fresh1 = world.token('sec1', PIN_1);
  assertOk(world.call('QUEUE_getBoard', fresh1, DAY), 'a fresh login after revoke');

  world.asOwner();
  assertOk(world.call('QUEUE_ownerDisableOperator', 'sec1'), 'disable');
  world.asVisitor();
  assertFail(world.call('QUEUE_getBoard', fresh1, DAY), 'QUEUE_TOKEN_INVALID', false);
  assertFail(world.call('QUEUE_login', 'sec1', PIN_1), 'QUEUE_LOGIN_FAILED', false);

  world.asOwner();
  assertOk(world.call('QUEUE_ownerSetEnabled', false), 'stop the service');
  world.asVisitor();
  assertFail(world.call('QUEUE_login', 'sec2', PIN_2), 'QUEUE_DISABLED', false);
});

// ── QM-37: لا أسرار في أي رد أو سجل ──────────────────────────────────

test('QM-37 — لا أسرار ولا PIN ولا رموز ولا تتبّع ولا details في أي رد أو سطر SYSTEM_LOG عبر سيناريو شامل', function() {
  const world = createWorld().setAvailability(smallDayRows());
  const envelopes = [];
  function rec(envelope) { envelopes.push(envelope); return envelope; }

  world.asOwner();
  rec(world.call('QUEUE_ownerInit'));
  rec(world.call('QUEUE_ownerSetOperator', 'sec1', 'السكرتيرة', PIN_1));
  rec(world.call('QUEUE_ownerSetOperator', 'sec2', 'الثانية', PIN_2));
  rec(world.call('QUEUE_ownerSetEnabled', true));
  const status = rec(world.call('QUEUE_ownerStatus'));
  world.asVisitor();

  const login1 = rec(world.call('QUEUE_login', 'sec1', PIN_1));
  const login2 = rec(world.call('QUEUE_login', 'sec2', PIN_2));
  const t1 = login1.data.token;
  const t2 = login2.data.token;
  const a = world.call('QUEUE_getBoard', t1, DAY).data.entries[0];

  rec(world.call('QUEUE_login', 'sec1', 'bad123'));
  rec(world.call('QUEUE_login', 'ghost', PIN_1));
  const board = rec(world.call('QUEUE_getBoard', t1, DAY));
  rec(world.call('QUEUE_getBoard', t1, DAY, board.data.boardVersion));
  rec(world.call('QUEUE_getBoard', t1, 'bad'));
  rec(world.call('QUEUE_getBoard', 'v1.forged.token', DAY));
  const reveal = rec(world.call('QUEUE_revealPhone', t1, 'SLT_A', a.bk));
  rec(world.call('QUEUE_revealPhone', t1, 'SLT_A', 'wrong'));
  rec(world.call('QUEUE_mark', t1, { slotId: 'SLT_A', bk: a.bk, decision: 'MARK_COMPLETED' }));
  rec(world.call('QUEUE_mark', t1, { slotId: 'SLT_A', bk: a.bk, decision: 'MARK_COMPLETED' }));
  rec(world.call('QUEUE_mark', t1, { slotId: 'SLT_A', bk: a.bk, decision: 'MARK_NO_SHOW' }));
  rec(world.call('QUEUE_mark', t1, { slotId: 'SLT_A', bk: a.bk, decision: 'NOPE' }));

  // أخطاء مقصودة تحمل أسرارًا وتتبّعات.
  const poison = 'token=' + t1 + ' pin=' + PIN_1 + ' phone=9647700000001 key=' + world.entryKey() + '\n    at x (/home/Secret.js:1:1)';
  world.sb.QueueBoardService.getBoard = function() { throw new Error(poison); };
  rec(world.call('QUEUE_getBoard', t1, DAY));
  world.sb.AttendanceService.markCompletedBySlot = function() { return world.sb.Result.fail('ATTENDANCE_NEW_CODE', poison, { stack: poison }); };
  rec(world.call('QUEUE_mark', t1, { slotId: 'SLT_B', bk: 'x'.repeat(24), decision: 'MARK_COMPLETED' }));
  world.state.htmlCreateFails = true;
  world.sb.doGet({ parameter: { k: world.entryKey() } });

  for (let i = 0; i < 5; i++) world.call('QUEUE_login', 'sec2', '000000');
  rec(world.call('QUEUE_login', 'sec2', PIN_2));
  [['QUEUE_ownerInit'], ['QUEUE_ownerSetOperator', 'x1', 'y', PIN_1], ['QUEUE_ownerDisableOperator', 'sec1'], ['QUEUE_ownerSetEnabled', false], ['QUEUE_ownerRevokeSessions'], ['QUEUE_ownerStatus']]
    .forEach(function(call) { rec(world.call.apply(world, call)); });
  world.asOwner();
  rec(world.call('QUEUE_ownerRevokeSessions'));
  rec(world.call('QUEUE_ownerDisableOperator', 'sec2'));

  const key = world.entryKey();
  const secrets = liveSecrets(world).concat([PIN_1, PIN_2]);
  envelopes.forEach(function(envelope, index) {
    const serialized = JSON.stringify(envelope);
    assertNoLeak(world, serialized, [PIN_1, PIN_2, 'Secret.js'].concat(envelope === reveal ? [] : ['9647700000001']), 'envelope #' + index);
    if (envelope !== login1 && envelope !== login2) {
      [t1, t2].forEach(function(token) { assert.strictEqual(serialized.indexOf(token), -1, 'a session token leaked in envelope #' + index); });
    }
    if (envelope !== status) assert.strictEqual(serialized.indexOf(key), -1, 'the entry key leaked in envelope #' + index);
    if (envelope.ok === false) {
      assert.deepStrictEqual(Object.keys(envelope).slice(0, 4), FAILURE_KEYS);
    } else {
      assert.deepStrictEqual(Object.keys(envelope), ['ok', 'data', 'serverNowMs']);
    }
  });

  const logs = JSON.stringify(world.state.logRows);
  assert.ok(world.state.logRows.length >= 3, 'the scenario exercised the diagnostic path');
  secrets.concat([t1, t2, key, 'Secret.js', '9647700000001', 'at x']).forEach(function(secret) {
    assert.strictEqual(logs.indexOf(secret), -1, 'SYSTEM_LOG leaked "' + String(secret).slice(0, 10) + '…"');
  });
  assert.ok(!/\d{7,}/.test(logs.replace(/"timestamp":"[^"]*"/g, '')), 'no long digit run in any log row');
  world.state.logRows.forEach(function(row) {
    assert.deepStrictEqual(Object.keys(row), ['timestamp', 'command', 'phone', 'slotId', 'stage', 'success', 'durationMs', 'error']);
    assert.strictEqual(row.phone, '');
    assert.strictEqual(row.slotId, '');
    assert.strictEqual(row.success, false);
    assert.ok(/^QUEUE_[A-Za-z]+$/.test(row.command), row.command);
  });
  assertNoSideEffects(world, 'full scenario');
});

// ── متانة السطح العام ─────────────────────────────────────────────────

function makeRng(seed) {
  let a = seed >>> 0;
  return function() {
    a = (a + 0x6D2B79F5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

test('متانة — مدخلات عشوائية فاسدة لكل دالة عامة: مغلّف صالح دائمًا، لا استثناء، ولا خطأ داخلي ولا تسجيل', function() {
  const rng = makeRng(20260904);
  const world = createWorld().bootstrap().setAvailability(smallDayRows());
  const token = world.token();
  const entry = world.call('QUEUE_getBoard', token, DAY).data.entries[0];
  const garbage = [undefined, null, '', ' ', 'x', 0, 1, -1, NaN, Infinity, {}, [], { a: 1 }, true, false, 'x'.repeat(5000),
    '\u0000', '__proto__', 'constructor', { __proto__: { admin: true } }, [1, 2], 9647700000001];
  const pick = function(list) { return list[Math.floor(rng() * list.length)]; };

  const requests = function() {
    return pick([
      pick(garbage),
      { slotId: pick(garbage), bk: pick(garbage), decision: pick(garbage), clientRequestId: pick(garbage) },
      { slotId: entry.slotId, bk: pick(garbage), decision: 'MARK_COMPLETED' },
      { slotId: pick(garbage), bk: entry.bk, decision: 'MARK_NO_SHOW' }
    ]);
  };

  const visitorCalls = [
    function() { return ['doGet', pick([undefined, null, {}, { parameter: pick(garbage) }, { parameter: { k: pick(garbage) } }])]; },
    function() { return ['QUEUE_login', pick(garbage), pick(garbage)]; },
    function() { return ['QUEUE_getBoard', pick([token, pick(garbage)]), pick(garbage), pick(garbage)]; },
    function() { return ['QUEUE_revealPhone', pick([token, pick(garbage)]), pick(garbage), pick(garbage)]; },
    function() { return ['QUEUE_mark', pick([token, pick(garbage)]), requests()]; },
    function() { return [pick(['QUEUE_ownerInit', 'QUEUE_ownerSetOperator', 'QUEUE_ownerDisableOperator', 'QUEUE_ownerSetEnabled', 'QUEUE_ownerRevokeSessions', 'QUEUE_ownerStatus']), pick(garbage), pick(garbage), pick(garbage)]; }
  ];

  const allowedFailureCodes = Object.keys(world.sb.QueueWebApp.MESSAGES);
  let envelopes = 0;
  for (let i = 0; i < 600; i++) {
    const call = pick(visitorCalls)();
    let result;
    assert.doesNotThrow(function() { result = world.sb[call[0]].apply(null, call.slice(1)); }, call[0]);
    if (call[0] === 'doGet') {
      assert.ok(result && (result.kind === 'text' || result.kind === 'html'), 'doGet returns a page or the neutral text');
      continue;
    }
    envelopes += 1;
    const envelope = plain(result);
    if (envelope.ok === true) {
      assert.deepStrictEqual(Object.keys(envelope), ['ok', 'data', 'serverNowMs']);
      assertPlainJsonData(envelope, call[0]);
    } else {
      assert.strictEqual(envelope.ok, false, call[0]);
      assert.ok(allowedFailureCodes.indexOf(envelope.code) !== -1, call[0] + ' returned an unlisted code ' + envelope.code);
      assertFail(envelope, envelope.code, envelope.retryable);
    }
  }
  assert.ok(envelopes > 300);
  assert.deepStrictEqual(world.state.logRows, [], 'malformed input never produces an internal error');
  assertNoSideEffects(world, 'fuzz as a visitor');

  // ودوال المالك بمدخلات فاسدة: لا استثناء ولا خطأ داخلي، ومغلّفات صالحة.
  world.asOwner();
  const ownerCalls = ['QUEUE_ownerSetOperator', 'QUEUE_ownerDisableOperator', 'QUEUE_ownerSetEnabled'];
  const ownerCodes = allowedFailureCodes.concat(Object.keys(world.sb.QueueWebApp.OWNER_MESSAGES));
  for (let i = 0; i < 300; i++) {
    const name = pick(ownerCalls);
    const args = [pick(garbage), pick(garbage), pick(garbage)];
    let result;
    assert.doesNotThrow(function() { result = world.sb[name].apply(null, args); }, name);
    const envelope = plain(result);
    if (envelope.ok === false) assert.ok(ownerCodes.indexOf(envelope.code) !== -1, name + ' returned ' + envelope.code);
    assert.notStrictEqual(envelope.code, 'QUEUE_INTERNAL_ERROR', name + ' with garbage must not be an internal error');
  }
  assert.deepStrictEqual(world.state.logRows, []);
});

// ── فحوص بنيوية ───────────────────────────────────────────────────────

const WEBAPP_PATH = path.join(ROOT, 'QueueWebApp.js');

test('QM-37/QM-38 — فحص بنيوي لـ QueueWebApp.js: سطح عام محدّد بأسطر تفويض، ولا منطق أعمال ولا تخزين مباشر ولا POST ولا مصدر وقت أو عشوائية ولا تسجيل مباشر', function() {
  const raw = fs.readFileSync(WEBAPP_PATH, 'utf8');
  const code = stripComments(raw);

  const declared = (code.match(/^function\s+[A-Za-z0-9_$]+/gm) || []).map(function(s) { return s.replace(/^function\s+/, ''); });
  assert.deepStrictEqual(declared.slice().sort(), PUBLIC_FUNCTIONS.slice().sort(), 'the public surface is exactly the contract list');
  declared.forEach(function(name) {
    assert.ok(!/_$/.test(name), name + ' must stay callable from google.script.run');
    const delegation = new RegExp('function ' + name + '\\(([^)]*)\\) \\{\\n  return QueueWebApp\\.[A-Za-z]+\\(([^)]*)\\);\\n\\}').exec(code);
    assert.ok(delegation, name + ' must be a one-line delegation (no logic in the public surface)');
    assert.strictEqual(delegation[2].replace(/\s+/g, ''), delegation[1].replace(/\s+/g, ''), name + ' must forward exactly its own parameters');
  });

  [/SlotRepository/, /StateMachine/, /Validators/, /GoogleSheets/, /SpreadsheetApp/, /UrlFetch/, /LockService/, /\bLock\./,
    /PropertiesService/, /CacheService/, /Session\./, /new\s+Date\s*\(/, /Date\.now\s*\(/, /Math\.random/, /console\./,
    /Logger\./, /\beval\s*\(/, /new\s+Function/, /AttendanceAddOn/, /BusNumberCalculator/, /QueueCrypto/, /QueueCache/,
    /setXFrameOptionsMode/, /createTemplate/, /\.evaluate\s*\(/, /\.append\s*\(/].forEach(function(pattern) {
    assert.ok(!pattern.test(code), 'QueueWebApp.js must not use ' + pattern);
  });
  [/doPost/, /Webhook/, /Router/, /[Cc]alendar/].forEach(function(pattern) {
    assert.ok(!pattern.test(raw), 'raw source (comments included) must not mention ' + pattern);
  });

  // ثوابت الجدول موجودة في الملف نفسه (المصدر الوحيد للنصوص).
  assert.ok(/MESSAGES:\s*\{/.test(code) && /OWNER_MESSAGES:\s*\{/.test(code));
});

test('ترتيب تحميل clasp — QueueWebApp.js يُقيَّم في سياق فارغ دون أي اعتماد وقت التحميل', function() {
  const empty = vm.createContext({});
  vm.runInContext(fs.readFileSync(WEBAPP_PATH, 'utf8'), empty, { filename: 'QueueWebApp.js' });
  PUBLIC_FUNCTIONS.forEach(function(name) {
    assert.strictEqual(typeof empty[name], 'function', name);
  });
});

test('تفرّد الأسماء — doGet وQUEUE_* وQueueWebApp معرَّفة مرة واحدة في ملفات الإنتاج، وdoPost حصرًا في Webhook.js (QM-38)', function() {
  const found = {};
  const doPostFiles = [];
  function note(name, file) { (found[name] = found[name] || []).push(file); }

  function scan(dir, depth) {
    fs.readdirSync(dir, { withFileTypes: true }).forEach(function(item) {
      if (['node_modules', '.git', 'tests', 'docs'].indexOf(item.name) !== -1) return;
      const full = path.join(dir, item.name);
      if (item.isDirectory()) { if (depth < 2) scan(full, depth + 1); return; }
      if (!/\.js$/.test(item.name)) return;
      const code = stripComments(fs.readFileSync(full, 'utf8'));
      const relative = path.relative(ROOT, full);
      PUBLIC_FUNCTIONS.forEach(function(name) {
        if (new RegExp('\\bfunction\\s+' + name + '\\s*\\(').test(code)) note(name, relative);
      });
      if (/\b(?:const|let|var|class)\s+QueueWebApp\b/.test(code)) note('QueueWebApp', relative);
      if (/\bfunction\s+doPost\s*\(/.test(code)) doPostFiles.push(relative);
    });
  }
  scan(ROOT, 0);

  PUBLIC_FUNCTIONS.concat(['QueueWebApp']).forEach(function(name) {
    assert.deepStrictEqual(found[name], ['QueueWebApp.js'], name + ' must be declared exactly once');
  });
  assert.deepStrictEqual(doPostFiles, ['Webhook.js'], 'doPost stays where it is');
});

// ══════════════════════════════════════════════════════════
// المشغّل
// ══════════════════════════════════════════════════════════

let passed = 0;
const failures = [];
tests.forEach(function(entry) {
  try {
    entry.fn();
    passed += 1;
    console.log('PASS  ' + entry.name);
  } catch (error) {
    failures.push(entry.name);
    console.log('FAIL  ' + entry.name);
    console.log('      ' + String((error && error.stack) || error).split('\n').slice(0, 6).join('\n      '));
  }
});

console.log('\n' + passed + '/' + tests.length + ' tests passed');
if (failures.length) {
  console.log('\nFAILED:');
  failures.forEach(function(name) { console.log(' - ' + name); });
  process.exit(1);
}
