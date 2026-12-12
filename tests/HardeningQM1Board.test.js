'use strict';

/**
 * HardeningQM1Board.test.js
 * HAMZAWE-QM1-QUEUE-MANAGEMENT-v1 — الحزمة P3: لوحة الطابور (قراءة)
 *
 * يغطي معايير القبول QM-01 إلى QM-11 وQM-59 (وQM-12 قياس staging تتولاه P8):
 *   Application/QueueBoardService.js  (getBoard / revealPhone / toEntry)
 *   BusNumberCalculator.fromSettingsSnapshot (دالة نقية إضافية)
 *
 * استقلالية الحزمة (§7.1-4): الاختبار ذاتي بالكامل. ملفات P0 المشتركة
 * (tests/qm1/_stubs.js وغيرها) ووحدات P1 (QueueCrypto وQueueBookingToken)
 * غير موجودة في الأساس c472ea4، لذلك تُستعمل هنا بدائل محلية صغيرة داخل هذا
 * الملف وحده. الأدلة التي تخصّ P3 تعمل على الملفات الحقيقية المحمّلة في vm:
 * Result وConfig وDateUtils وLegacySlotTimeParser وSlotRepository
 * وSettingsRepository وAttendanceAudit*Repository وBusNumberCalculator
 * وQueueBoardService. تُستبدل البدائل بالوحدات الحقيقية عند دمج P0/P1 في
 * فرع التكامل (اختبارات IT في P8 تغطي الوحدات الحقيقية معًا).
 *
 * التشغيل: TZ=Asia/Baghdad node tests/HardeningQM1Board.test.js
 */

const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.resolve(__dirname, '..');

const DAY = '20260904';
const NEXT_DAY = '20260905';
const PREV_DAY = '20260903';
// 16:30 بتوقيت العيادة (UTC+3) يوم 2026-09-04.
const NOW_MS = Date.parse('2026-09-04T13:30:00.000Z');

const AVAILABILITY_HEADERS = [
  'slot_id', 'date', 'time', 'sort_key', 'status', 'is_available', 'patient_name',
  'phone', 'calendar_event_id', 'Reminder_sent', 'whatsapp_message_id',
  'reserved_until', 'reserved_until_unix'
];

const AUDIT_HEADERS = [
  'operator_id', 'calendar_event_id', 'calendar_id', 'slot_id', 'decision',
  'from_status', 'to_status', 'outcome', 'error_code', 'timestamp'
];

const DEFAULT_SETTINGS = {
  work_start: '16:00',
  work_end: '20:00',
  'Slot Duration (min)': 15
};

// ملفات الإنتاج الحقيقية المحمّلة في كل عالم اختبار (بترتيب الاعتماد).
const REAL_FILES = [
  ['Result.js', 'Result'],
  ['Config.js', 'Config'],
  ['Utils/LegacySlotTimeParser.js', 'LegacySlotTimeParser'],
  ['Utils/DateUtils.js', 'DateUtils'],
  ['Repositories/SlotRepository.js', 'SlotRepository'],
  ['SettingsRepository.js', 'SettingsRepository'],
  ['Repositories/AttendanceAuditRepository.js', 'AttendanceAuditRepository'],
  ['Repositories/AttendanceAuditReadRepository.js', 'AttendanceAuditReadRepository'],
  ['BusNumberCalculator.js', 'BusNumberCalculator'],
  ['Application/QueueBoardService.js', 'QueueBoardService']
];

// أي لمسة لهذه المراجع من الخدمة خرق: تقويم، قفل، شبكة، خصائص، سجلات.
const TRIPWIRES = [
  'Lock', 'LockService', 'CalendarApp', 'GoogleCalendar', 'CalendarRepository',
  'UrlFetchApp', 'SpreadsheetApp', 'PropertiesService', 'CacheService',
  'LogRepository', 'Logger'
];

// ══════════════════════════════════════════════════════════
// أدوات عامة
// ══════════════════════════════════════════════════════════

const tests = [];
function test(name, fn) {
  tests.push({ name: name, fn: fn });
}

/** يحوّل نتيجة قادمة من عالم vm إلى كائنات عادية قابلة للمقارنة العميقة. */
function plain(value) {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
}

function clone(value) {
  return plain(value);
}

function text(value) {
  return (value === null || value === undefined) ? '' : String(value);
}

/** PRNG حتمي (mulberry32) كي يتكرر اختبار الـ500 حالة بنفس النتائج. */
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

function pad(n, width) {
  return String(n).padStart(width, '0');
}

function hhmm(totalMinutes) {
  return pad(Math.floor(totalMinutes / 60), 2) + ':' + pad(totalMinutes % 60, 2);
}

/** يزيل التعليقات من مصدر JS (نصوص الأقواس التي تحتوي // لا تهمّ هنا). */
function stripComments(source) {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:\\'"`])\/\/[^\n]*/g, '$1');
}

// ══════════════════════════════════════════════════════════
// بدائل P1 (QueueCrypto / QueueBookingToken) — نفس دلالات §7.2
// ══════════════════════════════════════════════════════════

function makeQueueCrypto(counters) {
  return {
    sha256Hex: function(input) {
      counters.sha256 += 1;
      return crypto.createHash('sha256').update(String(input), 'utf8').digest('hex');
    },
    constantTimeEqual: function(a, b) {
      counters.constantTimeEqual += 1;
      const x = Buffer.from(String(a), 'utf8');
      const y = Buffer.from(String(b), 'utf8');
      return x.length === y.length && crypto.timingSafeEqual(x, y);
    }
  };
}

function makeQueueBookingToken(queueCrypto) {
  return {
    // SHA-256 لـ (slot_id, phone, calendar_event_id) بترميز JSON غير ملتبس،
    // دون status ودون أي حقل زمني؛ 24 خانة سداسية.
    compute: function(row) {
      return queueCrypto
        .sha256Hex(JSON.stringify([text(row.slot_id), text(row.phone), text(row.calendar_event_id)]))
        .substring(0, 24);
    }
  };
}

// ══════════════════════════════════════════════════════════
// تجهيزات الصفوف
// ══════════════════════════════════════════════════════════

let anonymousSlotSeq = 0;

/** صف Availability كامل الأعمدة (الأسماء الفعلية للورقة). */
function makeRow(overrides) {
  anonymousSlotSeq += 1;
  const row = {
    slot_id: 'SLT_ANON_' + pad(anonymousSlotSeq, 5),
    date: '2026-09-04',
    time: '16:00',
    sort_key: DAY + '1600',
    status: 'FREE',
    is_available: true,
    patient_name: '',
    phone: '',
    calendar_event_id: '',
    Reminder_sent: '',
    whatsapp_message_id: '',
    reserved_until: '',
    reserved_until_unix: ''
  };
  return Object.assign(row, overrides || {});
}

/** صف في وقت محدد من يوم محدد (الافتراضي DAY). */
function slotRow(time, status, overrides, day) {
  const d = day || DAY;
  return makeRow(Object.assign({
    date: d.substring(0, 4) + '-' + d.substring(4, 6) + '-' + d.substring(6, 8),
    time: time,
    sort_key: d + time.replace(':', ''),
    status: status
  }, overrides || {}));
}

function person(n) {
  const code = pad(n, 3);
  return {
    patient_name: 'مراجع ' + n,
    phone: '9647700000' + code,
    calendar_event_id: 'EVT_' + code
  };
}

function auditRow(overrides) {
  return Object.assign({
    operator_id: 'queue:sec1',
    calendar_event_id: 'EVT',
    calendar_id: '',
    slot_id: 'SLT_X',
    decision: 'MARK_COMPLETED',
    from_status: 'CONFIRMED',
    to_status: 'COMPLETED',
    outcome: 'APPLIED',
    error_code: '',
    timestamp: new Date(NOW_MS - 60000)
  }, overrides || {});
}

/**
 * يوم عيادة بحالات حدّية (ترتيب الصفوف في الورقة عشوائي عمدًا):
 * إعدادات الأساس: work_start=16:00، مدة 15 دقيقة، والآن 16:30.
 */
function edgeDayRows() {
  const ownerOfB1 = person(2);
  return [
    slotRow('17:30', 'CONFIRMED', Object.assign(person(8), { slot_id: 'SLT_B7', calendar_event_id: '' })),
    slotRow('16:15', 'COMPLETED', Object.assign(person(3), { slot_id: 'SLT_B2' })),
    slotRow('18:00', 'FREE', { slot_id: 'SLT_F1' }),
    slotRow('16:45', 'CONFIRMED', {
      slot_id: 'SLT_B4', patient_name: 'مراجع 5', phone: ownerOfB1.phone, calendar_event_id: 'EVT_005'
    }),
    slotRow('16:00', 'CONFIRMED', Object.assign(ownerOfB1, { slot_id: 'SLT_B1' })),
    slotRow('15:30', 'CONFIRMED', Object.assign(person(1), { slot_id: 'SLT_A1' })),
    slotRow('17:15', 'RESERVED', Object.assign(person(7), {
      slot_id: 'SLT_B6', calendar_event_id: '', reserved_until_unix: NOW_MS - 1000
    })),
    slotRow('16:30', 'NO_SHOW', Object.assign(person(4), { slot_id: 'SLT_B3' })),
    slotRow('18:15', 'EXPIRED', { slot_id: 'SLT_F2' }),
    slotRow('17:00', 'RESERVED', Object.assign(person(6), {
      slot_id: 'SLT_B5', calendar_event_id: '', reserved_until_unix: NOW_MS + 60000
    })),
    slotRow('17:45', 'COMPLETED', Object.assign(person(9), { slot_id: 'SLT_B8' })),
    slotRow('18:30', 'CANCELLED', { slot_id: 'SLT_F3' }),
    slotRow('16:00', 'CONFIRMED', Object.assign(person(10), { slot_id: 'SLT_N1' }), NEXT_DAY),
    slotRow('16:00', 'COMPLETED', Object.assign(person(11), { slot_id: 'SLT_P1' }), PREV_DAY)
  ];
}

const EDGE_ORDER = ['SLT_A1', 'SLT_B1', 'SLT_B2', 'SLT_B3', 'SLT_B4', 'SLT_B5', 'SLT_B6', 'SLT_B7', 'SLT_B8'];

function edgeAuditRows() {
  return [
    auditRow({ slot_id: 'SLT_B2', timestamp: new Date(NOW_MS - 600000) }),
    auditRow({ slot_id: 'SLT_B8', timestamp: new Date(NOW_MS - 120000) }),
    // ضجيج يجب ألا يُحسب آخر حاضر:
    auditRow({ slot_id: 'SLT_B2', outcome: 'ALREADY_APPLIED', timestamp: new Date(NOW_MS - 60000) }),
    auditRow({ slot_id: 'SLT_B3', to_status: 'NO_SHOW', decision: 'MARK_NO_SHOW', timestamp: new Date(NOW_MS - 30000) }),
    auditRow({ slot_id: 'SLT_P1', timestamp: new Date(NOW_MS - 10000) }),
    auditRow({ slot_id: 'SLT_B1', outcome: 'REJECTED_INVALID_TRANSITION', timestamp: new Date(NOW_MS - 5000) })
  ];
}

// ══════════════════════════════════════════════════════════
// عالم الاختبار: vm + بدائل التخزين + مراقبات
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
    nowMs: opts.nowMs !== undefined ? opts.nowMs : NOW_MS,
    clockCalls: 0,
    reads: { Availability: 0, Settings: 0, ATTENDANCE_AUDIT: 0, find: 0, headers: 0 },
    writes: [],
    forbidden: [],
    consoleCalls: 0,
    failRead: {},
    failFind: false,
    failHeaders: {},
    cryptoCounters: { sha256: 0, constantTimeEqual: 0 },
    sheets: {
      Availability: { headers: AVAILABILITY_HEADERS.slice(), rows: [] },
      Settings: { headers: Object.keys(DEFAULT_SETTINGS), rows: [clone(DEFAULT_SETTINGS)] },
      ATTENDANCE_AUDIT: { headers: AUDIT_HEADERS.slice(), rows: [] }
    }
  };

  function numbered(sheetName) {
    return state.sheets[sheetName].rows.map(function(row, index) {
      return Object.assign({}, row, { _rowNumber: index + 2 });
    });
  }

  function countRead(sheetName) {
    if (state.reads[sheetName] !== undefined) state.reads[sheetName] += 1;
    if (state.failRead[sheetName]) throw new Error('SIMULATED_READ_FAILURE: ' + sheetName);
  }

  // مراقب القراءة فقط: ما ليس في القائمة أدناه (كل الكتابات وأي واجهة غير معروفة)
  // يُسجَّل في state.writes ثم يرمي.
  const readApi = {
    getAllRows: function(sheetName) {
      countRead(sheetName);
      return numbered(sheetName);
    },
    queryRows: function(sheetName, predicate) {
      countRead(sheetName);
      return numbered(sheetName).filter(predicate);
    },
    findRowByColumn: function(sheetName, columnName, value) {
      state.reads.find += 1;
      if (state.failFind || state.failRead[sheetName]) {
        throw new Error('SIMULATED_READ_FAILURE: ' + sheetName);
      }
      const rows = numbered(sheetName);
      for (let i = 0; i < rows.length; i++) {
        if (String(rows[i][columnName]) === String(value)) return rows[i];
      }
      return null;
    },
    getHeaders: function(sheetName) {
      state.reads.headers += 1;
      if (state.failHeaders[sheetName] || !state.sheets[sheetName]) {
        throw new Error('SHEET_NOT_FOUND: ' + sheetName);
      }
      return state.sheets[sheetName].headers.slice();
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

  const queueCrypto = makeQueueCrypto(state.cryptoCounters);
  const sandbox = {
    GoogleSheets: googleSheets,
    Clock: {
      now: function() {
        state.clockCalls += 1;
        return new Date(state.nowMs);
      }
    },
    QueueCrypto: queueCrypto,
    QueueBookingToken: makeQueueBookingToken(queueCrypto),
    console: {
      log: function() { state.consoleCalls += 1; },
      info: function() { state.consoleCalls += 1; },
      warn: function() { state.consoleCalls += 1; },
      error: function() { state.consoleCalls += 1; }
    }
  };
  TRIPWIRES.forEach(function(name) { sandbox[name] = makeTripwire(name, state); });

  vm.createContext(sandbox);
  REAL_FILES.forEach(function(entry) {
    const source = fs.readFileSync(path.join(ROOT, entry[0]), 'utf8');
    vm.runInContext(source + '\n;this.' + entry[1] + ' = ' + entry[1] + ';', sandbox, { filename: entry[0] });
  });

  const world = {
    sb: sandbox,
    state: state,
    board: sandbox.QueueBoardService,
    setAvailability: function(rows) { state.sheets.Availability.rows = rows.map(clone); return world; },
    setSettings: function(row) { state.sheets.Settings.rows = row ? [clone(row)] : []; return world; },
    setAudit: function(rows) { state.sheets.ATTENDANCE_AUDIT.rows = rows.map(clone); return world; },
    resetCounters: function() {
      Object.keys(state.reads).forEach(function(key) { state.reads[key] = 0; });
      state.clockCalls = 0;
      state.cryptoCounters.sha256 = 0;
      state.cryptoCounters.constantTimeEqual = 0;
      return world;
    },
    /** النتيجة كما أعادتها الخدمة (كائنات عالم vm). */
    raw: function(request) { return sandbox.QueueBoardService.getBoard(request); },
    /** النتيجة ككائنات عادية للمقارنة العميقة. */
    get: function(request) { return plain(sandbox.QueueBoardService.getBoard(request)); }
  };
  return world;
}

/** عالم جاهز: يوم الحالات الحدّية + إعدادات افتراضية + سجل تدقيق. */
function edgeWorld(options) {
  return createWorld(options)
    .setAvailability(edgeDayRows())
    .setAudit(edgeAuditRows());
}

function entryOf(data, slotId) {
  const found = data.entries.filter(function(entry) { return entry.slotId === slotId; });
  assert.strictEqual(found.length, 1, 'entry ' + slotId + ' must appear exactly once');
  return found[0];
}

function assertNoSideEffects(world, label) {
  assert.deepStrictEqual(world.state.writes, [], (label || '') + ' attempted a storage write: ' + world.state.writes.join(','));
  assert.deepStrictEqual(world.state.forbidden, [], (label || '') + ' touched a forbidden service: ' + world.state.forbidden.join(','));
  assert.strictEqual(world.state.consoleCalls, 0, (label || '') + ' wrote to the console');
}

const ENTRY_KEYS = ['slotId', 'busNumber', 'patientName', 'phoneMasked', 'status', 'bookingState', 'attendanceState', 'bk', 'flags'];
const FLAG_KEYS = ['hasCalendarEvent', 'reservedStale', 'busUnavailable', 'duplicatePhone'];
const STATS_KEYS = ['total', 'awaiting', 'present', 'noShow', 'incomplete', 'lastPresent'];

/** مدقق شكل محلي (يقابل assertQueueEntry/assertBoard المشتركين في P0). */
function assertEntryShape(entry) {
  assert.deepStrictEqual(Object.keys(entry), ENTRY_KEYS, 'QueueEntry keys/order');
  assert.deepStrictEqual(Object.keys(entry.flags), FLAG_KEYS, 'QueueEntry.flags keys/order');
  assert.strictEqual(typeof entry.slotId, 'string');
  assert.ok(entry.busNumber === null || (typeof entry.busNumber === 'number' && entry.busNumber >= 1), 'busNumber');
  assert.strictEqual(typeof entry.patientName, 'string');
  assert.strictEqual(typeof entry.phoneMasked, 'string');
  assert.ok(['RESERVED', 'CONFIRMED', 'COMPLETED', 'NO_SHOW'].indexOf(entry.status) !== -1, 'status ' + entry.status);
  assert.ok(['PENDING', 'BOOKED'].indexOf(entry.bookingState) !== -1);
  assert.ok(['NONE', 'AWAITING', 'PRESENT', 'NO_SHOW'].indexOf(entry.attendanceState) !== -1);
  assert.ok(/^[0-9a-f]{24}$/.test(entry.bk), 'bk is 24 hex chars');
  FLAG_KEYS.forEach(function(key) { assert.strictEqual(typeof entry.flags[key], 'boolean', 'flag ' + key); });
  assert.strictEqual(entry.flags.busUnavailable, entry.busNumber === null, 'busUnavailable ⇔ busNumber===null');
}

/** لا قيم undefined/NaN/Date/دوال في أي موضع: الحمولة JSON خالصة. */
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
    kind === '[object String]' || kind === '[object Boolean]' ||
    (kind === '[object Number]' && isFinite(value)),
    'non-JSON value at ' + where + ' (' + kind + ')'
  );
}

// ══════════════════════════════════════════════════════════
// الاختبارات
// ══════════════════════════════════════════════════════════

function shuffled(rows, seed) {
  const rng = makeRng(seed);
  const copy = rows.slice();
  for (let i = copy.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    const tmp = copy[i]; copy[i] = copy[j]; copy[j] = tmp;
  }
  return copy;
}


test('QM-11D — نافذة الأيام محدودة ±30 يومًا وتُرفض خارجها قبل قراءة Availability', function() {
  const world = edgeWorld();
  ['20260804', '20261005'].forEach(function(dayKey) {
    world.resetCounters();
    const result = world.get({ dayKey: dayKey });
    assert.strictEqual(result.ok, false, dayKey + ' must be outside the allowed window');
    assert.strictEqual(result.error.code, 'QUEUE_DAY_OUT_OF_RANGE');
    assert.strictEqual(world.state.reads.Availability, 0);
  });
  const prev = world.get({ dayKey: PREV_DAY });
  assert.strictEqual(prev.data.readOnly, true);
  assert.strictEqual(prev.data.todayDayKey, DAY);
  assert.ok(prev.data.entries.every(function(entry) { return entry.busNumber === null; }), 'non-current days must not reuse current Settings for bus numbers');
  assert.ok(prev.data.degraded.indexOf('BUS_SETTINGS_NOT_APPLICABLE') >= 0);
  assert.strictEqual(world.state.reads.Settings, 0, 'non-current board must not read current-day Settings');
  assert.notStrictEqual(world.get({ dayKey: DAY }).data.boardVersion, prev.data.boardVersion, 'board version must be scoped to dayKey');
});

// ── QM-01: اختيار يوم العيادة وترتيب الباص ────────────────────────────

test('QM-01 — يعيد صفوف يوم العيادة وحدها بالحالات الأربع مرتبة بـ sort_key أيًا كان ترتيب الورقة', function() {
  const world = edgeWorld();
  const base = world.get({ dayKey: DAY });
  assert.strictEqual(base.ok, true);
  assert.strictEqual(base.data.dayKey, DAY);
  assert.strictEqual(base.data.todayDayKey, DAY);
  assert.strictEqual(base.data.readOnly, false);
  assert.deepStrictEqual(base.data.entries.map(function(e) { return e.slotId; }), EDGE_ORDER);

  [edgeDayRows().reverse(), shuffled(edgeDayRows(), 11), shuffled(edgeDayRows(), 97)].forEach(function(rows) {
    world.setAvailability(rows);
    const again = world.get({ dayKey: DAY });
    assert.deepStrictEqual(
      again.data.entries.map(function(e) { return e.slotId; }), EDGE_ORDER,
      'the board order must not depend on the physical sheet order'
    );
  });
});

test('QM-01 — الأيام الأخرى والحالات غير اللوحة (FREE/EXPIRED/CANCELLED) مستبعدة، ولكل يوم لوحته', function() {
  const world = edgeWorld();
  const today = world.get({ dayKey: DAY }).data.entries.map(function(e) { return e.slotId; });
  ['SLT_F1', 'SLT_F2', 'SLT_F3', 'SLT_N1', 'SLT_P1'].forEach(function(id) {
    assert.strictEqual(today.indexOf(id), -1, id + ' must not be on the ' + DAY + ' board');
  });
  assert.deepStrictEqual(world.get({ dayKey: NEXT_DAY }).data.entries.map(function(e) { return e.slotId; }), ['SLT_N1']);
  assert.deepStrictEqual(world.get({ dayKey: PREV_DAY }).data.entries.map(function(e) { return e.slotId; }), ['SLT_P1']);
  const emptyPast = world.get({ dayKey: '20260902' });
  assert.strictEqual(emptyPast.ok, true);
  assert.deepStrictEqual(emptyPast.data.entries, []);
  assert.strictEqual(emptyPast.data.readOnly, true);
});

test('QM-01 — الافتراضي يوم العيادة الحالي من Clock (إزاحة UTC+3 عند منتصف الليل)', function() {
  const world = edgeWorld();
  const cases = [
    ['2026-09-04T13:30:00.000Z', DAY],            // 16:30 محلي
    ['2026-09-03T21:30:00.000Z', DAY],            // 00:30 محلي من 09-04 (ما زال 09-03 بتوقيت UTC)
    ['2026-09-04T20:59:59.000Z', DAY],            // 23:59:59 محلي
    ['2026-09-04T21:00:00.000Z', NEXT_DAY]        // 00:00 محلي من 09-05
  ];
  cases.forEach(function(pair) {
    world.state.nowMs = Date.parse(pair[0]);
    [undefined, null, ''].forEach(function(absent) {
      const result = world.get({ dayKey: absent });
      assert.strictEqual(result.ok, true);
      assert.strictEqual(result.data.dayKey, pair[1], pair[0] + ' → clinic day');
    });
    assert.strictEqual(world.get().data.dayKey, pair[1], 'no request object at all');
  });
});

test('QM-01 — dayKey غير صالح يعيد QUEUE_DAY_INVALID قبل أي قراءة تخزين', function() {
  const world = edgeWorld();
  const invalid = ['abc', '2026-09-04', '2026090', '202609045', '20261301', '20260230', '20260431', '20260900', 20260904, 0, false, true, {}, []];
  invalid.forEach(function(value) {
    world.resetCounters();
    const result = world.get({ dayKey: value });
    assert.strictEqual(result.ok, false, 'dayKey ' + JSON.stringify(value) + ' must be rejected');
    assert.strictEqual(result.error.code, 'QUEUE_DAY_INVALID');
    assert.strictEqual(world.state.reads.Availability, 0, 'no storage read for an invalid day');
  });
  const leap = world.get({ dayKey: '20240229' });
  assert.strictEqual(leap.ok, false, 'a valid leap day outside the access window is rejected by policy, not date parsing');
  assert.strictEqual(leap.error.code, 'QUEUE_DAY_OUT_OF_RANGE');
  assert.strictEqual(world.state.reads.Availability, 0);
  assertNoSideEffects(world, 'dayKey validation');
});

test('QM-01 — sort_key المقروء رقمًا (تحويل الورقة) يُختار ويُرتَّب ويُحسب باصه كالنص', function() {
  const textWorld = edgeWorld();
  const numericWorld = createWorld().setAudit(edgeAuditRows()).setAvailability(edgeDayRows().map(function(row) {
    return Object.assign({}, row, { sort_key: Number(row.sort_key) });
  }));
  assert.deepStrictEqual(numericWorld.get({ dayKey: DAY }).data.entries, textWorld.get({ dayKey: DAY }).data.entries);
});

test('QM-01 — تعادل sort_key يُكسر بـ slot_id؛ الصف ذو الوقت المشوه يمنع عرض لوحة تبدو صالحة', function() {
  const rows = [
    slotRow('16:00', 'CONFIRMED', Object.assign(person(1), { slot_id: 'SLT_Z' })),
    slotRow('16:00', 'CONFIRMED', Object.assign(person(2), { slot_id: 'SLT_A' })),
    makeRow(Object.assign(person(3), { slot_id: 'SLT_BAD', status: 'CONFIRMED', sort_key: DAY + 'abcd' })),
    slotRow('16:15', 'CONFIRMED', Object.assign(person(4), { slot_id: 'SLT_M' }))
  ];
  const result = createWorld().setAvailability(rows).get({ dayKey: DAY });
  assert.strictEqual(result.ok, false);
  assert.strictEqual(result.error.code, 'QUEUE_ENTRY_ROW_INVALID');
  assert.deepStrictEqual(result.error.details, { reason: 'BOARD_ROW_INVALID' });
});

test('QM-01b — صفوف الهوية المشوهة والحالة المجهولة وتكرار slot_id تفشل مغلقاً', function() {
  const valid = function(id) {
    return slotRow('16:00', 'CONFIRMED', Object.assign(person(1), { slot_id: id }));
  };
  const cases = [
    { name: 'missing slot_id', rows: [valid('')] },
    { name: 'missing phone identity', rows: [Object.assign(valid('SLT_PHONE'), { phone: '' })] },
    { name: 'unknown state on clinic day', rows: [Object.assign(valid('SLT_UNKNOWN'), { status: 'IN_PROGRESS' })] },
    { name: 'duplicate slot identity', rows: [valid('SLT_DUP'), valid('SLT_DUP')] }
  ];
  cases.forEach(function(c) {
    const result = createWorld().setAvailability(c.rows).get({ dayKey: DAY });
    assert.strictEqual(result.ok, false, c.name);
    assert.strictEqual(result.error.code, 'QUEUE_ENTRY_ROW_INVALID', c.name);
    assert.strictEqual(JSON.stringify(result).indexOf('9647700000001'), -1, c.name + ': no phone in failure');
  });
});

// ── QM-02: الاشتقاق والشكل ───────────────────────────────────────────

test('QM-02 — اشتقاق bookingState/attendanceState من الحالة وحدها، دون أي حالة جديدة', function() {
  const expected = {
    RESERVED: ['PENDING', 'NONE'],
    CONFIRMED: ['BOOKED', 'AWAITING'],
    COMPLETED: ['BOOKED', 'PRESENT'],
    NO_SHOW: ['BOOKED', 'NO_SHOW']
  };
  const data = edgeWorld().get({ dayKey: DAY }).data;
  const seen = {};
  data.entries.forEach(function(entry) {
    assert.ok(expected[entry.status], 'only existing statuses appear: ' + entry.status);
    assert.strictEqual(entry.bookingState, expected[entry.status][0], entry.slotId + ' bookingState');
    assert.strictEqual(entry.attendanceState, expected[entry.status][1], entry.slotId + ' attendanceState');
    seen[entry.status] = true;
  });
  assert.deepStrictEqual(Object.keys(seen).sort(), ['COMPLETED', 'CONFIRMED', 'NO_SHOW', 'RESERVED']);
});

test('QM-02 — شكل QueueEntry حرفي (المفاتيح والعلامات بالترتيب) ولا يتسرب حقل داخلي من الصف', function() {
  const world = edgeWorld();
  const result = world.get({ dayKey: DAY });
  assert.deepStrictEqual(Object.keys(result.data), ['dayKey', 'todayDayKey', 'readOnly', 'generatedAtMs', 'boardVersion', 'entries', 'stats', 'degraded']);
  assert.deepStrictEqual(Object.keys(result.data.stats), STATS_KEYS);
  result.data.entries.forEach(assertEntryShape);
  assertPlainJsonData(world.raw({ dayKey: DAY }).data, 'data');

  const serialized = JSON.stringify(result);
  ['_rowNumber', 'calendar_event_id', 'reserved_until', 'EVT_', 'whatsapp_message_id', 'Reminder_sent', 'is_available']
    .forEach(function(leak) {
      assert.strictEqual(serialized.indexOf(leak), -1, 'payload must not leak "' + leak + '"');
    });
  assert.strictEqual(result.data.generatedAtMs, NOW_MS);
  assert.strictEqual(result.error, null);
});

// ── QM-03: الإحصائيات ────────────────────────────────────────────────

test('QM-03 — يوم فارغ: أصفار وlastPresent=null وentries=[] ولا قراءة للتدقيق', function() {
  const world = createWorld().setAvailability([
    slotRow('16:00', 'FREE'), slotRow('16:15', 'EXPIRED'),
    slotRow('16:00', 'CONFIRMED', person(1), NEXT_DAY)
  ]);
  const result = world.get({ dayKey: DAY });
  assert.strictEqual(result.ok, true);
  assert.deepStrictEqual(result.data.entries, []);
  assert.deepStrictEqual(result.data.stats, { total: 0, awaiting: 0, present: 0, noShow: 0, incomplete: 0, lastPresent: null });
  assert.deepStrictEqual(result.data.degraded, []);
  assert.strictEqual(world.state.reads.ATTENDANCE_AUDIT, 0, 'no present rows ⇒ no audit read');
  assert.strictEqual(world.state.reads.headers, 0);
});

test('QM-03 — يوم عادي: الإجمالي = CONFIRMED + COMPLETED + NO_SHOW ولا يشمل RESERVED', function() {
  const rows = [
    slotRow('16:00', 'CONFIRMED', Object.assign(person(1), { slot_id: 'SLT_1' })),
    slotRow('16:15', 'CONFIRMED', Object.assign(person(2), { slot_id: 'SLT_2' })),
    slotRow('16:30', 'CONFIRMED', Object.assign(person(3), { slot_id: 'SLT_3' })),
    slotRow('16:45', 'COMPLETED', Object.assign(person(4), { slot_id: 'SLT_4' })),
    slotRow('17:00', 'COMPLETED', Object.assign(person(5), { slot_id: 'SLT_5' })),
    slotRow('17:15', 'NO_SHOW', Object.assign(person(6), { slot_id: 'SLT_6' })),
    slotRow('17:30', 'RESERVED', Object.assign(person(7), { slot_id: 'SLT_7', calendar_event_id: '', reserved_until_unix: NOW_MS + 5000 }))
  ];
  const audit = [
    auditRow({ slot_id: 'SLT_4', timestamp: new Date(NOW_MS - 300000) }),
    auditRow({ slot_id: 'SLT_5', timestamp: new Date(NOW_MS - 100000) })
  ];
  const data = createWorld().setAvailability(rows).setAudit(audit).get({ dayKey: DAY }).data;
  assert.deepStrictEqual(
    { total: data.stats.total, awaiting: data.stats.awaiting, present: data.stats.present, noShow: data.stats.noShow, incomplete: data.stats.incomplete },
    { total: 6, awaiting: 3, present: 2, noShow: 1, incomplete: 1 }
  );
  assert.deepStrictEqual(data.stats.lastPresent, { slotId: 'SLT_5', busNumber: 5, atMs: NOW_MS - 100000 });
});

test('QM-03 — يوم الحالات الحدّية: الإحصائيات وآخر حاضر', function() {
  const data = edgeWorld().get({ dayKey: DAY }).data;
  assert.deepStrictEqual(data.stats, {
    total: 7, awaiting: 4, present: 2, noShow: 1, incomplete: 2,
    lastPresent: { slotId: 'SLT_B8', busNumber: 8, atMs: NOW_MS - 120000 }
  });
  assert.deepStrictEqual(data.degraded, []);
});

test('QM-03 — lastPresent: أحدث APPLIED/COMPLETED لموعد COMPLETED من اليوم (طوابع Date/نص/رقم، والتعادل بترتيب الإلحاق)', function() {
  const world = edgeWorld();

  // طابع نصي ISO أحدث من طابع Date: الأحدث هو B2.
  world.setAudit([
    auditRow({ slot_id: 'SLT_B8', timestamp: new Date(NOW_MS - 120000) }),
    auditRow({ slot_id: 'SLT_B2', timestamp: new Date(NOW_MS - 60000).toISOString() })
  ]);
  assert.strictEqual(world.get({ dayKey: DAY }).data.stats.lastPresent.slotId, 'SLT_B2');

  // طابع رقمي (epoch ms).
  world.setAudit([
    auditRow({ slot_id: 'SLT_B2', timestamp: NOW_MS - 50000 }),
    auditRow({ slot_id: 'SLT_B8', timestamp: NOW_MS - 90000 })
  ]);
  assert.deepStrictEqual(world.get({ dayKey: DAY }).data.stats.lastPresent, { slotId: 'SLT_B2', busNumber: 2, atMs: NOW_MS - 50000 });

  // تعادل الطابع الزمني نفسه: الصف الملحَق لاحقًا في الورقة يفوز.
  const tie = new Date(NOW_MS - 40000);
  world.setAudit([auditRow({ slot_id: 'SLT_B2', timestamp: tie }), auditRow({ slot_id: 'SLT_B8', timestamp: tie })]);
  assert.strictEqual(world.get({ dayKey: DAY }).data.stats.lastPresent.slotId, 'SLT_B8');
  world.setAudit([auditRow({ slot_id: 'SLT_B8', timestamp: tie }), auditRow({ slot_id: 'SLT_B2', timestamp: tie })]);
  assert.strictEqual(world.get({ dayKey: DAY }).data.stats.lastPresent.slotId, 'SLT_B2');

  // لا صف APPLIED/COMPLETED مطابق ⇒ null بلا تدهور (التدقيق مقروء لكنه لا يحوي ما يلزم).
  world.setAudit([auditRow({ slot_id: 'SLT_B2', outcome: 'ALREADY_APPLIED' }), auditRow({ slot_id: 'SLT_B3', to_status: 'NO_SHOW' })]);
  const none = world.get({ dayKey: DAY }).data;
  assert.strictEqual(none.stats.lastPresent, null);
  assert.deepStrictEqual(none.degraded, []);
});

test('QM-03 — مفردة APPLIED في الخدمة هي مفردة التدقيق المجمّدة نفسها في AttendanceService', function() {
  const sandbox = vm.createContext({});
  const source = fs.readFileSync(path.join(ROOT, 'Application/AttendanceService.js'), 'utf8');
  vm.runInContext(source + '\n;this.AttendanceService = AttendanceService;', sandbox, { filename: 'AttendanceService.js' });
  const world = createWorld();
  assert.strictEqual(world.board.AUDIT_OUTCOME_APPLIED, sandbox.AttendanceService._AUDIT_OUTCOMES.APPLIED);
});

// ── QM-04: الحساب الجماعي للباص وعدّ قراءات Settings ──────────────────

/** Date بتوقيت العيادة: UTC+3، فيُعاد h:m محليًا عند تنسيقه. */
function clinicDate(hour, minute) {
  return new Date(Date.UTC(2026, 8, 4, hour - 3, minute));
}

function normalizeBusResult(result) {
  return {
    ok: result.ok,
    busNumber: result.ok ? result.data.busNumber : null,
    code: result.ok ? null : result.error.code,
    message: result.ok ? null : result.error.message
  };
}

test('QM-04 — fromSettingsSnapshot يطابق fromTime على 500 حالة عشوائية (النتيجة والرمز والرسالة)', function() {
  const world = createWorld();
  const calc = world.sb.BusNumberCalculator;
  const repo = world.sb.SettingsRepository;
  const rng = makeRng(20260904);
  const pick = function(list) { return list[Math.floor(rng() * list.length)]; };

  const workStarts = ['16:00', '08:00', '9:30', '06:45', '00:00', '23:59', '', null, undefined, 'abc', '25:61',
    clinicDate(16, 0), clinicDate(7, 30)];
  const durations = [5, 10, 15, 20, 30, 45, 60, 7, 12.5, '15', 0, -5, '', 'x', null, undefined];
  const invalidTimes = ['25:99', 'abc', '16:00:00', '', null, undefined, 0, 12345, 'ab:cd', '16-00', {}, []];

  let okCount = 0;
  let failCount = 0;
  const failureCodes = {};

  for (let i = 0; i < 500; i++) {
    const settingsRow = { work_end: '20:00' };
    const workStart = pick(workStarts);
    const duration = pick(durations);
    if (workStart !== undefined) settingsRow.work_start = workStart;
    if (duration !== undefined) settingsRow['Slot Duration (min)'] = duration;
    world.state.sheets.Settings.rows = [settingsRow];   // بلا JSON حتى تبقى قيم Date كما هي

    const kind = rng();
    let timeValue;
    if (kind < 0.4) {
      timeValue = clinicDate(Math.floor(rng() * 24), Math.floor(rng() * 60));
    } else if (kind < 0.7) {
      const h = Math.floor(rng() * 24);
      timeValue = (rng() < 0.5 ? String(h) : pad(h, 2)) + ':' + pad(Math.floor(rng() * 60), 2);
    } else {
      timeValue = pick(invalidTimes);
    }

    const expected = normalizeBusResult(calc.fromTime(timeValue));
    const snapshot = {
      workStart: settingsRow.work_start,
      slotDurationMinutes: repo.getSlotDurationInfo(settingsRow).minutes
    };
    const actual = normalizeBusResult(calc.fromSettingsSnapshot(timeValue, snapshot));

    assert.deepStrictEqual(
      actual, expected,
      'case ' + i + ': time=' + String(timeValue) + ' workStart=' + String(workStart) + ' duration=' + String(duration)
    );
    if (expected.ok) okCount += 1; else { failCount += 1; failureCodes[expected.message] = true; }
  }

  assert.ok(okCount >= 100, 'the sample must exercise many successes (got ' + okCount + ')');
  assert.ok(failCount >= 100, 'the sample must exercise many failures (got ' + failCount + ')');
  assert.ok(Object.keys(failureCodes).length >= 4, 'several distinct failure reasons are covered: ' + Object.keys(failureCodes).join(' | '));
});

test('QM-04 — fromSettingsSnapshot نقية: لا قراءة تخزين ولا استدعاء لـ fromTime/fromSlot/SettingsRepository ولا تعدّل اللقطة', function() {
  const world = createWorld();
  const calc = world.sb.BusNumberCalculator;
  const repo = world.sb.SettingsRepository;
  let touched = 0;

  ['fromTime', 'fromSlot'].forEach(function(name) {
    const original = calc[name];
    calc[name] = function() { touched += 1; return original.apply(calc, arguments); };
  });
  ['getAll', 'getSettingsResult', 'getSlotDurationMinutes', 'get', 'getSlotDurationInfo'].forEach(function(name) {
    const original = repo[name];
    repo[name] = function() { touched += 1; return original.apply(repo, arguments); };
  });

  const snapshot = Object.freeze({ workStart: '16:00', slotDurationMinutes: 15 });
  world.resetCounters();

  assert.deepStrictEqual(plain(calc.fromSettingsSnapshot(clinicDate(16, 0), snapshot).data), { busNumber: 1 });
  assert.deepStrictEqual(plain(calc.fromSettingsSnapshot('17:45', snapshot).data), { busNumber: 8 });
  assert.deepStrictEqual(
    normalizeBusResult(calc.fromSettingsSnapshot('15:59', snapshot)),
    { ok: false, busNumber: null, code: 'BUS_CALC_ERROR', message: 'Slot time is before work start' }
  );
  assert.strictEqual(calc.fromSettingsSnapshot('16:00', null).error.message, 'Missing work_start or slot duration in Settings');
  assert.strictEqual(calc.fromSettingsSnapshot('16:00', undefined).error.message, 'Missing work_start or slot duration in Settings');
  assert.strictEqual(calc.fromSettingsSnapshot(null, snapshot).error.message, 'No time value provided');

  const detached = calc.fromSettingsSnapshot;   // لا اعتماد على this
  assert.strictEqual(detached('16:15', snapshot).data.busNumber, 2);

  assert.strictEqual(touched, 0, 'must not call fromTime/fromSlot/SettingsRepository');
  assert.strictEqual(world.state.reads.Settings + world.state.reads.Availability + world.state.reads.find, 0);
  assertNoSideEffects(world, 'fromSettingsSnapshot');
  assert.deepStrictEqual(snapshot, { workStart: '16:00', slotDurationMinutes: 15 });
});

test('QM-04 — باص كل صف = fromSlot لنفس الصف، بقراءة Settings واحدة (≤3) وقراءة Availability واحدة وبلا fromSlot/fromTime', function() {
  const rows = [];
  for (let i = 0; i < 120; i++) {
    rows.push(slotRow(hhmm(360 + 5 * i), 'CONFIRMED', Object.assign(person(i + 1), { slot_id: 'SLT_R' + pad(i, 3) })));
    rows.push(slotRow(hhmm(360 + 5 * i), 'FREE', { slot_id: 'SLT_FREE' + pad(i, 3) }, PREV_DAY));
  }
  const world = createWorld()
    .setAvailability(rows)
    .setSettings({ work_start: '06:00', work_end: '16:00', 'Slot Duration (min)': 5 });
  const calc = world.sb.BusNumberCalculator;

  // القيم المرجعية من fromSlot الأصلية قبل تركيب المراقبات.
  const expected = {};
  rows.forEach(function(row) {
    const res = calc.fromSlot(row);
    expected[row.slot_id] = res.ok ? res.data.busNumber : null;
  });

  let forbiddenCalls = 0;
  ['fromTime', 'fromSlot'].forEach(function(name) {
    const original = calc[name];
    calc[name] = function() { forbiddenCalls += 1; return original.apply(calc, arguments); };
  });

  world.resetCounters();
  const data = world.get({ dayKey: DAY }).data;

  assert.strictEqual(data.entries.length, 120);
  data.entries.forEach(function(entry, index) {
    assert.strictEqual(entry.busNumber, expected[entry.slotId], entry.slotId + ' vs fromSlot');
    assert.strictEqual(entry.busNumber, index + 1);
  });
  assert.strictEqual(world.state.reads.Settings, 1, 'exactly one Settings read per load');
  assert.ok(world.state.reads.Settings <= 3, 'contract ceiling: ≤3 Settings reads');
  assert.strictEqual(world.state.reads.Availability, 1, 'one Availability read');
  assert.strictEqual(forbiddenCalls, 0, 'per-row fromSlot/fromTime (F-13) is not used');
  assertNoSideEffects(world, 'board load');
});

test('QM-04 — لوحة الحالات الحدّية: كل باص يطابق fromSlot (A1 قبل بداية الدوام يفشل في الاثنين)', function() {
  const world = edgeWorld();
  const calc = world.sb.BusNumberCalculator;
  const rows = edgeDayRows();
  const data = world.get({ dayKey: DAY }).data;
  data.entries.forEach(function(entry) {
    const row = rows.filter(function(r) { return r.slot_id === entry.slotId; })[0];
    const res = calc.fromSlot(row);
    assert.strictEqual(entry.busNumber, res.ok ? res.data.busNumber : null, entry.slotId);
  });
  assert.strictEqual(entryOf(data, 'SLT_A1').busNumber, null);
  assert.deepStrictEqual(data.entries.map(function(e) { return e.busNumber; }), [null, 1, 2, 3, 4, 5, 6, 7, 8]);
});

// ── QM-05: فشل المصدر لا يعطي لوحة فارغة ──────────────────────────────

test('QM-05 — فشل قراءة Availability يعيد QUEUE_BOARD_READ_FAILED ولا لوحة فارغة أبدًا (ولا unchanged)', function() {
  const world = edgeWorld();
  const healthy = world.get({ dayKey: DAY });

  world.state.failRead.Availability = true;
  world.resetCounters();
  [{ dayKey: DAY }, { dayKey: DAY, sinceVersion: healthy.data.boardVersion }, {}].forEach(function(request) {
    const result = world.get(request);
    assert.strictEqual(result.ok, false);
    assert.strictEqual(result.error.code, 'QUEUE_BOARD_READ_FAILED');
    assert.strictEqual(result.data, null, 'no partial or empty board accompanies the failure');
    assert.deepStrictEqual(Object.keys(result.error.details.cause), ['code', 'message'], 'cause carries no stack trace');
  });
  assert.strictEqual(world.state.reads.Settings, 0, 'stops before any later read');
  assert.strictEqual(world.state.reads.ATTENDANCE_AUDIT, 0);
  assertNoSideEffects(world, 'failed board read');
});

test('QM-05 — مصدر يعيد غير مصفوفة يُعامل فشلًا لا لوحة فارغة', function() {
  const world = edgeWorld();
  world.sb.SlotRepository.queryResult = function() { return world.sb.Result.ok(null); };
  const result = world.get({ dayKey: DAY });
  assert.strictEqual(result.ok, false);
  assert.strictEqual(result.error.code, 'QUEUE_BOARD_READ_FAILED');
});

test('QM-05 — الاستثناء غير المتوقع داخل الخدمة يتحول إلى Result.fail ولا يرمي', function() {
  const world = edgeWorld();
  world.sb.QueueCrypto.sha256Hex = function() { throw new Error('boom'); };
  const result = world.get({ dayKey: DAY });
  assert.strictEqual(result.ok, false);
  assert.strictEqual(result.error.code, 'QUEUE_BOARD_UNEXPECTED_ERROR');
  assert.strictEqual(result.error.details.message, 'boom');

  const brokenClock = edgeWorld();
  brokenClock.sb.Clock.now = function() { return null; };
  assert.strictEqual(brokenClock.get({ dayKey: DAY }).error.code, 'QUEUE_BOARD_UNEXPECTED_ERROR');
});

// ── QM-06: التدهور الموضعي دون إسقاط اللوحة ───────────────────────────

test('QM-06 — فشل قراءة Settings: اللوحة كاملة وكل الباصات null مع BUS_SETTINGS_UNAVAILABLE', function() {
  const baseline = edgeWorld().get({ dayKey: DAY }).data;
  const failing = [
    function(w) { w.state.failRead.Settings = true; },
    function(w) { w.setSettings(null); },
    function(w) { w.setSettings({ work_start: '', 'Slot Duration (min)': 15 }); },
    function(w) { w.setSettings({ work_start: 'abc', 'Slot Duration (min)': 15 }); },
    function(w) { w.setSettings({ 'Slot Duration (min)': 15 }); }
  ];
  failing.forEach(function(arrange, index) {
    const world = edgeWorld();
    arrange(world);
    const data = world.get({ dayKey: DAY }).data;
    assert.deepStrictEqual(data.entries.map(function(e) { return e.slotId; }), EDGE_ORDER, 'scenario ' + index + ': board intact');
    data.entries.forEach(function(entry) {
      assertEntryShape(entry);
      assert.strictEqual(entry.busNumber, null);
      assert.strictEqual(entry.flags.busUnavailable, true);
    });
    assert.deepStrictEqual(data.degraded, ['BUS_SETTINGS_UNAVAILABLE'], 'scenario ' + index);
    assert.strictEqual(data.stats.total, baseline.stats.total);
    assert.strictEqual(data.stats.lastPresent.slotId, 'SLT_B8', 'audit-derived data survives a Settings failure');
    assert.strictEqual(data.stats.lastPresent.busNumber, null);
  });
});

test('QM-06 — باص صف واحد يفشل (قبل بداية الدوام): null وbusUnavailable لذلك الصف وحده، بلا degraded', function() {
  const data = edgeWorld().get({ dayKey: DAY }).data;
  data.entries.forEach(function(entry) {
    assertEntryShape(entry);
    assert.strictEqual(entry.flags.busUnavailable, entry.slotId === 'SLT_A1', entry.slotId);
  });
  assert.deepStrictEqual(data.degraded, []);
  assert.strictEqual(data.entries.length, 9);
});

test('QM-06 — فشل قراءة التدقيق (أو غياب الورقة أو ترويسة ناقصة): lastPresent=null وAUDIT_READ_FAILED والباقي سليم', function() {
  const baseline = edgeWorld().get({ dayKey: DAY }).data;
  const scenarios = [
    function(w) { w.state.failRead.ATTENDANCE_AUDIT = true; },
    function(w) { w.state.failHeaders.ATTENDANCE_AUDIT = true; },
    function(w) { w.state.sheets.ATTENDANCE_AUDIT.headers = AUDIT_HEADERS.filter(function(h) { return h !== 'timestamp'; }); }
  ];
  scenarios.forEach(function(arrange, index) {
    const world = edgeWorld();
    arrange(world);
    const data = world.get({ dayKey: DAY }).data;
    assert.deepStrictEqual(data.entries, baseline.entries, 'scenario ' + index + ': entries untouched');
    assert.strictEqual(data.stats.lastPresent, null);
    assert.deepStrictEqual(data.degraded, ['AUDIT_READ_FAILED']);
    assert.strictEqual(data.stats.total, baseline.stats.total);
    assert.strictEqual(data.stats.present, baseline.stats.present);
  });
});

test('QM-06 — طابع زمني غير صالح لمرشح آخر حاضر يمنع الجزم فيُعاد null مع تدهور؛ وغير المرشح لا يؤثر', function() {
  const world = edgeWorld();

  world.setAudit([
    auditRow({ slot_id: 'SLT_B2', timestamp: new Date(NOW_MS - 600000) }),
    auditRow({ slot_id: 'SLT_B8', timestamp: 'not-a-date' })
  ]);
  let data = world.get({ dayKey: DAY }).data;
  assert.strictEqual(data.stats.lastPresent, null);
  assert.deepStrictEqual(data.degraded, ['AUDIT_READ_FAILED']);

  world.setAudit([
    auditRow({ slot_id: 'SLT_B8', timestamp: new Date(NOW_MS - 120000) }),
    auditRow({ slot_id: 'SLT_B2', outcome: 'ALREADY_APPLIED', timestamp: 'garbage' }),
    auditRow({ slot_id: 'SLT_B3', to_status: 'NO_SHOW', timestamp: null }),
    auditRow({ slot_id: 'SLT_P1', timestamp: '' })
  ]);
  data = world.get({ dayKey: DAY }).data;
  assert.strictEqual(data.stats.lastPresent.slotId, 'SLT_B8');
  assert.deepStrictEqual(data.degraded, []);
});

test('QM-06 — Settings والتدقيق معًا يفشلان: العلامتان بالترتيب واللوحة سليمة', function() {
  const world = edgeWorld();
  world.state.failRead.Settings = true;
  world.state.failRead.ATTENDANCE_AUDIT = true;
  const data = world.get({ dayKey: DAY }).data;
  assert.deepStrictEqual(data.degraded, ['BUS_SETTINGS_UNAVAILABLE', 'AUDIT_READ_FAILED']);
  assert.strictEqual(data.entries.length, 9);
  assert.strictEqual(data.stats.total, 7);
});

test('QM-06 — عيادة جديدة: لا حاضرين ولا ورقة تدقيق بعد ⇒ لا تدهور ولا قراءة للتدقيق', function() {
  const world = createWorld().setAvailability([
    slotRow('16:00', 'CONFIRMED', Object.assign(person(1), { slot_id: 'SLT_1' })),
    slotRow('16:15', 'NO_SHOW', Object.assign(person(2), { slot_id: 'SLT_2' }))
  ]);
  world.state.failHeaders.ATTENDANCE_AUDIT = true;   // الورقة لم تُنشأ بعد
  const data = world.get({ dayKey: DAY }).data;
  assert.deepStrictEqual(data.degraded, []);
  assert.strictEqual(world.state.reads.headers, 0);
  assert.strictEqual(world.state.reads.ATTENDANCE_AUDIT, 0);
});

// ── QM-07 / QM-59: العلامات ───────────────────────────────────────────

test('QM-59 — hasCalendarEvent: صحيح لمعرّف حدث غير فارغ، وخطأ للفارغ وnull والمسافات وغياب العمود (الحجز العالق)', function() {
  const edge = edgeWorld().get({ dayKey: DAY }).data;
  assert.strictEqual(entryOf(edge, 'SLT_B7').flags.hasCalendarEvent, false, 'CONFIRMED بلا حدث = حجز عالق');
  ['SLT_A1', 'SLT_B1', 'SLT_B2', 'SLT_B3', 'SLT_B4', 'SLT_B8'].forEach(function(id) {
    assert.strictEqual(entryOf(edge, id).flags.hasCalendarEvent, true, id);
  });
  ['SLT_B5', 'SLT_B6'].forEach(function(id) {
    assert.strictEqual(entryOf(edge, id).flags.hasCalendarEvent, false, id + ' (RESERVED لم يُنشأ حدثه بعد)');
  });

  const variants = [
    slotRow('16:00', 'CONFIRMED', Object.assign(person(1), { slot_id: 'SLT_E1', calendar_event_id: 'EVT_X' })),
    slotRow('16:15', 'CONFIRMED', Object.assign(person(2), { slot_id: 'SLT_E2', calendar_event_id: '' })),
    slotRow('16:30', 'CONFIRMED', Object.assign(person(3), { slot_id: 'SLT_E3', calendar_event_id: '   ' })),
    slotRow('16:45', 'CONFIRMED', Object.assign(person(4), { slot_id: 'SLT_E4', calendar_event_id: null })),
    slotRow('17:00', 'CONFIRMED', Object.assign(person(5), { slot_id: 'SLT_E5', calendar_event_id: 12345 }))
  ];
  const noColumn = slotRow('17:15', 'CONFIRMED', Object.assign(person(6), { slot_id: 'SLT_E6' }));
  delete noColumn.calendar_event_id;
  variants.push(noColumn);

  const data = createWorld().setAvailability(variants).get({ dayKey: DAY }).data;
  assert.deepStrictEqual(
    data.entries.map(function(e) { return [e.slotId, e.flags.hasCalendarEvent]; }),
    [['SLT_E1', true], ['SLT_E2', false], ['SLT_E3', false], ['SLT_E4', false], ['SLT_E5', true], ['SLT_E6', false]]
  );
});

test('QM-07 — reservedStale: RESERVED أقدم من الآن فقط؛ الحدّ الدقيق ليس منتهيًا؛ مهلة غير صالحة تُعدّ منتهية (فشل ظاهر)', function() {
  const edge = edgeWorld().get({ dayKey: DAY }).data;
  assert.strictEqual(entryOf(edge, 'SLT_B5').flags.reservedStale, false, 'ضمن المهلة');
  assert.strictEqual(entryOf(edge, 'SLT_B6').flags.reservedStale, true, 'منتهٍ');
  edge.entries.filter(function(e) { return e.status !== 'RESERVED'; }).forEach(function(e) {
    assert.strictEqual(e.flags.reservedStale, false, e.slotId + ' ليس RESERVED');
  });

  const untils = [
    [NOW_MS + 1, false], [NOW_MS, false], [NOW_MS - 1, true], [String(NOW_MS + 5000), false],
    ['', true], ['abc', true], [0, true], [null, true], [-5, true]
  ];
  const rows = untils.map(function(pair, i) {
    return slotRow(hhmm(960 + i * 15), 'RESERVED', Object.assign(person(i + 1), {
      slot_id: 'SLT_U' + i, calendar_event_id: '', reserved_until_unix: pair[0]
    }));
  });
  rows.push(slotRow('19:00', 'CONFIRMED', Object.assign(person(20), { slot_id: 'SLT_OLD', reserved_until_unix: 1 })));
  const data = createWorld().setAvailability(rows).get({ dayKey: DAY }).data;
  untils.forEach(function(pair, i) {
    assert.strictEqual(entryOf(data, 'SLT_U' + i).flags.reservedStale, pair[1], 'reserved_until_unix=' + JSON.stringify(pair[0]));
  });
  assert.strictEqual(entryOf(data, 'SLT_OLD').flags.reservedStale, false, 'بقايا مهلة قديمة على CONFIRMED لا تعني شيئًا');
});

test('QM-07 — duplicatePhone: أكثر من صف CONFIRMED لهاتف واحد في اليوم (صيغ مختلفة تُوحَّد بالأرقام) دون غيره', function() {
  const edge = edgeWorld().get({ dayKey: DAY }).data;
  edge.entries.forEach(function(e) {
    assert.strictEqual(e.flags.duplicatePhone, e.slotId === 'SLT_B1' || e.slotId === 'SLT_B4', e.slotId);
  });

  function flagsFor(specs) {
    const rows = specs.map(function(spec, i) {
      return slotRow(hhmm(960 + i * 15), spec.status, {
        slot_id: 'SLT_D' + i, phone: spec.phone, patient_name: 'م' + i, calendar_event_id: 'EVT_' + i,
        reserved_until_unix: spec.status === 'RESERVED' ? NOW_MS + 10000 : ''
      }, spec.day);
    });
    const data = createWorld().setAvailability(rows).get({ dayKey: DAY }).data;
    return data.entries.map(function(e) { return e.flags.duplicatePhone; });
  }

  assert.deepStrictEqual(flagsFor([
    { status: 'CONFIRMED', phone: '9647700000002' },
    { status: 'CONFIRMED', phone: '+964 770 000 0002' }
  ]), [true, true], 'تنسيقان لرقم واحد');
  assert.deepStrictEqual(flagsFor([
    { status: 'CONFIRMED', phone: '9647700000002' },
    { status: 'CONFIRMED', phone: '9647700000002' },
    { status: 'CONFIRMED', phone: '9647700000002' }
  ]), [true, true, true]);
  assert.deepStrictEqual(flagsFor([
    { status: 'CONFIRMED', phone: '9647700000002' },
    { status: 'COMPLETED', phone: '9647700000002' }
  ]), [false, false], 'CONFIRMED مع COMPLETED ليس تكرارًا');
  assert.deepStrictEqual(flagsFor([
    { status: 'CONFIRMED', phone: '9647700000002' },
    { status: 'RESERVED', phone: '9647700000002' }
  ]), [false, false], 'RESERVED لا يُعدّ');
  assert.deepStrictEqual(flagsFor([
    { status: 'COMPLETED', phone: '9647700000002' },
    { status: 'COMPLETED', phone: '9647700000002' }
  ]), [false, false]);
  const emptyPhone = createWorld().setAvailability([
    slotRow('16:00', 'CONFIRMED', { slot_id: 'SLT_EMPTY_1', phone: '' }),
    slotRow('16:15', 'CONFIRMED', { slot_id: 'SLT_EMPTY_2', phone: '' })
  ]).get({ dayKey: DAY });
  assert.strictEqual(emptyPhone.ok, false, 'a missing booking identity fails closed rather than becoming a non-duplicate row');
  assert.strictEqual(emptyPhone.error.code, 'QUEUE_ENTRY_ROW_INVALID');
  assert.deepStrictEqual(flagsFor([
    { status: 'CONFIRMED', phone: '9647700000002' },
    { status: 'CONFIRMED', phone: '9647700000002', day: NEXT_DAY }
  ]), [false], 'يوم آخر خارج اللوحة');
});

// ── QM-08: boardVersion وunchanged ────────────────────────────────────

function versionOf(world, request) {
  return world.get(request || { dayKey: DAY }).data.boardVersion;
}

test('QM-08 — boardVersion: 16 خانة سداسية، حتمي، ثابت بين قراءتين، ولا يعتمد على ترتيب الورقة', function() {
  const world = edgeWorld();
  const v1 = versionOf(world);
  assert.ok(/^[0-9a-f]{16}$/.test(v1), 'version format: ' + v1);
  assert.strictEqual(versionOf(world), v1);
  world.setAvailability(shuffled(edgeDayRows(), 5));
  assert.strictEqual(versionOf(world), v1, 'physical sheet order must not matter');
  assert.strictEqual(versionOf(edgeWorld()), v1, 'same content ⇒ same version across worlds');
  assert.ok(/^[0-9a-f]{16}$/.test(versionOf(createWorld(), { dayKey: DAY })), 'an empty board still has a version');
});

test('QM-08 — يتغير بتغيّر أي حقل مكوّن (slot_id/status/phone/reserved_until_unix/calendar_event_id) وبانضمام صف أو مغادرته', function() {
  const base = versionOf(edgeWorld());
  const mutations = {
    slot_id: function(rows) { rows.filter(function(r) { return r.slot_id === 'SLT_B1'; })[0].slot_id = 'SLT_B1X'; },
    status: function(rows) { rows.filter(function(r) { return r.slot_id === 'SLT_B1'; })[0].status = 'COMPLETED'; },
    phone: function(rows) { rows.filter(function(r) { return r.slot_id === 'SLT_B1'; })[0].phone = '9647799999999'; },
    reserved_until_unix: function(rows) { rows.filter(function(r) { return r.slot_id === 'SLT_B5'; })[0].reserved_until_unix = NOW_MS + 60001; },
    calendar_event_id: function(rows) { rows.filter(function(r) { return r.slot_id === 'SLT_B1'; })[0].calendar_event_id = 'EVT_CHANGED'; },
    'row joins': function(rows) { rows.push(slotRow('18:45', 'CONFIRMED', Object.assign(person(40), { slot_id: 'SLT_NEW' }))); },
    'row leaves (cancelled)': function(rows) { rows.filter(function(r) { return r.slot_id === 'SLT_B1'; })[0].status = 'CANCELLED'; },
    'row leaves (deleted)': function(rows) { rows.splice(rows.map(function(r) { return r.slot_id; }).indexOf('SLT_B8'), 1); }
  };
  const seen = {};
  seen[base] = 'base';
  Object.keys(mutations).forEach(function(name) {
    const rows = edgeDayRows();
    mutations[name](rows);
    const version = versionOf(createWorld().setAvailability(rows).setAudit(edgeAuditRows()));
    assert.notStrictEqual(version, base, name + ' must change the version');
    assert.strictEqual(seen[version], undefined, name + ' collides with ' + seen[version]);
    seen[version] = name;
  });
});

test('QM-08 — لا يتغير بغير الحقول المكوّنة (الاسم، is_available، date/time، Reminder_sent، رسالة واتساب، أيام أخرى، صفوف غير اللوحة، التدقيق، التدهور)', function() {
  const base = versionOf(edgeWorld());
  const neutral = {
    patient_name: function(rows) { rows.forEach(function(r) { if (r.slot_id === 'SLT_B1') r.patient_name = 'اسم آخر تمامًا'; }); },
    is_available: function(rows) { rows.forEach(function(r) { if (r.slot_id === 'SLT_B2') r.is_available = false; }); },
    'date/time text': function(rows) { rows.forEach(function(r) { if (r.slot_id === 'SLT_B3') { r.date = '2026-09-05'; r.time = '9:99'; } }); },
    Reminder_sent: function(rows) { rows.forEach(function(r) { if (r.slot_id === 'SLT_B4') r.Reminder_sent = 'SENT'; }); },
    whatsapp_message_id: function(rows) { rows.forEach(function(r) { if (r.slot_id === 'SLT_B1') r.whatsapp_message_id = 'wamid.123'; }); },
    'reserved_until (text)': function(rows) { rows.forEach(function(r) { if (r.slot_id === 'SLT_B5') r.reserved_until = '2099-01-01'; }); },
    'other day row changed': function(rows) { rows.forEach(function(r) { if (r.slot_id === 'SLT_N1') r.status = 'COMPLETED'; }); },
    'non-board rows changed': function(rows) { rows.forEach(function(r) { if (r.slot_id === 'SLT_F1') r.status = 'EXPIRED'; if (r.slot_id === 'SLT_F2') r.status = 'FREE'; }); }
  };
  Object.keys(neutral).forEach(function(name) {
    const rows = edgeDayRows();
    neutral[name](rows);
    const version = versionOf(createWorld().setAvailability(rows).setAudit(edgeAuditRows()));
    assert.strictEqual(version, base, name + ' must NOT change the version');
  });

  // تدهور Settings أو التدقيق أو إضافة صفوف تدقيق لا يغيّر بصمة صفوف الحجز.
  const degraded = edgeWorld();
  degraded.state.failRead.Settings = true;
  degraded.state.failRead.ATTENDANCE_AUDIT = true;
  assert.strictEqual(versionOf(degraded), base);
  assert.strictEqual(versionOf(edgeWorld().setAudit([])), base);
});

test('QM-08 — حدود الحقول في البصمة غير ملتبسة (تقاسم نصٍّ بين phone وcalendar_event_id لا يُنتج البصمة نفسها)', function() {
  function versionFor(phone, eventId, status) {
    const rows = [slotRow('16:00', status || 'CONFIRMED', { slot_id: 'SLT_1', phone: phone, calendar_event_id: eventId, patient_name: 'م' })];
    return versionOf(createWorld().setAvailability(rows));
  }
  assert.notStrictEqual(versionFor('12', '3'), versionFor('1', '23'));
  assert.notStrictEqual(versionFor('1', '23'), versionFor('x', '123'));
  assert.notStrictEqual(versionFor('a|b', 'c'), versionFor('a', 'b|c'));
  assert.notStrictEqual(versionFor('9647700000001', ''), versionFor('964770000000', '1'));
  assert.strictEqual(versionFor('9647700000001', 'E'), versionFor('9647700000001', 'E'));
});

test('QM-08 — sinceVersion المطابق يعيد unchanged:true بلا entries/stats وبلا قراءة Settings أو التدقيق؛ وغير المطابق يعيد الحمولة الكاملة', function() {
  const world = edgeWorld();
  const full = world.get({ dayKey: DAY }).data;

  world.resetCounters();
  const same = world.get({ dayKey: DAY, sinceVersion: full.boardVersion });
  assert.strictEqual(same.ok, true);
  assert.deepStrictEqual(Object.keys(same.data), ['dayKey', 'todayDayKey', 'readOnly', 'generatedAtMs', 'boardVersion', 'unchanged']);
  assert.strictEqual(same.data.unchanged, true);
  assert.strictEqual(same.data.boardVersion, full.boardVersion);
  assert.strictEqual(same.data.dayKey, DAY);
  assert.strictEqual(same.data.generatedAtMs, NOW_MS);
  assert.strictEqual(world.state.reads.Availability, 1);
  assert.strictEqual(world.state.reads.Settings, 0, 'unchanged ⇒ no Settings read');
  assert.strictEqual(world.state.reads.ATTENDANCE_AUDIT, 0, 'unchanged ⇒ no audit read');
  assert.strictEqual(world.state.reads.headers, 0);
  assert.strictEqual(world.state.cryptoCounters.sha256, 1, 'unchanged ⇒ only the version digest is computed (no per-row tokens)');

  [undefined, null, '', 'ffffffffffffffff', full.boardVersion.toUpperCase(), 123, {}, []].forEach(function(value) {
    const result = world.get({ dayKey: DAY, sinceVersion: value });
    assert.strictEqual(result.ok, true);
    assert.strictEqual(result.data.unchanged, undefined, 'sinceVersion=' + JSON.stringify(value));
    assert.strictEqual(result.data.entries.length, 9);
    assert.strictEqual(result.data.boardVersion, full.boardVersion);
  });

  // نسخة يوم آخر لا تُطابق: لوحة اليوم التالي كاملة.
  const nextDay = world.get({ dayKey: NEXT_DAY, sinceVersion: full.boardVersion });
  assert.strictEqual(nextDay.data.unchanged, undefined);
  assert.strictEqual(nextDay.data.entries.length, 1);

  // بعد تغيّر فعلي لم يعد المطابق القديم مطابقًا.
  const rows = edgeDayRows();
  rows.filter(function(r) { return r.slot_id === 'SLT_B1'; })[0].status = 'COMPLETED';
  world.setAvailability(rows);
  const afterChange = world.get({ dayKey: DAY, sinceVersion: full.boardVersion });
  assert.strictEqual(afterChange.data.unchanged, undefined);
  assert.notStrictEqual(afterChange.data.boardVersion, full.boardVersion);
});

// ── QM-09: الخصوصية وrevealPhone ──────────────────────────────────────

test('QM-09 — لا هاتف كاملًا في الحمولة: القناع يُبقي آخر 4 أرقام فقط والقصير يُقنَّع كله', function() {
  const phones = [
    ['9647701234567', '*********4567'],
    ['+964 770 123 4567', '*********4567'],
    [9647701234568, '*********4568'],
    ['12345', '*2345'],
    ['1234', '****'],
    ['123', '***'],
  ];
  const rows = phones.map(function(pair, i) {
    return slotRow(hhmm(960 + i * 15), 'CONFIRMED', { slot_id: 'SLT_P' + i, phone: pair[0], patient_name: 'م' + i, calendar_event_id: 'EVT_' + i });
  });
  const world = createWorld().setAvailability(rows);
  const result = world.get({ dayKey: DAY });
  phones.forEach(function(pair, i) {
    assert.strictEqual(entryOf(result.data, 'SLT_P' + i).phoneMasked, pair[1], 'mask of ' + JSON.stringify(pair[0]));
  });
  const serialized = JSON.stringify(result);
  ['9647701234567', '964770123', '770 123', '7701234567', '9647701234568', '964770123456'].forEach(function(fragment) {
    assert.strictEqual(serialized.indexOf(fragment), -1, 'payload must not contain "' + fragment + '"');
  });

  const emptyPhone = createWorld().setAvailability([
    slotRow('16:00', 'CONFIRMED', { slot_id: 'SLT_EMPTY_PHONE', phone: '' })
  ]).get({ dayKey: DAY });
  assert.strictEqual(emptyPhone.ok, false);
  assert.strictEqual(emptyPhone.error.code, 'QUEUE_ENTRY_ROW_INVALID');

  const edgeSerialized = JSON.stringify(edgeWorld().get({ dayKey: DAY }));
  edgeDayRows().forEach(function(row) {
    if (row.phone) assert.strictEqual(edgeSerialized.indexOf(String(row.phone)), -1, 'full phone leaked: ' + row.phone);
  });
});

test('QM-09 — bk في اللوحة هو رمز QueueBookingToken للصف: يتغير بتغيّر الهاتف أو الحدث ولا يتغير بالحالة', function() {
  const world = edgeWorld();
  const data = world.get({ dayKey: DAY }).data;
  const rows = edgeDayRows();
  data.entries.forEach(function(entry) {
    const row = rows.filter(function(r) { return r.slot_id === entry.slotId; })[0];
    assert.strictEqual(entry.bk, world.sb.QueueBookingToken.compute(row), entry.slotId);
  });
  const sample = rows.filter(function(r) { return r.slot_id === 'SLT_B1'; })[0];
  const baseBk = world.sb.QueueBookingToken.compute(sample);
  assert.notStrictEqual(world.sb.QueueBookingToken.compute(Object.assign({}, sample, { phone: '9647799999999' })), baseBk);
  assert.notStrictEqual(world.sb.QueueBookingToken.compute(Object.assign({}, sample, { calendar_event_id: 'EVT_OTHER' })), baseBk);
  assert.strictEqual(world.sb.QueueBookingToken.compute(Object.assign({}, sample, { status: 'COMPLETED' })), baseBk);
  assert.strictEqual(new Set(data.entries.map(function(e) { return e.bk; })).size, data.entries.length, 'tokens are per-row distinct');
});

test('QM-09 — revealPhone: الهاتف الكامل عند تطابق bk فقط، بقراءة نقطية واحدة (لا قراءة للورقة كلها)', function() {
  const world = edgeWorld();
  const entry = entryOf(world.get({ dayKey: DAY }).data, 'SLT_B1');
  const fullPhone = person(2).phone;

  world.resetCounters();
  const ok = plain(world.board.revealPhone('SLT_B1', entry.bk));
  assert.strictEqual(ok.ok, true);
  assert.deepStrictEqual(ok.data, { phone: fullPhone });
  assert.strictEqual(world.state.reads.find, 1, 'one point read');
  assert.strictEqual(world.state.reads.Availability, 0, 'never reads the whole sheet');
  assert.strictEqual(world.state.reads.Settings + world.state.reads.ATTENDANCE_AUDIT, 0);
  assert.strictEqual(world.state.cryptoCounters.constantTimeEqual, 1, 'token comparison is constant-time');

  // Even with the same valid booking token, full-phone disclosure is blocked
  // when the fresh row belongs to a historical clinic day.
  const historicalRows = edgeDayRows();
  historicalRows.filter(function(row) { return row.slot_id === 'SLT_B1'; })[0].sort_key = PREV_DAY + '1600';
  world.setAvailability(historicalRows);
  const historicalReveal = plain(world.board.revealPhone('SLT_B1', entry.bk));
  assert.strictEqual(historicalReveal.ok, false, 'historical day must not reveal full phone');
  assert.strictEqual(historicalReveal.error.code, 'ATTENDANCE_BOOKING_CHANGED');
  assert.strictEqual(JSON.stringify(historicalReveal).indexOf(fullPhone), -1, 'historical rejection must not leak phone');
  world.setAvailability(edgeDayRows());

  // RESERVED remains eligible while the booking is active.
  const reserved = entryOf(world.get({ dayKey: DAY }).data, 'SLT_B5');
  const reservedResult = plain(world.board.revealPhone('SLT_B5', reserved.bk));
  assert.strictEqual(reservedResult.ok, true);
  assert.deepStrictEqual(reservedResult.data, { phone: person(6).phone });

  // The booking token is status-independent, but disclosure is not:
  // finalized attendance states are rejected by the server even with a valid bk.
  ['COMPLETED', 'NO_SHOW'].forEach(function(status) {
    const rows = edgeDayRows();
    rows.filter(function(r) { return r.slot_id === 'SLT_B1'; })[0].status = status;
    world.setAvailability(rows);
    const rejected = plain(world.board.revealPhone('SLT_B1', entry.bk));
    assert.strictEqual(rejected.ok, false, status + ' must not disclose a phone');
    assert.strictEqual(rejected.error.code, 'ATTENDANCE_BOOKING_CHANGED');
    assert.strictEqual(rejected.data, null);
    assert.ok(JSON.stringify(rejected).indexOf(fullPhone) === -1, 'failure must not leak phone');
    // Caller-supplied extra status/phone fields cannot override the fresh row.
    const forged = plain(world.board.revealPhone('SLT_B1', entry.bk, {
      status: 'CONFIRMED', phone: '9647799999999'
    }));
    assert.strictEqual(forged.ok, false, 'extra client arguments are ignored');
    assert.strictEqual(forged.data, null);
  });
  assertNoSideEffects(world, 'phone disclosure status policy');
});

test('QM-09 — revealPhone يرفض: bk مخالف أو قديم، صف لم يعد في اللوحة، صف غير موجود، مدخل غير صالح، وفشل القراءة', function() {
  const world = edgeWorld();
  const entry = entryOf(world.get({ dayKey: DAY }).data, 'SLT_B1');
  const failures = [];
  function expectFail(label, result, code) {
    const r = plain(result);
    assert.strictEqual(r.ok, false, label);
    assert.strictEqual(r.error.code, code, label);
    assert.strictEqual(r.data, null);
    failures.push(JSON.stringify(r));
  }

  expectFail('wrong bk', world.board.revealPhone('SLT_B1', '0'.repeat(24)), 'ATTENDANCE_BOOKING_CHANGED');
  expectFail('bk of another row', world.board.revealPhone('SLT_B1', entryOf(world.get({ dayKey: DAY }).data, 'SLT_B2').bk), 'ATTENDANCE_BOOKING_CHANGED');
  expectFail('unknown slot', world.board.revealPhone('SLT_NOPE', entry.bk), 'ATTENDANCE_BOOKING_CHANGED');
  expectFail('non-board status (FREE)', world.board.revealPhone('SLT_F1', entry.bk), 'ATTENDANCE_BOOKING_CHANGED');

  // الحجز تغيّر منذ رسم اللوحة: هاتف جديد أو حدث جديد ⇒ الرمز القديم مرفوض.
  let rows = edgeDayRows();
  rows.filter(function(r) { return r.slot_id === 'SLT_B1'; })[0].phone = '9647711111111';
  world.setAvailability(rows);
  expectFail('phone changed after render', world.board.revealPhone('SLT_B1', entry.bk), 'ATTENDANCE_BOOKING_CHANGED');
  rows = edgeDayRows();
  rows.filter(function(r) { return r.slot_id === 'SLT_B1'; })[0].status = 'FREE';
  world.setAvailability(rows);
  expectFail('slot freed after render', world.board.revealPhone('SLT_B1', entry.bk), 'ATTENDANCE_BOOKING_CHANGED');
  world.setAvailability(edgeDayRows());

  world.resetCounters();
  [['', entry.bk], [null, entry.bk], [123, entry.bk], ['   ', entry.bk], ['SLT_B1', ''], ['SLT_B1', null], ['SLT_B1', 5], ['SLT_B1', '  '], [undefined, undefined]]
    .forEach(function(args) {
      expectFail('invalid input ' + JSON.stringify(args), world.board.revealPhone(args[0], args[1]), 'ATTENDANCE_SLOT_CONTEXT_INVALID');
    });
  assert.strictEqual(world.state.reads.find, 0, 'invalid input never reaches storage');

  world.state.failFind = true;
  expectFail('storage failure', world.board.revealPhone('SLT_B1', entry.bk), 'QUEUE_BOARD_READ_FAILED');

  failures.forEach(function(serialized) {
    assert.ok(!/96477\d{8}/.test(serialized), 'a failure payload must never contain a phone number');
  });
  assertNoSideEffects(world, 'revealPhone failures');
});

test('QM-09 — لا شيء يُسجَّل: لا كتابة SYSTEM_LOG ولا console على أي مسار (نجاح وفشل وتدهور وunchanged وrevealPhone وtoEntry)', function() {
  const world = edgeWorld();
  const full = world.get({ dayKey: DAY }).data;
  world.get({ dayKey: DAY, sinceVersion: full.boardVersion });
  world.get({ dayKey: 'bad' });
  world.state.failRead.Settings = true;
  world.state.failRead.ATTENDANCE_AUDIT = true;
  world.get({ dayKey: DAY });
  world.state.failRead.Availability = true;
  world.get({ dayKey: DAY });
  world.state.failRead.Availability = false;
  world.board.revealPhone('SLT_B1', full.entries[1].bk);
  world.board.revealPhone('SLT_B1', 'x');
  world.board.toEntry(edgeDayRows()[1]);
  world.board.toEntry({});
  assertNoSideEffects(world, 'all paths');
});

// ── toEntry ───────────────────────────────────────────────────────────

test('toEntry — يطابق إدخال اللوحة للصف نفسه (باص وbk وعلامات)، وduplicatePhone لا يُحسب من صف واحد، وقراءة Settings واحدة', function() {
  const world = edgeWorld();
  const board = world.get({ dayKey: DAY }).data;
  const rows = edgeDayRows();

  board.entries.forEach(function(entry) {
    const row = Object.assign({}, rows.filter(function(r) { return r.slot_id === entry.slotId; })[0], { _rowNumber: 99 });
    world.resetCounters();
    const result = plain(world.board.toEntry(row));
    assert.strictEqual(result.ok, true, entry.slotId);
    assertEntryShape(result.data);
    const expected = clone(entry);
    expected.flags.duplicatePhone = false;
    assert.deepStrictEqual(result.data, expected, entry.slotId);
    assert.strictEqual(world.state.reads.Settings, 1, 'one Settings read per toEntry');
    assert.strictEqual(world.state.clockCalls, 1);
  });
  assertNoSideEffects(world, 'toEntry');
});

test('toEntry — صف غير صالح يعيد QUEUE_ENTRY_ROW_INVALID؛ وفشل Settings يعطي busNumber=null دون فشل', function() {
  const world = edgeWorld();
  [null, undefined, 'row', 5, {}, { slot_id: 'SLT_X' }, { status: 'CONFIRMED' }, { slot_id: '  ', status: 'CONFIRMED' },
    { slot_id: 'SLT_X', status: 'FREE' }, { slot_id: 'SLT_X', status: 'EXPIRED' }].forEach(function(bad) {
    const result = plain(world.board.toEntry(bad));
    assert.strictEqual(result.ok, false, JSON.stringify(bad));
    assert.strictEqual(result.error.code, 'QUEUE_ENTRY_ROW_INVALID');
  });

  world.state.failRead.Settings = true;
  const result = plain(world.board.toEntry(edgeDayRows()[1]));
  assert.strictEqual(result.ok, true);
  assert.strictEqual(result.data.busNumber, null);
  assert.strictEqual(result.data.flags.busUnavailable, true);
  assertEntryShape(result.data);
});

// ── QM-10: فحص بنيوي بلا تقويم ─────────────────────────────────────────

const SERVICE_PATH = path.join(ROOT, 'Application/QueueBoardService.js');

test('QM-10 — فحص بنيوي: لا تقويم ولا شبكة ولا قفل ولا خصائص ولا سجل ولا كتابة ولا مصدر وقت أو عشوائية في QueueBoardService', function() {
  const raw = fs.readFileSync(SERVICE_PATH, 'utf8');
  const code = stripComments(raw);

  // على النص الخام بما فيه التعليقات: لا أسماء واجهات التقويم/الشبكة/القفل/الخصائص.
  [/GoogleCalendar/, /CalendarApp/, /CalendarRepository/, /Calendar\./, /SpreadsheetApp/, /UrlFetch/,
    /LockService/, /Lock\./, /PropertiesService/, /CacheService/].forEach(function(pattern) {
    assert.ok(!pattern.test(raw), 'raw source must not mention ' + pattern);
  });

  // على الشيفرة دون تعليقات: لا كتابة ولا سجل ولا وقت خارج Clock ولا عشوائية ولا وصول مباشر للأوراق.
  [/new\s+Date\s*\(/, /Date\.now\s*\(/, /Math\.random/, /console\./, /LogRepository/, /Logger\./,
    /appendRow/, /updateRow/, /updateBatch/, /updateFirstDataRow/, /deleteRow/, /setValue/, /getOrCreateSheet/,
    /atomicUpdate/, /GoogleSheets/].forEach(function(pattern) {
    assert.ok(!pattern.test(code), 'code must not use ' + pattern);
  });

  // الاستثناء الوحيد المقبول لكلمة calendar: اسم العمود calendar_event_id وعلامة hasCalendarEvent (§6.2).
  const calendarWords = (code.match(/[A-Za-z_]*[Cc]alendar[A-Za-z_]*/g) || []).filter(function(word, i, all) { return all.indexOf(word) === i; });
  assert.deepStrictEqual(calendarWords.sort(), ['calendar_event_id', 'hasCalendarEvent']);

  // لا اعتماد على طبقة أعلى: لا Entry ولا Webhook ولا خدمات الحجز/الإلغاء/التغيير.
  [/BookingService/, /CancelService/, /ChangeService/, /AttendanceService/, /MetricsService/, /Router/, /Webhook/,
    /QueueWebApp/, /QueueAccessService/].forEach(function(pattern) {
    assert.ok(!pattern.test(code), 'no dependency on ' + pattern);
  });
});

test('QM-10 — fromSettingsSnapshot نقية بنيويًا: لا Settings ولا تخزين ولا وقت ولا استدعاء fromTime/fromSlot في كتلتها', function() {
  const source = fs.readFileSync(path.join(ROOT, 'BusNumberCalculator.js'), 'utf8');
  const match = /  \/\/ ── QM-1\/P3 BEGIN[\s\S]*?  \/\/ ── QM-1\/P3 END[^\n]*\n/.exec(source);
  assert.ok(match, 'the additive block is delimited by BEGIN/END markers');
  const block = stripComments(match[0]);
  assert.ok(/fromSettingsSnapshot\(timeValue, snapshot\)/.test(block));
  [/SettingsRepository/, /GoogleSheets/, /Clock/, /Utilities/, /new\s+Date/, /Date\.now/, /Math\.random/,
    /\.fromTime/, /\.fromSlot/, /this\./, /LegacySlotTimeParser/].forEach(function(pattern) {
    assert.ok(!pattern.test(block), 'fromSettingsSnapshot must not use ' + pattern);
  });
  // كتلة واحدة وإضافة فقط: دالة واحدة جديدة في الملف.
  assert.strictEqual((source.match(/QM-1\/P3 BEGIN/g) || []).length, 1);
  assert.strictEqual((source.match(/^  fromSettingsSnapshot\(/gm) || []).length, 1);
  ['fromSlot(slot) {', 'fromTime(timeValue) {', '_extractClinicHourMinute(timeValue) {', '_parseHourMinuteText(text) {']
    .forEach(function(signature) {
      assert.ok(source.indexOf('  ' + signature) !== -1, 'existing method still present: ' + signature);
    });
});

test('QM-10 — اسم QueueBoardService معرَّف مرة واحدة في كل ملفات الإنتاج (تفادي تعارض مساحة أسماء Apps Script)', function() {
  const declarations = [];
  function scan(dir, depth) {
    fs.readdirSync(dir, { withFileTypes: true }).forEach(function(item) {
      if (item.name === 'node_modules' || item.name === '.git' || item.name === 'tests' || item.name === 'docs') return;
      const full = path.join(dir, item.name);
      if (item.isDirectory()) { if (depth < 2) scan(full, depth + 1); return; }
      if (!/\.js$/.test(item.name)) return;
      const code = stripComments(fs.readFileSync(full, 'utf8'));
      if (/\b(?:const|let|var|function|class)\s+QueueBoardService\b/.test(code)) declarations.push(path.relative(ROOT, full));
    });
  }
  scan(ROOT, 0);
  assert.deepStrictEqual(declarations, ['Application/QueueBoardService.js']);
});

test('ترتيب تحميل clasp — Application/QueueBoardService.js يُقيَّم في سياق فارغ دون أي اعتماد وقت التحميل', function() {
  const empty = vm.createContext({});
  vm.runInContext(fs.readFileSync(SERVICE_PATH, 'utf8') + '\n;this.QueueBoardService = QueueBoardService;', empty);
  assert.deepStrictEqual(
    ['getBoard', 'revealPhone', 'toEntry'].map(function(name) { return typeof empty.QueueBoardService[name]; }),
    ['function', 'function', 'function']
  );
});

// ── QM-11 / CAS-009: قراءة فقط ومصدر وقت واحد ─────────────────────────

test('QM-11 — اللوحة قراءة فقط: لا كتابة ولا قفل ولا خصائص ولا تقويم عبر كل المسارات', function() {
  const world = edgeWorld();
  const full = world.get({ dayKey: DAY }).data;
  assertNoSideEffects(world, 'full board');

  world.get({ dayKey: DAY, sinceVersion: full.boardVersion });
  assertNoSideEffects(world, 'unchanged');

  [
    function(w) { w.state.failRead.Settings = true; },
    function(w) { w.state.failRead.ATTENDANCE_AUDIT = true; },
    function(w) { w.state.failRead.Availability = true; },
    function(w) { w.state.failFind = true; }
  ].forEach(function(arrange, index) {
    const w = edgeWorld();
    arrange(w);
    w.get({ dayKey: DAY });
    w.board.revealPhone('SLT_B1', full.entries[1].bk);
    w.board.toEntry(edgeDayRows()[1]);
    assertNoSideEffects(w, 'failure scenario ' + index);
  });

  // مراقب الكتابة يعمل فعلًا: أي واجهة كتابة على المخزن ترمي وتُسجَّل.
  assert.throws(function() { world.sb.GoogleSheets.appendRow('SYSTEM_LOG', {}); }, /READ_ONLY_VIOLATION/);
  assert.deepStrictEqual(world.state.writes, ['appendRow']);
  world.state.writes.length = 0;
  assert.throws(function() { world.sb.CalendarApp.getDefaultCalendar(); }, /FORBIDDEN_TOUCH/);
  assert.ok(world.state.forbidden.length === 1);
});

test('CAS-009 — Clock.now() يُقرأ مرة واحدة لكل getBoard وtoEntry، ومرة لـ revealPhone للتحقق من يوم العيادة', function() {
  const world = edgeWorld();
  world.resetCounters();
  const board = world.get({ dayKey: DAY }).data;
  assert.strictEqual(world.state.clockCalls, 1);
  assert.strictEqual(board.generatedAtMs, NOW_MS);

  world.resetCounters();
  world.get({ dayKey: DAY, sinceVersion: board.boardVersion });
  assert.strictEqual(world.state.clockCalls, 1, 'unchanged path');

  world.resetCounters();
  world.board.toEntry(edgeDayRows()[1]);
  assert.strictEqual(world.state.clockCalls, 1);

  world.resetCounters();
  world.board.revealPhone('SLT_B1', board.entries[1].bk);
  assert.strictEqual(world.state.clockCalls, 1, 'revealPhone must verify the current clinic day');

  // تقدّم الساعة وحده يقلب reservedStale دون أي مصدر وقت آخر.
  world.state.nowMs = NOW_MS + 61000;
  assert.strictEqual(entryOf(world.get({ dayKey: DAY }).data, 'SLT_B5').flags.reservedStale, true);
  world.state.nowMs = NOW_MS;
  assert.strictEqual(entryOf(world.get({ dayKey: DAY }).data, 'SLT_B5').flags.reservedStale, false);
});

// ── QM-12 (شكل الأداء فقط؛ القياس الزمني على الإنتاج مسؤولية P8/staging) ──

test('QM-12 (شكل الأداء) — ورقة 6,500 صف ولوحة 120 مراجعًا: قراءة Availability واحدة وSettings واحدة وتدقيق واحد وتجزئات = 1 + 120 وبلا fromSlot', function() {
  const rows = [];
  for (let i = 0; i < 6380; i++) {
    const dayNumber = 1 + (i % 28);
    const day = '202608' + pad(dayNumber, 2);
    rows.push(slotRow(hhmm(360 + (i % 120) * 5), i % 3 === 0 ? 'EXPIRED' : 'FREE', { slot_id: 'SLT_OLD' + pad(i, 5) }, day));
  }
  const auditRows = [];
  for (let i = 0; i < 120; i++) {
    const status = i % 4 === 0 ? 'COMPLETED' : (i % 4 === 1 ? 'NO_SHOW' : 'CONFIRMED');
    rows.push(slotRow(hhmm(360 + 5 * i), status, Object.assign(person(i + 1), { slot_id: 'SLT_T' + pad(i, 3) })));
    if (status === 'COMPLETED') auditRows.push(auditRow({ slot_id: 'SLT_T' + pad(i, 3), timestamp: new Date(NOW_MS - (120 - i) * 1000) }));
  }
  for (let i = 0; i < 2000; i++) auditRows.push(auditRow({ slot_id: 'SLT_OLD' + pad(i, 5), timestamp: new Date(NOW_MS - 86400000 - i) }));

  const world = createWorld()
    .setAvailability(rows)
    .setAudit(auditRows)
    .setSettings({ work_start: '06:00', work_end: '16:00', 'Slot Duration (min)': 5 });
  let fromSlotCalls = 0;
  const calc = world.sb.BusNumberCalculator;
  const original = calc.fromSlot;
  calc.fromSlot = function() { fromSlotCalls += 1; return original.apply(calc, arguments); };

  world.resetCounters();
  const data = world.get({ dayKey: DAY }).data;
  assert.strictEqual(rows.length, 6500);
  assert.strictEqual(data.entries.length, 120);
  assert.strictEqual(world.state.reads.Availability, 1);
  assert.strictEqual(world.state.reads.Settings, 1);
  assert.strictEqual(world.state.reads.ATTENDANCE_AUDIT, 1);
  assert.strictEqual(world.state.reads.headers, 1);
  assert.strictEqual(world.state.cryptoCounters.sha256, 121, 'one digest for the version + one token per entry');
  assert.strictEqual(fromSlotCalls, 0);
  assert.strictEqual(data.stats.present, 30);
  assert.strictEqual(data.stats.noShow, 30);
  assert.strictEqual(data.stats.awaiting, 60);
  assert.strictEqual(data.stats.lastPresent.slotId, 'SLT_T116');
  assertNoSideEffects(world, 'production-size board');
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
