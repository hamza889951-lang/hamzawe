'use strict';

/**
 * HardeningQM1Attendance.test.js — QM-1 / Package P4 (slot-based attendance)
 *
 * CONTRACT: HAMZAWE-QM1-QUEUE-MANAGEMENT-v1 (6.3, 6.4, 6.6, 7.4 P4, 8-B).
 * Acceptance criteria: QM-14 .. QM-26 (QM-13 is the regression evidence: the
 * existing M0/M1 suites must pass unmodified, see the QM-13 notes below).
 * Also covers the P4 card: failure injection (read-back, audit append, lock,
 * 6B check), M1 metrics parity with the Calendar add-on path, and the
 * structural "no Calendar" rule.
 *
 * The REAL production files are loaded unmodified into a vm sandbox over
 * in-memory Apps Script seams (GoogleSheets, LockService, PropertiesService,
 * Calendar). Booking-token modules (QM-1 / P1) are loaded for real when they
 * exist in the tree; otherwise behaviour-equivalent test doubles are used, so
 * this suite is green both with the stubs and with the real units (gate 7.7-d).
 * Behaviour on the real Apps Script runtime is UNTESTED until staging (S-04..S-08).
 */

const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.resolve(__dirname, '..');
const REAL_P1 = fs.existsSync(path.join(ROOT, 'Application/QueueBookingToken.js')) &&
  fs.existsSync(path.join(ROOT, 'Infrastructure/QueueCrypto.js'));
const HAS_P2_REPO = fs.existsSync(path.join(ROOT, 'Repositories/QueueOperatorRepository.js'));

const tests = [];
function test(name, fn) { tests.push({ name: name, fn: fn }); }
function jsonClone(v) { return JSON.parse(JSON.stringify(v)); }
function stripComments(source) {
  return source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
}

// ── Fixtures ──────────────────────────────────────────────────────────

const NOW_MS = new Date(2026, 7, 24, 18, 0).getTime();   // 2026-08-24 18:00 local
const OP = 'queue:ab12';
const OP2 = 'queue:cd34';
const PHONE = '9647701234567';
const PHONE_B = '9647709876543';
const NAME = 'Patient Alpha';
const SLOT = 'SLT_Q_001';
const EVENT = 'EVT_Q_001@google.com';
const AV_HEADERS = ['slot_id', 'date', 'time', 'sort_key', 'status', 'is_available', 'patient_name', 'phone',
  'calendar_event_id', 'Reminder_sent', 'whatsapp_message_id', 'reserved_until', 'reserved_until_unix'];

function slotRow(over) {
  return Object.assign({
    slot_id: SLOT, date: '2026/08/24', time: '16:00', sort_key: '202608241600', status: 'CONFIRMED',
    is_available: true, patient_name: NAME, phone: PHONE, calendar_event_id: EVENT, Reminder_sent: '',
    whatsapp_message_id: '', reserved_until: '', reserved_until_unix: ''
  }, over || {});
}

// ── Sandbox ───────────────────────────────────────────────────────────

function createEnv(opts) {
  opts = opts || {};
  const sandbox = vm.createContext({ console: console });
  const st = {
    nowMs: opts.nowMs || NOW_MS,
    rows: [], audit: [], logs: [], events: [],
    inLock: false, lockHeld: false, lockAcquires: 0, lockBusyOnAcquire: 0, releases: 0,
    props: { ATTENDANCE_OPERATOR_EMAIL: 'doctor.test@hamzawe.clinic' },
    calendarCalls: 0, findCalls: 0, atomicCalls: 0, transitionCalls: [],
    findFail: false, findFailOnCall: 0, onFind: null, onRelease: null,
    updateFail: false, swallowWrite: false, auditFail: false, queryFail: false,
    updates: []
  };
  function ev(op, extra) { st.events.push({ op: op, inLock: st.inLock, extra: extra || null }); }
  sandbox.__sha256Hex = function(t) { return crypto.createHash('sha256').update(t, 'utf8').digest('hex'); };
  // Production Apps Script is one V8 realm: every Date shares one constructor. Dates the
  // services stamp into audit rows must therefore be created INSIDE the sandbox realm
  // (a host-realm Date fails MetricsService's instanceof checks, as in the M1 suite).
  vm.runInContext('this.__mkDate = function(ms) { return new Date(ms); };', sandbox);
  sandbox.Clock = { now: function() { return sandbox.__mkDate(st.nowMs); } };
  sandbox.ULID = { generate: function() { return 'TEST_ULID'; } };
  sandbox.Utilities = {
    DigestAlgorithm: { SHA_256: 'SHA_256' }, Charset: { UTF_8: 'UTF_8' },
    computeDigest: function(a, v) {
      return Array.from(crypto.createHash('sha256').update(v, 'utf8').digest(), function(b) { return b > 127 ? b - 256 : b; });
    }
  };
  function auditObjects() {
    return st.audit.map(function(r, i) {
      const o = { _rowNumber: i + 2 };
      sandbox.AttendanceAuditRepository.HEADERS.forEach(function(h, k) { o[h] = r[k]; });
      return o;
    });
  }
  sandbox.GoogleSheets = {
    findRowByColumn: function(sheet, col, val) {
      st.findCalls += 1; ev('findRowByColumn', st.findCalls);
      if (st.onFind) st.onFind(st.findCalls, st);
      if (st.findFail || st.findFailOnCall === st.findCalls) throw new Error('INJECTED_FIND_FAILURE');
      const r = st.rows.find(function(x) { return x[col] === val; });
      return r ? Object.assign({}, r) : null;
    },
    queryRows: function(sheet, pred) {
      ev('queryRows', sheet);
      if (st.queryFail) throw new Error('INJECTED_SHEETS_READ_FAILURE');
      const source = sheet === 'ATTENDANCE_AUDIT' ? auditObjects()
        : st.rows.map(function(r, i) { return Object.assign({ _rowNumber: i + 2 }, r); });
      return source.filter(pred).map(function(r) { return Object.assign({}, r); });
    },
    updateRowByColumn: function(sheet, col, val, fields) {
      ev('updateRowByColumn', fields); st.updates.push(JSON.parse(JSON.stringify(fields)));
      if (st.updateFail) return false;
      const r = st.rows.find(function(x) { return x[col] === val; });
      if (!r) return false;
      if (st.swallowWrite) return true;                       // F-14: reports success, persists nothing
      Object.keys(fields).forEach(function(k) { if (AV_HEADERS.indexOf(k) !== -1) r[k] = fields[k]; });
      return true;
    },
    getOrCreateSheet: function(name) { ev('getOrCreateSheet', name); },
    getHeaders: function(name) {
      ev('getHeaders', name);
      if (name === 'ATTENDANCE_AUDIT') return sandbox.AttendanceAuditRepository.HEADERS.slice();
      if (name === 'Availability') return AV_HEADERS.slice();
      throw new Error('SHEET_NOT_FOUND: ' + name);
    },
    appendRows: function(name, rows) {
      ev('appendRows', name);
      if (st.auditFail) return sandbox.Result.fail('APPEND_FAILED', 'injected audit failure');
      rows.forEach(function(r) { st.audit.push(r.slice()); });
      return sandbox.Result.ok({ inserted: rows.length });
    },
    appendRow: function(name, row) { ev('appendRow', name); st.logs.push(row); }
  };
  sandbox.LockService = { getScriptLock: function() { return {
    waitLock: function() {
      st.lockAcquires += 1;
      if (st.inLock || st.lockHeld || (st.lockBusyOnAcquire && st.lockAcquires === st.lockBusyOnAcquire)) throw new Error('LOCK_HELD');
      st.inLock = true; ev('lock.wait');
    },
    releaseLock: function() {
      st.inLock = false; st.releases += 1; ev('lock.release');
      if (st.onRelease) { const f = st.onRelease; st.onRelease = null; f(st.releases, st); }
    }
  }; } };
  sandbox.PropertiesService = { getScriptProperties: function() { return {
    getProperty: function(k) { ev('Properties.getProperty', k); return Object.prototype.hasOwnProperty.call(st.props, k) ? st.props[k] : null; }
  }; } };
  sandbox.Calendar = { Events: { get: function(c, e) {
    st.calendarCalls += 1; ev('Calendar.Events.get', e);
    return { id: e, iCalUID: e + '@google.com' };
  } } };

  function load(rel, name, mutate) {
    let source = fs.readFileSync(path.join(ROOT, rel), 'utf8');
    if (mutate) source = mutate(source);
    vm.runInContext(source + '\nthis.' + name + ' = ' + name + ';', sandbox, { filename: rel });
  }
  load('Result.js', 'Result'); load('Config.js', 'Config'); load('StateMachine.js', 'StateMachine');
  load('Domain/Validators.js', 'Validators'); load('Infrastructure/Lock.js', 'Lock');
  load('Infrastructure/GoogleCalendar.js', 'GoogleCalendar'); load('Repositories/CalendarRepository.js', 'CalendarRepository');
  load('Repositories/SlotRepository.js', 'SlotRepository'); load('Repositories/AttendanceAuditRepository.js', 'AttendanceAuditRepository');
  load('Utils/DateUtils.js', 'DateUtils');
  load('LogRepository.js', 'LogRepository'); load('AppointmentRepository.js', 'AppointmentRepository');
  if (opts.metrics) {
    load('Utils/LegacySlotTimeParser.js', 'LegacySlotTimeParser');
    load('Repositories/AttendanceAuditReadRepository.js', 'AttendanceAuditReadRepository');
    load('Repositories/B6LifecycleRepository.js', 'B6LifecycleRepository');
    load('Application/B6LifecycleService.js', 'B6LifecycleService');
    load('Application/MetricsService.js', 'MetricsService');
  }
  if (REAL_P1) {
    load('Infrastructure/QueueCrypto.js', 'QueueCrypto');
    load('Application/QueueBookingToken.js', 'QueueBookingToken');
  } else {
    vm.runInContext([
      'const QueueCrypto = { constantTimeEqual: function(a, b) { if (typeof a !== "string" || typeof b !== "string") throw new Error("double: strings required"); return a === b; } };',
      'const QueueBookingToken = { compute: function(row) {',
      '  var s = function(v) { return (v === undefined || v === null) ? "" : String(v); };',
      '  if (!row || typeof row !== "object" || s(row.slot_id) === "") throw new Error("double: invalid row");',
      '  return __sha256Hex(JSON.stringify([s(row.slot_id), s(row.phone), s(row.calendar_event_id)])).substring(0, 24); } };',
      'this.QueueCrypto = QueueCrypto; this.QueueBookingToken = QueueBookingToken;'].join('\n'), sandbox);
  }
  load('Application/AttendanceService.js', 'AttendanceService', opts.mutate);

  // spies (the production objects are plain mutable objects)
  const realAtomic = sandbox.SlotRepository.atomicUpdate;
  sandbox.SlotRepository.atomicUpdate = function() { st.atomicCalls += 1; return realAtomic.apply(this, arguments); };
  const realValidate = sandbox.Validators.validateTransition;
  sandbox.Validators.validateTransition = function(status, command) { st.transitionCalls.push([status, command]); return realValidate.apply(this, arguments); };

  return { sandbox: sandbox, st: st, svc: sandbox.AttendanceService };
}

// ── Test helpers ──────────────────────────────────────────────────────

function envWith(rows, opts) { const e = createEnv(opts); e.st.rows = rows || [slotRow()]; return e; }
function bkOf(env, row) { return env.sandbox.QueueBookingToken.compute(row); }
function ctx(env, over) {
  over = over || {};
  const row = env.st.rows[0] || slotRow();
  return {
    operator: over.operator === undefined ? { operatorId: OP } : over.operator,
    deployment: over.deployment === undefined ? { trustedQueueOperators: [OP, OP2] } : over.deployment,
    slot: over.slot === undefined ? { slotId: row.slot_id, bk: bkOf(env, row) } : over.slot,
    request: over.request === undefined ? { clientRequestId: 'req-0001' } : over.request
  };
}
function completed(env, over) { return env.svc.markCompletedBySlot(ctx(env, over)); }
function noShow(env, over) { return env.svc.markNoShowBySlot(ctx(env, over)); }
function auditRows(env) {
  return env.st.audit.map(function(r) {
    const o = {}; env.sandbox.AttendanceAuditRepository.HEADERS.forEach(function(h, i) { o[h] = r[i]; }); return o;
  });
}
function code(r) { return r.ok ? null : r.error.code; }
function ops(env) { return env.st.events.map(function(e) { return e.op; }); }
function assertNoStorageTouch(env, label) {
  const touched = env.st.events.filter(function(e) { return ['findRowByColumn', 'queryRows', 'updateRowByColumn', 'lock.wait', 'appendRows'].indexOf(e.op) !== -1; });
  assert.strictEqual(touched.length, 0, label + ': no storage read/write/lock expected, got ' + JSON.stringify(touched.map(function(e) { return e.op; })));
}
function assertMarkShape(r) {
  assert.strictEqual(r.ok, true, 'expected success');
  assert.deepStrictEqual(Object.keys(r.data).sort(), ['alreadyApplied', 'applied', 'auditRecorded', 'entry', 'status'],
    'data must be exactly { status, applied, alreadyApplied, auditRecorded, entry } (6.3 step 9)');
}

// ══════════════════════════════════════════════════════════
// QM-13 — the Calendar path is untouched (public surface)
// ══════════════════════════════════════════════════════════

test('QM-13 — Calendar add-on path surface is unchanged; the Queue path is purely additive', function() {
  const env = createEnv();
  const pub = {};
  Object.keys(env.svc).forEach(function(k) { if (typeof env.svc[k] === 'function' && k.charAt(0) !== '_') pub[k] = env.svc[k].length; });
  assert.deepStrictEqual(jsonClone(pub), { markCompleted: 1, markNoShow: 1, markCompletedBySlot: 1, markNoShowBySlot: 1 });
  assert.deepStrictEqual(jsonClone(env.svc.DECISIONS), { MARK_COMPLETED: 'MARK_COMPLETED', MARK_NO_SHOW: 'MARK_NO_SHOW' });
  assert.strictEqual(env.svc._applyAttendance.length, 2, '_applyAttendance(decision, context) signature unchanged');
  const body = stripComments(env.svc._applyAttendance.toString());
  assert.ok(/AttendanceService\._commitAndAudit\(/.test(body), 'the Calendar path reuses the extracted shared pipeline');
  assert.ok(!/QueueBookingToken|QueueCrypto|trustedQueueOperators/.test(body), 'the Calendar path knows nothing about the Queue');
});

// ══════════════════════════════════════════════════════════
// Happy path and response contract (6.3 step 9)
// ══════════════════════════════════════════════════════════

test('P4-a — success: CONFIRMED -> COMPLETED / NO_SHOW with the exact response contract', function() {
  [['markCompletedBySlot', 'COMPLETED', 'MARK_COMPLETED'], ['markNoShowBySlot', 'NO_SHOW', 'MARK_NO_SHOW']].forEach(function(c) {
    const env = envWith();
    const c0 = ctx(env);
    const r = env.svc[c[0]](c0);
    assertMarkShape(r);
    assert.strictEqual(r.data.status, c[1]);
    assert.strictEqual(r.data.applied, true);
    assert.strictEqual(r.data.alreadyApplied, false);
    assert.strictEqual(r.data.auditRecorded, true);
    assert.strictEqual(r.data.entry.status, c[1], 'entry is the FRESH row after the write');
    assert.strictEqual(r.data.entry.slot_id, SLOT);
    assert.strictEqual(env.st.rows[0].status, c[1]);
    assert.strictEqual(bkOf(env, r.data.entry), c0.slot.bk, 'bk excludes status: the same bk still identifies the booking');
    assert.strictEqual(env.st.updates.length, 1);
    assert.deepStrictEqual(jsonClone(env.st.updates[0]), { status: c[1] }, 'the ONLY write is { status: target }');
    const a = auditRows(env);
    assert.strictEqual(a.length, 1);
    assert.strictEqual(a[0].decision, c[2]);
  });
});

// ══════════════════════════════════════════════════════════
test('QM-11D — يمنع تسجيل الحضور لموعد خارج يوم العيادة الحالي داخل atomicUpdate', function() {
  const env = createEnv();
  env.st.rows.push(slotRow());
  const seen = ctx(env);
  env.st.rows[0].sort_key = '202608231600';
  const result = completed(env, seen);
  assert.strictEqual(code(result), 'ATTENDANCE_BOOKING_CHANGED');
  assert.strictEqual(env.st.atomicCalls, 1, 'the date restriction is checked inside the existing atomic path');
  assert.strictEqual(env.st.updates.length, 0, 'non-current-day attendance must not write');
});

// QM-14 — success only through atomicUpdate + StateMachine
// ══════════════════════════════════════════════════════════

test('QM-14a — the write happens only inside atomicUpdate, after validateTransition (unit)', function() {
  const env = envWith();
  assertMarkShape(completed(env));
  assert.strictEqual(env.st.atomicCalls, 1, 'exactly one atomicUpdate');
  assert.strictEqual(env.st.transitionCalls.length, 1, 'the StateMachine judged the transition exactly once');
  assert.deepStrictEqual(jsonClone(env.st.transitionCalls[0]), ['CONFIRMED', env.svc._decisionCommand('MARK_COMPLETED')],
    'CONFIRMED -> the completion command, judged before the write');
  const writes = env.st.events.filter(function(e) { return e.op === 'updateRowByColumn'; });
  assert.strictEqual(writes.length, 1);
  assert.strictEqual(writes[0].inLock, true, 'the status write is under the ScriptLock');
});

test('QM-14b — an invalid transition is judged by the StateMachine and never written (all non-CONFIRMED states)', function() {
  ['FREE', 'RESERVED', 'CANCELLED', 'EXPIRED', 'UNKNOWN_STATE'].forEach(function(status) {
    const env = envWith([slotRow({ status: status })]);
    const r = completed(env);
    assert.strictEqual(r.ok, false, status);
    assert.strictEqual(code(r), 'INVALID_TRANSITION', status);
    assert.strictEqual(env.st.updates.length, 0, status + ': no write');
    assert.strictEqual(env.st.rows[0].status, status, status + ': row untouched');
  });
});

test('QM-14c — structural: the Queue path never writes a status directly (CAS-004)', function() {
  const env = createEnv();
  const src = stripComments([env.svc.markCompletedBySlot, env.svc.markNoShowBySlot, env.svc._applyAttendanceBySlot,
    env.svc._validateQueueOperator, env.svc._validateQueueSlotContext, env.svc._checkLifecycleOwnership].map(String).join('\n'));
  assert.ok(!/updateRowByColumn|GoogleSheets|SpreadsheetApp|updateBatch|appendRow/.test(src), 'no storage primitive in the Queue path');
  assert.ok(!/\.status\s*=[^=]/.test(src), 'no assignment to a row status');
  assert.ok(!/\bstatus\s*:\s*(target|'COMPLETED'|'NO_SHOW')/.test(src.replace(/status: target,\n\s+applied/, '')), 'no hand-built status update');
  assert.ok(/_commitAndAudit\(/.test(src), 'the decision goes through the shared pipeline');
  assert.ok(!/LockService|Lock\.|PropertiesService/.test(src), 'the Queue path never takes a lock itself (repositories do)');
});

// ══════════════════════════════════════════════════════════
// QM-15 — operator trust boundary (before any storage read)
// ══════════════════════════════════════════════════════════

test('QM-15a — unknown, empty, mis-shaped or not-enabled operators are rejected BEFORE any storage read', function() {
  const cases = [
    ['operator null', { operator: null }, 'ATTENDANCE_OPERATOR_UNAUTHORIZED'],
    ['operator empty object', { operator: {} }, 'ATTENDANCE_OPERATOR_UNAUTHORIZED'],
    ['operatorId empty', { operator: { operatorId: '' } }, 'ATTENDANCE_OPERATOR_UNAUTHORIZED'],
    ['operatorId whitespace', { operator: { operatorId: '   ' } }, 'ATTENDANCE_OPERATOR_UNAUTHORIZED'],
    ['operatorId not a string', { operator: { operatorId: 42 } }, 'ATTENDANCE_OPERATOR_UNAUTHORIZED'],
    ['an e-mail instead of queue:<id>', { operator: { operatorId: 'doctor.test@hamzawe.clinic' } }, 'ATTENDANCE_OPERATOR_UNAUTHORIZED'],
    ['prefix only', { operator: { operatorId: 'queue:' } }, 'ATTENDANCE_OPERATOR_UNAUTHORIZED'],
    ['too short', { operator: { operatorId: 'queue:a' } }, 'ATTENDANCE_OPERATOR_UNAUTHORIZED'],
    ['too long', { operator: { operatorId: 'queue:' + 'a'.repeat(21) } }, 'ATTENDANCE_OPERATOR_UNAUTHORIZED'],
    ['uppercase', { operator: { operatorId: 'queue:AB12' } }, 'ATTENDANCE_OPERATOR_UNAUTHORIZED'],
    ['wrong prefix case', { operator: { operatorId: 'Queue:ab12' } }, 'ATTENDANCE_OPERATOR_UNAUTHORIZED'],
    ['trailing space', { operator: { operatorId: 'queue:ab12 ' } }, 'ATTENDANCE_OPERATOR_UNAUTHORIZED'],
    ['valid shape but not enabled', { operator: { operatorId: 'queue:zz99' } }, 'ATTENDANCE_OPERATOR_UNAUTHORIZED'],
    ['substring of an enabled id', { operator: { operatorId: 'queue:ab1' } }, 'ATTENDANCE_OPERATOR_UNAUTHORIZED'],
    ['no deployment', { deployment: null }, 'ATTENDANCE_TRUST_POLICY_UNCONFIGURED'],
    ['deployment without the list', { deployment: {} }, 'ATTENDANCE_TRUST_POLICY_UNCONFIGURED'],
    ['list is not an array', { deployment: { trustedQueueOperators: 'queue:ab12' } }, 'ATTENDANCE_TRUST_POLICY_UNCONFIGURED'],
    ['empty list (no operator enabled)', { deployment: { trustedQueueOperators: [] } }, 'ATTENDANCE_TRUST_POLICY_UNCONFIGURED'],
    ['list with only invalid entries', { deployment: { trustedQueueOperators: ['doctor@x.com', '', null, 7, 'queue:'] } }, 'ATTENDANCE_TRUST_POLICY_UNCONFIGURED'],
    ['Calendar-style trust policy is not a Queue policy', { deployment: { trustedOperatorEmail: 'doctor.test@hamzawe.clinic' } }, 'ATTENDANCE_TRUST_POLICY_UNCONFIGURED']
  ];
  cases.forEach(function(c) {
    ['markCompletedBySlot', 'markNoShowBySlot'].forEach(function(fn) {
      const env = envWith();
      const r = env.svc[fn](ctx(env, c[1]));
      assert.strictEqual(r.ok, false, c[0]);
      assert.strictEqual(code(r), c[2], c[0] + ' -> ' + code(r));
      assertNoStorageTouch(env, c[0]);
      assert.strictEqual(env.st.audit.length, 0, c[0] + ': nothing audited');
      assert.strictEqual(env.st.rows[0].status, 'CONFIRMED', c[0] + ': row untouched');
    });
  });
});

test('QM-15b — context must be an object; a client-style identity claim is never trusted', function() {
  const env = envWith();
  [null, undefined, 'queue:ab12', 7, []].forEach(function(bad) {
    const r = env.svc.markCompletedBySlot(bad);
    assert.strictEqual(code(r), bad && typeof bad === 'object' ? 'ATTENDANCE_TRUST_POLICY_UNCONFIGURED' : 'ATTENDANCE_CONTEXT_INVALID', String(bad));
  });
  assertNoStorageTouch(env, 'bad context');
  // Identity-looking extras anywhere in the context change nothing:
  const c = ctx(env, { operator: { operatorId: 'queue:zz99', email: OP, id: 'ab12', operator_id: OP, role: 'owner' } });
  c.clientOperatorId = OP; c.request.operatorId = OP; c.request.clientRequestId = OP; c.slot.operatorId = OP;
  const r = env.svc.markCompletedBySlot(c);
  assert.strictEqual(code(r), 'ATTENDANCE_OPERATOR_UNAUTHORIZED');
  assertNoStorageTouch(env, 'identity-looking extras');
});

test('QM-15c — the decision is validated before any read; the audit operator is exactly context.operator.operatorId', function() {
  const env = envWith();
  const r = env.svc._applyAttendanceBySlot('BOGUS', ctx(env));
  assert.strictEqual(code(r), 'ATTENDANCE_DECISION_INVALID');
  assert.strictEqual(env.st.events.length, 0, 'nothing at all happened');
  const env2 = envWith();
  assertMarkShape(env2.svc.markCompletedBySlot(ctx(env2, { operator: { operatorId: OP2 } })));
  assert.strictEqual(auditRows(env2)[0].operator_id, OP2);
});

// ══════════════════════════════════════════════════════════
// Slot context (6.3 step 3)
// ══════════════════════════════════════════════════════════

test('P4-b — slot context: slotId and bk must be non-empty strings; clientRequestId is diagnostics only', function() {
  [{ slot: null }, { slot: {} }, { slot: { slotId: SLOT } }, { slot: { bk: 'x' } }, { slot: { slotId: '', bk: 'x' } },
   { slot: { slotId: SLOT, bk: '' } }, { slot: { slotId: '  ', bk: 'x' } }, { slot: { slotId: SLOT, bk: '   ' } },
   { slot: { slotId: 5, bk: 'x' } }, { slot: { slotId: SLOT, bk: 5 } }, { slot: { slotId: [SLOT], bk: ['x'] } }].forEach(function(over) {
    const env = envWith();
    const r = completed(env, over);
    assert.strictEqual(code(r), 'ATTENDANCE_SLOT_CONTEXT_INVALID', JSON.stringify(over));
    assertNoStorageTouch(env, JSON.stringify(over));
  });
  const env = envWith();
  assertMarkShape(completed(env, { request: null }));
  const env2 = envWith();
  assertMarkShape(completed(env2, { request: { clientRequestId: 'x'.repeat(500) + '\u0000\u202e' } }));
  const logged = JSON.stringify(env2.st.logs);
  assert.ok(logged.indexOf('x'.repeat(65)) === -1, 'clientRequestId is capped at 64 characters');
  assert.ok(logged.indexOf('\u202e') === -1 && logged.indexOf('\\u0000') === -1, 'control and bidi characters are stripped');
});

// ══════════════════════════════════════════════════════════
// QM-16 / QM-17 — stale screen protection (bk)
// ══════════════════════════════════════════════════════════

test('QM-16 — a different bk returns ATTENDANCE_BOOKING_CHANGED: no write, REJECTED_CORRELATION_LOST audit row', function() {
  const env = envWith();
  const r = completed(env, { slot: { slotId: SLOT, bk: bkOf(env, slotRow({ phone: PHONE_B })) } });
  assert.strictEqual(code(r), 'ATTENDANCE_BOOKING_CHANGED');
  assert.strictEqual(env.st.updates.length, 0, 'no write');
  assert.strictEqual(env.st.rows[0].status, 'CONFIRMED');
  const a = auditRows(env);
  assert.strictEqual(a.length, 1);
  assert.strictEqual(a[0].outcome, 'REJECTED_CORRELATION_LOST');
  assert.strictEqual(a[0].error_code, 'ATTENDANCE_BOOKING_CHANGED');
  assert.strictEqual(a[0].from_status, 'CONFIRMED');
  assert.strictEqual(a[0].to_status, '');
  assert.strictEqual(a[0].operator_id, OP);
  assert.strictEqual(a[0].slot_id, SLOT);
  assert.strictEqual(r.error.details.auditRecorded, true);
  ['not-a-token', 'ffffffffffffffffffffffff', 'F'.repeat(24), bkOf(env, slotRow()).toUpperCase(), bkOf(env, slotRow()).slice(1)].forEach(function(bad) {
    const e2 = envWith();
    assert.strictEqual(code(completed(e2, { slot: { slotId: SLOT, bk: bad } })), 'ATTENDANCE_BOOKING_CHANGED', bad);
    assert.strictEqual(e2.st.updates.length, 0, bad);
  });
});

test('QM-17 — cancel then rebook for another patient on the same slot_id: the OLD bk is rejected', function() {
  const env = envWith();
  const seenByOperator = ctx(env);                        // the operator's screen: patient A
  env.st.rows[0] = slotRow({ status: 'FREE', patient_name: '', phone: '', calendar_event_id: '' });   // cancel (clears patient data)
  env.st.rows[0] = slotRow({ patient_name: 'Patient Beta', phone: PHONE_B, calendar_event_id: 'EVT_Q_002@google.com' }); // rebook, same slot_id
  const r = env.svc.markCompletedBySlot(seenByOperator);
  assert.strictEqual(code(r), 'ATTENDANCE_BOOKING_CHANGED');
  assert.strictEqual(env.st.rows[0].status, 'CONFIRMED', 'patient Beta must NOT be marked present');
  assert.strictEqual(env.st.updates.length, 0);
  assert.strictEqual(auditRows(env)[0].outcome, 'REJECTED_CORRELATION_LOST');
  assert.strictEqual(auditRows(env)[0].calendar_event_id, 'EVT_Q_002@google.com', 'the audit records the STORED event id of the row that was protected');
});

test('QM-17b — a rebook visible at the locked fresh read is rejected (TOCTOU)', function() {
  const env = envWith();
  const seen = ctx(env);
  // Replace the booking at the fresh-read boundary, before the identity guard runs.
  env.st.onFind = function(n, st) {
    if (n === 1) st.rows[0] = slotRow({ patient_name: 'Patient Beta', phone: PHONE_B, calendar_event_id: 'EVT_Q_002@google.com' });
  };
  const r = env.svc.markNoShowBySlot(seen);
  assert.strictEqual(code(r), 'ATTENDANCE_BOOKING_CHANGED');
  assert.strictEqual(env.st.updates.length, 0);
  assert.strictEqual(env.st.rows[0].status, 'CONFIRMED');
});

test('QM-17c — cancelled row (cleared phone) and vanished row: BOOKING_CHANGED, never an unrelated error', function() {
  const env = envWith();
  const seen = ctx(env);
  env.st.rows[0] = slotRow({ status: 'FREE', patient_name: '', phone: '', calendar_event_id: '' });
  const r = env.svc.markCompletedBySlot(seen);
  assert.strictEqual(code(r), 'ATTENDANCE_BOOKING_CHANGED');
  assert.strictEqual(auditRows(env)[0].outcome, 'REJECTED_CORRELATION_LOST');
  const env2 = envWith();
  const seen2 = ctx(env2);
  env2.st.rows = [];
  const r2 = env2.svc.markCompletedBySlot(seen2);
  assert.strictEqual(code(r2), 'ATTENDANCE_BOOKING_CHANGED');
  assert.strictEqual(r2.error.details.reason, 'SLOT_NOT_FOUND');
  assert.strictEqual(env2.st.audit.length, 0, 'a row that no longer exists is diagnosed in LOG_SYSTEM only');
  assert.ok(env2.st.logs.length >= 1);
  // A row absent at the authoritative locked fresh read is stale booking evidence:
  const env3 = envWith();
  const seen3 = ctx(env3);
  env3.st.onFind = function(n, st) { if (n === 1) st.rows = []; };
  const r3 = env3.svc.markNoShowBySlot(seen3);
  assert.strictEqual(code(r3), 'ATTENDANCE_BOOKING_CHANGED', 'SLOT_NOT_FOUND from the locked stage is mapped, not leaked');
  assert.strictEqual(r3.error.details.reason, 'SLOT_NOT_FOUND');
  assert.strictEqual(env3.st.updates.length, 0);
  assert.strictEqual(env3.st.audit.length, 0);
});

// ══════════════════════════════════════════════════════════
// QM-18 / QM-19 — idempotency and finality
// ══════════════════════════════════════════════════════════

test('QM-18 — repeating the same request: alreadyApplied, no second write, no second APPLIED row', function() {
  ['markCompletedBySlot', 'markNoShowBySlot'].forEach(function(fn) {
    const env = envWith();
    const c0 = ctx(env);
    const first = env.svc[fn](c0);
    const second = env.svc[fn](c0);                        // identical request, same (now stale-looking) screen
    assertMarkShape(first); assertMarkShape(second);
    assert.strictEqual(first.data.applied, true);
    assert.strictEqual(second.data.applied, false);
    assert.strictEqual(second.data.alreadyApplied, true);
    assert.strictEqual(second.data.auditRecorded, true);
    assert.strictEqual(env.st.updates.length, 1, 'exactly one write across both calls');
    const a = auditRows(env);
    assert.deepStrictEqual(a.map(function(x) { return x.outcome; }), ['APPLIED', 'ALREADY_APPLIED']);
    assert.strictEqual(a.filter(function(x) { return x.outcome === 'APPLIED'; }).length, 1, 'one APPLIED row only');
    assert.strictEqual(a[1].from_status, a[1].to_status, 'ALREADY_APPLIED records target -> target');
    assert.strictEqual(second.data.entry.status, first.data.status);
  });
});

test('QM-19 — the opposite decision after a final one: INVALID_TRANSITION with a rejection row, status unchanged', function() {
  [['markCompletedBySlot', 'markNoShowBySlot', 'COMPLETED'], ['markNoShowBySlot', 'markCompletedBySlot', 'NO_SHOW']].forEach(function(c) {
    const env = envWith();
    const c0 = ctx(env);
    assertMarkShape(env.svc[c[0]](c0));
    const r = env.svc[c[1]](c0);
    assert.strictEqual(code(r), 'INVALID_TRANSITION');
    assert.strictEqual(env.st.rows[0].status, c[2], 'the first final decision stands: there is no rollback path');
    assert.strictEqual(env.st.updates.length, 1);
    const a = auditRows(env);
    assert.deepStrictEqual(a.map(function(x) { return x.outcome; }), ['APPLIED', 'REJECTED_INVALID_TRANSITION']);
    assert.strictEqual(a[1].error_code, 'INVALID_TRANSITION');
    assert.strictEqual(a[1].from_status, c[2]);
    assert.strictEqual(a[1].to_status, '');
  });
});

test('QM-19b — competing commit before locked decision: same decision is idempotent; opposite decision is rejected', function() {
  [
    { winningStatus: 'COMPLETED', expected: 'ALREADY_APPLIED' },
    { winningStatus: 'NO_SHOW', expected: 'INVALID_TRANSITION' }
  ].forEach(function(c) {
    const env = envWith();
    // Model the competing transaction winning immediately before this request's
    // authoritative fresh read, while preserving the single-lock boundary.
    env.st.onFind = function(n, st) {
      if (n === 1) st.rows[0].status = c.winningStatus;
    };
    const r = env.svc.markCompletedBySlot(ctx(env, { operator: { operatorId: OP2 } }));
    if (c.expected === 'ALREADY_APPLIED') {
      assertMarkShape(r);
      assert.strictEqual(r.data.alreadyApplied, true);
      assert.deepStrictEqual(auditRows(env).map(function(x) { return x.outcome; }), ['ALREADY_APPLIED']);
    } else {
      assert.strictEqual(code(r), 'INVALID_TRANSITION');
      assert.deepStrictEqual(auditRows(env).map(function(x) { return x.outcome; }), ['REJECTED_INVALID_TRANSITION']);
    }
    assert.strictEqual(env.st.updates.length, 0, 'losing request performs no write');
  });
});

// ══════════════════════════════════════════════════════════
// QM-20 — 6B lifecycle ownership (atomic with attendance, fail closed)
// ══════════════════════════════════════════════════════════

function claim(env, state, phone) {
  env.st.props['b6_lifecycle_claim:' + (phone || PHONE)] = JSON.stringify({ ownershipState: state, operationId: 'OP_1', ownerToken: 'TOK' });
}

test('QM-20a — an active 6B claim blocks the decision without any write', function() {
  ['HELD_ACTIVE', 'HELD_UNRESOLVED', 'HELD_RECOVERY', 'RELEASE_PENDING', 'SOMETHING_NEW', undefined].forEach(function(state) {
    const env = envWith();
    claim(env, state);
    const r = completed(env);
    assert.strictEqual(code(r), 'ATTENDANCE_BLOCKED_BY_LIFECYCLE', String(state));
    assert.strictEqual(env.st.updates.length, 0, String(state) + ': no write');
    assert.strictEqual(env.st.audit.length, 0, 'a pre-lock rejection is diagnosed in LOG_SYSTEM, not audited');
    assert.ok(env.st.logs.length >= 1);
    assert.strictEqual(env.st.atomicCalls, 1, 'ownership arbitration runs inside the slot lock');
  });
});

test('QM-20b — released/none claim states and claims of OTHER patients do not block', function() {
  ['RELEASED', 'NONE'].forEach(function(state) {
    const env = envWith(); claim(env, state);
    assertMarkShape(completed(env));
  });
  const env = envWith(); claim(env, 'HELD_ACTIVE', PHONE_B);
  assertMarkShape(completed(env));
});

test('QM-20c — failing to READ the lifecycle state fails closed (no write)', function() {
  const malformed = envWith(); malformed.st.props['b6_lifecycle_claim:' + PHONE] = '{not json';
  const r1 = completed(malformed);
  assert.strictEqual(code(r1), 'ATTENDANCE_LIFECYCLE_CHECK_FAILED');
  assert.ok(!r1.ok, 'malformed ownership evidence must fail closed');
  assert.strictEqual(r1.error.details.reason, 'OWNERSHIP_READ_FAILED',
    'the service-level failure must preserve the ownership read diagnostic');
  assert.strictEqual(r1.error.details.ownershipErrorCode, 'B6_OWNERSHIP_MALFORMED');
  assert.strictEqual(malformed.st.updates.length, 0, 'malformed ownership evidence cannot permit attendance');
  assert.strictEqual(malformed.st.updates.length, 0);

  const busy = envWith(); busy.st.lockBusyOnAcquire = 1;      // the single shared ScriptLock times out
  const r2 = completed(busy);
  assert.strictEqual(code(r2), 'LOCK_TIMEOUT');
  assert.strictEqual(busy.st.updates.length, 0);

  const unreadable = envWith(); unreadable.st.findFailOnCall = 1;   // fresh slot read fails under the lock
  const r3 = completed(unreadable);
  assert.ok(!r3.ok, 'a failed fresh read must reject attendance');
  assert.strictEqual(unreadable.st.updates.length, 0);
  [malformed, busy, unreadable].forEach(function(e) { assert.strictEqual(e.st.audit.length, 0); });
});

test('QM-20c2 — missing patient phone cannot bypass B6 ownership; fail closed before any attendance write', function() {
  const env = envWith([slotRow({ phone: '' })]);
  // B6 can persist a claim for a malformed/legacy CONFIRMED row with an empty phone.
  // The attendance path must not skip ownership arbitration for that row.
  env.st.props['b6_lifecycle_claim:'] = JSON.stringify({
    ownershipState: 'HELD_ACTIVE', operationId: 'OP_EMPTY_PHONE', ownerToken: 'TOK_EMPTY_PHONE'
  });
  const result = completed(env);
  assert.strictEqual(code(result), 'ATTENDANCE_LIFECYCLE_CHECK_FAILED');
  assert.strictEqual(result.error.details.reason, 'OWNERSHIP_IDENTITY_MISSING');
  assert.strictEqual(env.st.updates.length, 0, 'missing identity cannot permit an attendance write');
  assert.strictEqual(env.st.audit.length, 0, 'no successful or rejection audit without a verifiable patient identity');
});

test('QM-20d — lifecycle claim observed at the locked decision point blocks attendance', function() {
  const env = envWith();
  // Inject a claim before the in-lock ownership read. In production, claim
  // acquisition uses the same ScriptLock and cannot interleave with this section.
  env.st.onFind = function(call) { if (call === 1) claim(env, 'HELD_ACTIVE'); };
  const r = completed(env);
  assert.strictEqual(code(r), 'ATTENDANCE_BLOCKED_BY_LIFECYCLE');
  assert.strictEqual(env.st.updates.length, 0);
  assert.strictEqual(env.st.audit.length, 0);
  assert.strictEqual(env.st.lockAcquires, 1);
});
 
test('QM-20e — a competing B6 claim acquisition cannot interleave with the attendance ScriptLock', function() {
  const env = envWith();
  let claimAttempt = null;

  // Simulate a B6 command attempting to acquire ownership while attendance
  // already holds the global ScriptLock. The real repository method must be
  // rejected at Lock.runExclusive, before it can read or persist a claim.
  env.st.onFind = function(call) {
    if (call === 1) {
      claimAttempt = env.sandbox.AppointmentRepository.acquireB6LifecycleOwnership(PHONE, 'CANCEL');
    }
  };

  const attendance = completed(env);
  assertMarkShape(attendance);
  assert.strictEqual(claimAttempt.ok, false);
  assert.strictEqual(claimAttempt.error.code, 'LOCK_TIMEOUT');
  assert.strictEqual(env.st.props['b6_lifecycle_claim:' + PHONE], undefined);
  assert.strictEqual(env.st.updates.length, 1);
  assert.strictEqual(env.st.lockAcquires, 2, 'one attendance lock plus one rejected competing acquisition');
});

// ══════════════════════════════════════════════════════════
// QM-21 — post-write verification (F-14)
// ══════════════════════════════════════════════════════════

test('QM-21a — a write that reports success but is not persisted: ATTENDANCE_WRITE_NOT_CONFIRMED, no APPLIED row', function() {
  const env = envWith();
  env.st.swallowWrite = true;
  const r = completed(env);
  assert.strictEqual(code(r), 'ATTENDANCE_WRITE_NOT_CONFIRMED');
  assert.strictEqual(r.error.details.reason, 'STATUS_MISMATCH');
  assert.strictEqual(r.error.details.expectedStatus, 'COMPLETED');
  assert.strictEqual(r.error.details.observedStatus, 'CONFIRMED');
  assert.strictEqual(env.st.audit.length, 0, 'no APPLIED row (and no rejection row)');
  assert.strictEqual(env.st.rows[0].status, 'CONFIRMED');
  const diag = JSON.stringify(env.st.logs);
  assert.ok(diag.indexOf('ATTENDANCE_WRITE_NOT_CONFIRMED') !== -1, 'diagnosed in LOG_SYSTEM');
  assert.ok(diag.indexOf('STATUS_MISMATCH') !== -1, 'with the reason');
});

test('QM-21b — read-back failure modes: unreadable, row missing, booking differs', function() {
  const unreadable = envWith(); unreadable.st.findFailOnCall = 2;
  const r1 = completed(unreadable);
  assert.strictEqual(code(r1), 'ATTENDANCE_WRITE_NOT_CONFIRMED');
  assert.strictEqual(r1.error.details.reason, 'VERIFY_READ_FAILED');
  assert.strictEqual(unreadable.st.audit.length, 0);

  const missing = envWith(); missing.st.onFind = function(n, st) { if (n === 2) st.rows = []; };
  const r2 = completed(missing);
  assert.strictEqual(r2.error.details.reason, 'ROW_MISSING');
  assert.strictEqual(missing.st.audit.length, 0);

  const other = envWith();
  other.st.onFind = function(n, st) { if (n === 2) st.rows[0].phone = PHONE_B; };
  const r3 = completed(other);
  assert.strictEqual(r3.error.details.reason, 'BOOKING_MISMATCH');
  assert.strictEqual(other.st.audit.length, 0);
  [r1, r2, r3].forEach(function(r) { assert.strictEqual(code(r), 'ATTENDANCE_WRITE_NOT_CONFIRMED'); });
});

test('QM-21c — after an unconfirmed (but persisted) write, a retry is safe: alreadyApplied, still one write', function() {
  const env = envWith();
  env.st.findFailOnCall = 2;                                          // verification read fails; the write DID persist
  const c0 = ctx(env);
  assert.strictEqual(code(env.svc.markCompletedBySlot(c0)), 'ATTENDANCE_WRITE_NOT_CONFIRMED');
  assert.strictEqual(env.st.rows[0].status, 'COMPLETED');
  const retry = env.svc.markCompletedBySlot(c0);
  assertMarkShape(retry);
  assert.strictEqual(retry.data.alreadyApplied, true);
  assert.strictEqual(env.st.updates.length, 1);
  assert.deepStrictEqual(auditRows(env).map(function(x) { return x.outcome; }), ['ALREADY_APPLIED'],
    'RESIDUAL (see delivery report): M1 counts APPLIED rows, so this attendance needs the daily audit-vs-sheet comparison (10.3) to be reconciled');
});

// ══════════════════════════════════════════════════════════
// QM-22 — audit append failure
// ══════════════════════════════════════════════════════════

test('QM-22 — audit append failure after a good write: success with auditRecorded=false and a diagnostic', function() {
  const env = envWith();
  env.st.auditFail = true;
  const r = completed(env);
  assertMarkShape(r);
  assert.strictEqual(r.data.applied, true);
  assert.strictEqual(r.data.auditRecorded, false);
  assert.strictEqual(env.st.rows[0].status, 'COMPLETED', 'the decision stands');
  assert.strictEqual(env.st.audit.length, 0);
  const diag = JSON.stringify(env.st.logs);
  assert.ok(diag.indexOf('auditFailure') !== -1 && diag.indexOf('APPEND_FAILED') !== -1, 'the audit failure is diagnosed');
  const rejected = envWith([slotRow({ status: 'COMPLETED' })]);
  rejected.st.auditFail = true;
  const r2 = noShow(rejected);
  assert.strictEqual(code(r2), 'INVALID_TRANSITION');
  assert.strictEqual(r2.error.details.auditRecorded, false);
});

// ══════════════════════════════════════════════════════════
// QM-23 — audit row shape (D8 / D9)
// ══════════════════════════════════════════════════════════

test('QM-23 — audit rows: operator_id=queue:<id>, STORED calendar_event_id, empty calendar_id, existing vocabulary only', function() {
  const VOCAB = ['APPLIED', 'ALREADY_APPLIED', 'REJECTED_INVALID_TRANSITION', 'REJECTED_CORRELATION_LOST'];
  const env = envWith();
  const c0 = ctx(env);
  env.svc.markCompletedBySlot(c0);                                    // APPLIED
  env.svc.markCompletedBySlot(c0);                                    // ALREADY_APPLIED
  env.svc.markNoShowBySlot(c0);                                       // REJECTED_INVALID_TRANSITION
  env.svc.markCompletedBySlot(ctx(env, { slot: { slotId: SLOT, bk: 'stale-token' } }));   // REJECTED_CORRELATION_LOST
  const rows = auditRows(env);
  assert.deepStrictEqual(rows.map(function(r) { return r.outcome; }), ['APPLIED', 'ALREADY_APPLIED', 'REJECTED_INVALID_TRANSITION', 'REJECTED_CORRELATION_LOST']);
  rows.forEach(function(r) {
    assert.strictEqual(r.operator_id, OP);
    assert.strictEqual(r.calendar_event_id, EVENT, 'the value stored on the row');
    assert.strictEqual(r.calendar_id, '', 'the Queue path never resolves a calendar');
    assert.strictEqual(r.slot_id, SLOT);
    assert.ok(VOCAB.indexOf(r.outcome) !== -1, 'outcome from the existing vocabulary');
    assert.strictEqual(Object.prototype.toString.call(r.timestamp), '[object Date]', 'timestamp comes from Clock.now()');
    assert.strictEqual(r.timestamp.getTime(), NOW_MS);
  });
  assert.deepStrictEqual(jsonClone([rows[0].decision, rows[0].from_status, rows[0].to_status, rows[0].error_code]), ['MARK_COMPLETED', 'CONFIRMED', 'COMPLETED', '']);
  assert.deepStrictEqual(jsonClone([rows[1].from_status, rows[1].to_status, rows[1].error_code]), ['COMPLETED', 'COMPLETED', '']);
  assert.deepStrictEqual(jsonClone([rows[2].decision, rows[2].from_status, rows[2].to_status, rows[2].error_code]), ['MARK_NO_SHOW', 'COMPLETED', '', 'INVALID_TRANSITION']);
  assert.deepStrictEqual(jsonClone(env.sandbox.AttendanceAuditRepository.HEADERS),
    ['operator_id', 'calendar_event_id', 'calendar_id', 'slot_id', 'decision', 'from_status', 'to_status', 'outcome', 'error_code', 'timestamp'],
    'no column was added, renamed or removed');
  const stuck = envWith([slotRow({ calendar_event_id: '' })]);       // F-12: confirmed booking whose calendar event was never created
  assertMarkShape(completed(stuck));
  assert.strictEqual(auditRows(stuck)[0].calendar_event_id, '', 'a stuck booking can still be marked, with an empty stored event id');
});

// ══════════════════════════════════════════════════════════
// QM-24 — M1 metrics parity with the Calendar add-on path
// ══════════════════════════════════════════════════════════

test('QM-24 — the same decisions via the Calendar add-on and via the Queue give identical M1 metrics', function() {
  const P = { start: new Date(2026, 7, 24, 0, 0).getTime(), end: new Date(2026, 7, 25, 0, 0).getTime() };
  function seed(env) {
    env.st.rows = [1, 2, 3, 4, 5].map(function(i) {
      return slotRow({ slot_id: 'SLT_P' + i, sort_key: '2026082414' + ('0' + i).slice(-2), time: '14:0' + i, phone: '96470000000' + i,
        patient_name: 'Patient ' + i, calendar_event_id: 'EVT_P' + i + '@google.com' });
    });
  }
  const steps = [[1, 'C'], [2, 'C'], [3, 'N'], [4, 'C'], [4, 'C'], [4, 'N'], [5, 'N']];
  const A = createEnv({ metrics: true }); seed(A);
  const B = createEnv({ metrics: true }); seed(B);
  const outA = [], outB = [];
  steps.forEach(function(s) {
    const slot = 'SLT_P' + s[0];
    const calendarCtx = { operator: { operatorId: 'doctor.test@hamzawe.clinic' }, deployment: { trustedOperatorEmail: 'doctor.test@hamzawe.clinic' },
      calendarEvent: { eventId: 'EVT_P' + s[0], calendarId: 'CAL_DEFAULT' } };
    const rA = s[1] === 'C' ? A.svc.markCompleted(calendarCtx) : A.svc.markNoShow(calendarCtx);
    const rowB = B.st.rows.find(function(r) { return r.slot_id === slot; });
    const queueCtx = { operator: { operatorId: OP }, deployment: { trustedQueueOperators: [OP] }, slot: { slotId: slot, bk: bkOf(B, rowB) }, request: { clientRequestId: 'r' } };
    const rB = s[1] === 'C' ? B.svc.markCompletedBySlot(queueCtx) : B.svc.markNoShowBySlot(queueCtx);
    outA.push(rA.ok ? (rA.data.applied ? 'applied' : 'already') : rA.error.code);
    outB.push(rB.ok ? (rB.data.applied ? 'applied' : 'already') : rB.error.code);
  });
  assert.deepStrictEqual(outA, outB, 'same decision outcomes, step by step: ' + JSON.stringify(outA));
  assert.deepStrictEqual(outA, ['applied', 'applied', 'applied', 'applied', 'already', 'INVALID_TRANSITION', 'applied']);
  assert.deepStrictEqual(jsonClone(A.st.rows.map(function(r) { return r.status; })), jsonClone(B.st.rows.map(function(r) { return r.status; })));
  assert.deepStrictEqual(auditRows(A).map(function(r) { return [r.slot_id, r.decision, r.from_status, r.to_status, r.outcome, r.error_code].join('|'); }),
    auditRows(B).map(function(r) { return [r.slot_id, r.decision, r.from_status, r.to_status, r.outcome, r.error_code].join('|'); }),
    'audit rows are identical except the identity columns');
  ['COMPLETED_APPOINTMENTS', 'NO_SHOW_APPOINTMENTS'].forEach(function(metric) {
    const mA = jsonClone(A.sandbox.MetricsService.calculate(metric, P));
    const mB = jsonClone(B.sandbox.MetricsService.calculate(metric, P));
    assert.strictEqual(mA.ok, true, metric + ' must be computable on the Calendar path: ' + JSON.stringify(mA.error));
    assert.strictEqual(mB.ok, true, metric + ' must be computable on the Queue path: ' + JSON.stringify(mB.error));
    delete mA.data.evaluatedAt; delete mB.data.evaluatedAt;        // wall-clock stamp
    assert.strictEqual(JSON.stringify(mA), JSON.stringify(mB), metric + ' identical across paths');
    assert.strictEqual(mB.data.status, 'AVAILABLE');
  });
  const completedMetric = B.sandbox.MetricsService.calculate('COMPLETED_APPOINTMENTS', P);
  const noShowMetric = B.sandbox.MetricsService.calculate('NO_SHOW_APPOINTMENTS', P);
  assert.strictEqual(completedMetric.data.value, 3, 'COMPLETED counts APPLIED rows only (duplicates and rejections excluded)');
  assert.strictEqual(noShowMetric.data.value, 2);
});

// ══════════════════════════════════════════════════════════
// QM-25 — LOCK_TIMEOUT
// ══════════════════════════════════════════════════════════

test('QM-25 — LOCK_TIMEOUT on the slot lock is reported, has no side effect, and the retry succeeds once', function() {
  const env = envWith();
  env.st.lockBusyOnAcquire = 1;                                       // the single shared ScriptLock is busy
  const c0 = ctx(env);
  const r = env.svc.markCompletedBySlot(c0);
  assert.strictEqual(code(r), 'LOCK_TIMEOUT');
  assert.strictEqual(env.st.updates.length, 0, 'nothing written');
  assert.strictEqual(env.st.audit.length, 0, 'nothing audited');
  assert.strictEqual(env.st.rows[0].status, 'CONFIRMED');
  assert.strictEqual(env.st.inLock, false, 'the lock state is clean');
  env.st.lockBusyOnAcquire = 0;
  const retry = env.svc.markCompletedBySlot(c0);
  assertMarkShape(retry);
  assert.strictEqual(retry.data.applied, true);
  assert.strictEqual(env.st.updates.length, 1);
  assert.deepStrictEqual(auditRows(env).map(function(x) { return x.outcome; }), ['APPLIED']);
});

// ══════════════════════════════════════════════════════════
// QM-26 + locking and I/O rules
// ══════════════════════════════════════════════════════════

test('QM-26a — no Calendar call anywhere in the Queue path (runtime, every outcome)', function() {
  const scenarios = [
    function(e) { return completed(e); },
    function(e) { return noShow(e); },
    function(e) { const c = ctx(e); e.svc.markCompletedBySlot(c); return e.svc.markCompletedBySlot(c); },
    function(e) { return completed(e, { slot: { slotId: SLOT, bk: 'stale' } }); },
    function(e) { e.st.swallowWrite = true; return completed(e); },
    function(e) { claim(e, 'HELD_ACTIVE'); return completed(e); },
    function(e) { return completed(e, { operator: { operatorId: 'queue:zz99' } }); }
  ];
  scenarios.forEach(function(run, i) {
    const env = envWith();
    run(env);
    assert.strictEqual(env.st.calendarCalls, 0, 'scenario ' + i);
    assert.ok(!env.st.events.some(function(e) { return e.op === 'Calendar.Events.get'; }), 'scenario ' + i);
  });
});

test('QM-26b — structural: no Calendar / UrlFetch / Date / Math.random / logging primitives in the Queue path', function() {
  const env = createEnv();
  const src = stripComments([env.svc.markCompletedBySlot, env.svc.markNoShowBySlot, env.svc._applyAttendanceBySlot,
    env.svc._validateQueueOperator, env.svc._validateQueueSlotContext, env.svc._checkLifecycleOwnershipWithinScriptLock, env.svc._commitAndAudit].map(String).join('\n'));
  assert.ok(!/CalendarApp|CalendarRepository|GoogleCalendar|Calendar\.Events|UrlFetchApp|resolveAppointmentEventIdentity/.test(src), 'no Calendar');
  assert.ok(!/new\s+Date|Date\.now|Math\.random|console\.|Logger\./.test(src), 'no time source other than Clock, no randomness, no console');
  assert.ok(/getB6LifecycleOwnershipWithinScriptLock\(/.test(src) && /QueueBookingToken\.compute\(/.test(src) && /constantTimeEqual\(/.test(src));
  assert.ok(!/getB6LifecycleOwnership\(/.test(src), 'must not reacquire ScriptLock from inside the atomic callback');
  const orchestrator = stripComments([env.svc._applyAttendanceBySlot, env.svc._validateQueueOperator, env.svc._validateQueueSlotContext].map(String).join('\n'));
  assert.ok(!/\bphone\b/.test(orchestrator), 'the orchestrator and the validators never touch the phone');
});

test('P4-c — locking: no I/O while the ScriptLock is held except the fresh row read and the single status write', function() {
  const env = envWith();
  assertMarkShape(completed(env));
  const inside = env.st.events.filter(function(e) { return e.inLock && e.op !== 'lock.wait' && e.op !== 'lock.release'; }).map(function(e) { return e.op; });
  const allowed = ['findRowByColumn', 'updateRowByColumn', 'Properties.getProperty'];
  inside.forEach(function(op) { assert.ok(allowed.indexOf(op) !== -1, 'unexpected I/O under the lock: ' + op); });
  assert.deepStrictEqual(inside, ['findRowByColumn', 'Properties.getProperty', 'updateRowByColumn'],
    'one ScriptLock contains the fresh slot read, B6 claim read, and single status write');
  ['appendRows', 'appendRow', 'getHeaders', 'getOrCreateSheet', 'Calendar.Events.get'].forEach(function(op) {
    assert.ok(!env.st.events.some(function(e) { return e.op === op && e.inLock; }), op + ' must never run under the lock');
  });
});

test('P4-d — call order and cost: one lock (fresh row + claim read + write), verify read, audit, log; 2 reads, 0 scans', function() {
  const env = envWith();
  assertMarkShape(completed(env));
  const seq = ops(env).filter(function(o) { return ['findRowByColumn', 'lock.wait', 'lock.release', 'updateRowByColumn', 'appendRows', 'appendRow'].indexOf(o) !== -1; });
  assert.deepStrictEqual(seq, ['lock.wait', 'findRowByColumn', 'updateRowByColumn', 'lock.release', 'findRowByColumn', 'appendRows', 'appendRow']);
  assert.strictEqual(env.st.findCalls, 2, 'locked fresh read and post-write verification read');
  assert.strictEqual(ops(env).filter(function(o) { return o === 'queryRows'; }).length, 0, 'the Queue path never scans the Availability sheet');
});

// ══════════════════════════════════════════════════════════
// Privacy: no phone / name in results, logs or audit
// ══════════════════════════════════════════════════════════

test('P4-e — no phone number or patient name in failure results, LOG_SYSTEM or the audit sheet', function() {
  const runs = [
    function(e) { return completed(e); },
    function(e) { claim(e, 'HELD_ACTIVE'); return completed(e); },
    function(e) { return completed(e, { slot: { slotId: SLOT, bk: 'stale' } }); },
    function(e) { e.st.swallowWrite = true; return completed(e); },
    function(e) { e.st.auditFail = true; return completed(e); },
    function(e) { e.svc.markNoShowBySlot(ctx(e)); return completed(e); },
    function(e) { e.st.props['b6_lifecycle_claim:' + PHONE] = '{broken'; return completed(e); }
  ];
  runs.forEach(function(run, i) {
    const env = envWith();
    const r = run(env);
    if (!r.ok) {
      const text = JSON.stringify(r.error);
      assert.ok(text.indexOf(PHONE) === -1 && text.indexOf(NAME) === -1, 'scenario ' + i + ': failure result must not carry PII: ' + text);
    }
    const logged = JSON.stringify(env.st.logs) + JSON.stringify(env.st.audit);
    assert.ok(logged.indexOf(PHONE) === -1, 'scenario ' + i + ': phone leaked into logs/audit');
    assert.ok(logged.indexOf(NAME) === -1, 'scenario ' + i + ': patient name leaked into logs/audit');
  });
});

// ══════════════════════════════════════════════════════════
// P2 <-> P4 contract alignment and misc
// ══════════════════════════════════════════════════════════

test('P4-f — the Queue operator id shape matches P2 (QueueOperatorRepository) when P2 is present', function() {
  const env = createEnv();
  const mine = env.svc.QUEUE_OPERATOR_ID_PATTERN.source;
  assert.strictEqual(mine, '^queue:[a-z0-9_-]{2,20}$');
  if (!HAS_P2_REPO) { console.log('       (P2 not in this tree: alignment check skipped)'); return; }
  const src = fs.readFileSync(path.join(ROOT, 'Repositories/QueueOperatorRepository.js'), 'utf8');
  const m = src.match(/OPERATOR_ID_PATTERN:\s*\/\^(.+?)\$\//);
  assert.ok(m, 'P2 pattern found');
  assert.strictEqual(mine, '^queue:' + m[1] + '$', 'P2 builds operatorId as queue:<id> with this exact id grammar');
});

test('P4-g — slotId with regex/control characters is treated as data (no injection into the read path)', function() {
  const env = envWith();
  ['SLT_.*', "SLT_Q_001' OR '1'='1", 'SLT_Q_001\u0000', '../../etc/passwd'].forEach(function(evil) {
    const r = completed(env, { slot: { slotId: evil, bk: bkOf(env, slotRow()) } });
    assert.strictEqual(code(r), 'ATTENDANCE_BOOKING_CHANGED', evil);
    assert.strictEqual(env.st.updates.length, 0);
  });
  assert.strictEqual(env.st.rows[0].status, 'CONFIRMED');
});

// ══════════════════════════════════════════════════════════
// Mutation controls: the suite must notice deliberately broken variants
// ══════════════════════════════════════════════════════════

function mutant(label, from, to, detect) {
  test('MUT-' + label, function() {
    const original = fs.readFileSync(path.join(ROOT, 'Application/AttendanceService.js'), 'utf8');
    assert.ok(original.indexOf(from) !== -1, 'mutation anchor must exist: ' + from);
    const mutate = function(src) { return src.replace(from, to); };
    assert.strictEqual(detect(mutate), true, 'the suite would NOT notice this defect: ' + label);
  });
}
function mutEnv(mutate, rows) { return envWith(rows, { mutate: mutate }); }

mutant('bk guard removed (stale screens accepted)',
  "if (observed === null || observed === '' || QueueCrypto.constantTimeEqual(observed, expectedBk) !== true) {", 'if (false) {',
  function(mutate) {
    // Even if the post-write verification would later object, the stale screen must never have been WRITTEN.
    const e = mutEnv(mutate); completed(e, { slot: { slotId: SLOT, bk: 'stale' } });
    return e.st.updates.length > 0 || e.st.rows[0].status !== 'CONFIRMED';
  });

mutant('StateMachine verdict ignored (final states can be overwritten)',
  'if (!transition.ok) return transition;', '',
  function(mutate) { const e = mutEnv(mutate, [slotRow({ status: 'COMPLETED' })]); noShow(e); return e.st.rows[0].status === 'NO_SHOW'; });

mutant('idempotency removed (repeat is rejected instead of alreadyApplied)',
  'if (fresh.status === spec.target) {', 'if (false) {',
  function(mutate) { const e = mutEnv(mutate); const c = ctx(e); e.svc.markCompletedBySlot(c); const r = e.svc.markCompletedBySlot(c); return !(r.ok && r.data.alreadyApplied); });

mutant('6B claim ignored',
  'var claim = ownership.data;', 'var claim = null;',
  function(mutate) { const e = mutEnv(mutate); claim(e, 'HELD_ACTIVE'); return completed(e).ok === true; });

mutant('post-write verification skipped',
  "if (outcome === AttendanceService._AUDIT_OUTCOMES.APPLIED && typeof spec.verify === 'function') {", 'if (false) {',
  function(mutate) { const e = mutEnv(mutate); e.st.swallowWrite = true; const r = completed(e); return r.ok === true && auditRows(e).some(function(a) { return a.outcome === 'APPLIED'; }); });

mutant('operator membership not checked',
  'if (trusted.indexOf(operatorId) === -1) {', 'if (false) {',
  function(mutate) { const e = mutEnv(mutate); return completed(e, { operator: { operatorId: 'queue:zz99' } }).ok === true; });

mutant('empty trust policy not detected',
  'if (trusted.length === 0) {', 'if (false) {',
  function(mutate) { const e = mutEnv(mutate); return code(completed(e, { deployment: { trustedQueueOperators: [] } })) !== 'ATTENDANCE_TRUST_POLICY_UNCONFIGURED'; });

mutant('audit records the phone instead of the stored event id',
  "calendarEventId: (stored === undefined || stored === null) ? '' : String(stored),", 'calendarEventId: String(freshSlot.phone),',
  function(mutate) { const e = mutEnv(mutate); completed(e); return auditRows(e)[0].calendar_event_id !== EVENT; });

mutant('a Calendar call sneaks into the Queue path',
  '// 4-7. Arbitrate lifecycle ownership and attendance in the SAME ScriptLock', "Calendar.Events.get('x', 'y');",
  function(mutate) { const e = mutEnv(mutate); completed(e); return e.st.calendarCalls > 0; });

mutant('pre-check failure treated as clear (fails open)',
  "if (!ownership.ok) {\n      return Result.fail(\n        'ATTENDANCE_LIFECYCLE_CHECK_FAILED',", "if (false) {\n      return Result.fail(\n        'ATTENDANCE_LIFECYCLE_CHECK_FAILED',",
  function(mutate) { const e = mutEnv(mutate); e.st.props['b6_lifecycle_claim:' + PHONE] = '{broken'; return completed(e).ok === true; });

// ── Runner ──

console.log('mode: P1 booking-token modules = ' + (REAL_P1 ? 'REAL (Application/QueueBookingToken.js + Infrastructure/QueueCrypto.js)' : 'TEST DOUBLES (P1 not in this tree)'));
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
