/**
 * HardeningQM1Integration.test.js
 * QM-1 — اختبار التكامل على الشجرة المدمجة (P1 + P2 + P3 + P4 + P5 + P6).
 *
 * يشغّل الصفحة الحقيقية QueueUI.html (P6) فوق دوال QUEUE_* الحقيقية (P5) وخدمات P1..P4
 * الحقيقية (Crypto/Cache/Token، الوصول والمشغّلون، اللوحة، الحضور) على أوراق في الذاكرة:
 *   • DOM مُحاكى ومؤقتات وهمية لجهة الواجهة؛
 *   • google.script.run شيم يمرّر الاستدعاءات إلى الدوال العامة الحقيقية بنسخ JSON
 *     (كما تفعل المنصة) وبزمن استجابة وهمي؛
 *   • مراقِبات (tripwires) تفشل عند أي لمسة لـ CalendarApp أو UrlFetchApp أو SpreadsheetApp.
 *
 * يغطي ما لا تستطيعه اختبارات الحزم منفردة: تفاهم الواجهة مع الخادم الحقيقي (أسماء الدوال،
 * شكل المغلّف، شكل entry، retryAfterSec، رموز الأخطاء)، وسلامة الشجرة المدمجة
 * (الملفات المحمية، أسماء المساحة العامة، ربط الصفحة، تغطية CI).
 *
 * التشغيل:  TZ=Asia/Baghdad node tests/HardeningQM1Integration.test.js
 */

const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const SharedMockServer = require('./qm1/SharedMockServer');

const ROOT = path.resolve(__dirname, '..');
const DAY = '20260904';
const NOW_MS = Date.parse('2026-09-04T13:30:00.000Z');          // 16:30 بتوقيت العيادة
const OWNER_EMAIL = 'owner@example.com';
const PIN_1 = '246810';
const UI_HTML = fs.readFileSync(path.join(ROOT, 'QueueUI.html'), 'utf8');
const UI_SCRIPT = /<script>([\s\S]*?)<\/script>/.exec(UI_HTML)[1];

const AVAILABILITY_HEADERS = ['slot_id', 'date', 'time', 'sort_key', 'status', 'is_available', 'patient_name', 'phone',
  'calendar_event_id', 'Reminder_sent', 'whatsapp_message_id', 'reserved_until', 'reserved_until_unix'];
const AUDIT_HEADERS = ['operator_id', 'calendar_event_id', 'calendar_id', 'slot_id', 'decision', 'from_status', 'to_status', 'outcome', 'error_code', 'timestamp'];
const DEFAULT_SETTINGS = { work_start: '16:00', work_end: '20:00', 'Slot Duration (min)': 15 };
const REAL_FILES = [
  'Result.js', 'Config.js', 'Utils/LegacySlotTimeParser.js', 'Utils/DateUtils.js', 'Infrastructure/QueueCrypto.js', 'Infrastructure/QueueCache.js',
  'Infrastructure/QueueOwnerContext.js', 'Infrastructure/Lock.js', 'LogRepository.js', 'Repositories/SlotRepository.js', 'SettingsRepository.js',
  'Repositories/AttendanceAuditRepository.js', 'Repositories/AttendanceAuditReadRepository.js', 'Repositories/QueueOperatorRepository.js',
  'BusNumberCalculator.js', 'Application/QueueBookingToken.js', 'Application/QueueBoardService.js', 'Application/QueueAccessService.js', 'QueueWebApp.js',
  'StateMachine.js', 'Domain/Validators.js', 'AppointmentRepository.js', 'Application/AttendanceService.js'
];
const TRIPWIRES = ['CalendarApp', 'GoogleCalendar', 'CalendarRepository', 'UrlFetchApp', 'SpreadsheetApp', 'Logger'];

const tests = [];
function test(name, fn) { tests.push({ name: name, fn: fn }); }
function plain(v) { return v === undefined ? undefined : JSON.parse(JSON.stringify(v)); }
function pad(n, w) { return String(n).padStart(w, '0'); }
function toSignedBytes(b) { return Array.from(b, function(x) { return x > 127 ? x - 256 : x; }); }

// ═════════════════════════════════════════════════════════════
// الخادم الحقيقي في vm (Apps Script مُحاكى: أوراق وخصائص وقفل وكاش وجلسة)
// ═════════════════════════════════════════════════════════════

let slotSeq = 0;
function slotRow(time, status, over) {
  slotSeq += 1;
  return Object.assign({ slot_id: 'SLT_' + pad(slotSeq, 4), date: '2026-09-04', time: time, sort_key: DAY + time.replace(':', ''), status: status, is_available: true,
    patient_name: '', phone: '', calendar_event_id: '', Reminder_sent: '', whatsapp_message_id: '', reserved_until: '', reserved_until_unix: '' }, over || {});
}
function person(n) { var c = pad(n, 3); return { patient_name: 'مراجع ' + n, phone: '9647700000' + c, calendar_event_id: 'EVT_' + c }; }
function dayRows() {
  return [
    slotRow('16:00', 'CONFIRMED', Object.assign(person(1), { slot_id: 'SLT_A' })),
    slotRow('16:15', 'CONFIRMED', Object.assign(person(2), { slot_id: 'SLT_B' })),
    slotRow('16:30', 'CONFIRMED', Object.assign(person(3), { slot_id: 'SLT_C' })),
    slotRow('16:45', 'COMPLETED', Object.assign(person(4), { slot_id: 'SLT_D' })),
    slotRow('17:00', 'FREE', { slot_id: 'SLT_E' })
  ];
}

function makeTripwire(name, state) {
  return new Proxy(function() {}, {
    get: function(t, prop) { if (prop === Symbol.toPrimitive || prop === 'then') return undefined; state.forbidden.push(name + '.' + String(prop)); throw new Error('FORBIDDEN_TOUCH: ' + name + '.' + String(prop)); },
    apply: function() { state.forbidden.push(name + '()'); throw new Error('FORBIDDEN_CALL: ' + name); }
  });
}

function createServer() {
  const state = { nowMs: NOW_MS, props: {}, cache: {}, activeEmail: OWNER_EMAIL, effectiveEmail: OWNER_EMAIL, lockFail: false, auditFail: false, swallowWrite: false,
    sheets: { Availability: { headers: AVAILABILITY_HEADERS.slice(), rows: [] }, Settings: { headers: Object.keys(DEFAULT_SETTINGS), rows: [Object.assign({}, DEFAULT_SETTINGS)] },
      ATTENDANCE_AUDIT: { headers: AUDIT_HEADERS.slice(), rows: [] } },
    logRows: [], forbidden: [], console: 0, writes: [], html: { files: [], titles: [], metas: [] }, texts: [], envelopes: [] };
  const numbered = function(n) { return state.sheets[n].rows.map(function(r, i) { return Object.assign({}, r, { _rowNumber: i + 2 }); }); };
  const sheets = {
    getAllRows: function(n) { return numbered(n); },
    queryRows: function(n, p) { return numbered(n).filter(p); },
    findRowByColumn: function(n, c, v) { return numbered(n).filter(function(r) { return String(r[c]) === String(v); })[0] || null; },
    getHeaders: function(n) { return state.sheets[n].headers.slice(); },
    updateRowByColumn: function(n, c, v, f) {
      if (n !== 'Availability') { state.writes.push('updateRowByColumn:' + n); throw new Error('READ_ONLY_VIOLATION'); }
      const row = state.sheets.Availability.rows.filter(function(r) { return String(r[c]) === String(v); })[0];
      if (!row) return false;
      if (state.swallowWrite) return true;
      Object.keys(f).forEach(function(k) { if (AVAILABILITY_HEADERS.indexOf(k) !== -1) row[k] = f[k]; });
      return true;
    },
    appendRows: function(n, rows) {
      if (n !== 'ATTENDANCE_AUDIT') { state.writes.push('appendRows:' + n); throw new Error('READ_ONLY_VIOLATION'); }
      if (state.auditFail) return sb.Result.fail('APPEND_FAILED', 'injected audit failure');
      rows.forEach(function(vals) { const o = {}; sb.AttendanceAuditRepository.HEADERS.forEach(function(h, i) { o[h] = vals[i]; }); state.sheets.ATTENDANCE_AUDIT.rows.push(o); });
      return sb.Result.ok({ inserted: rows.length });
    },
    getOrCreateSheet: function() {},
    appendRow: function(n, entry) { if (n !== 'SYSTEM_LOG') { state.writes.push('appendRow:' + n); throw new Error('READ_ONLY_VIOLATION'); } state.logRows.push(plain(entry)); }
  };
  const props = { getProperty: function(k) { return Object.prototype.hasOwnProperty.call(state.props, k) ? state.props[k] : null; }, setProperty: function(k, v) { state.props[k] = String(v); } };
  const sb = {
    GoogleSheets: new Proxy(sheets, { get: function(t, p) { if (Object.prototype.hasOwnProperty.call(t, p)) return t[p]; return function() { state.writes.push(String(p)); throw new Error('READ_ONLY_VIOLATION: ' + String(p)); }; } }),
    ULID: { generate: function() { return 'TEST_ULID'; } },
    console: { log: function() { state.console++; }, info: function() { state.console++; }, warn: function() { state.console++; }, error: function() { state.console++; } },
    Utilities: {
      DigestAlgorithm: { SHA_256: 'SHA_256' }, Charset: { UTF_8: 'UTF_8' },
      computeDigest: function(a, v) { return toSignedBytes(crypto.createHash('sha256').update(v, 'utf8').digest()); },
      computeHmacSha256Signature: function(v, k) { if (typeof k !== 'string' || k === '') throw new Error('Empty key'); return toSignedBytes(crypto.createHmac('sha256', Buffer.from(k, 'utf8')).update(v, 'utf8').digest()); },
      base64EncodeWebSafe: function(d) { return Buffer.from(d, 'utf8').toString('base64').replace(/\+/g, '-').replace(/\//g, '_'); },
      base64DecodeWebSafe: function(e) { if (typeof e !== 'string' || e.length % 4 !== 0 || !/^[A-Za-z0-9_-]*={0,2}$/.test(e)) throw new Error('Invalid base64 input'); return toSignedBytes(Buffer.from(e.replace(/-/g, '+').replace(/_/g, '/'), 'base64')); },
      newBlob: function(bytes) { return { getDataAsString: function() { return Buffer.from(Array.from(bytes, function(b) { return b & 255; })).toString('utf8'); } }; },
      getUuid: function() { return crypto.randomUUID(); }
    },
    Session: { getActiveUser: function() { return { getEmail: function() { return state.activeEmail; } }; }, getEffectiveUser: function() { return { getEmail: function() { return state.effectiveEmail; } }; } },
    CacheService: { getScriptCache: function() { return { get: function(k) { return Object.prototype.hasOwnProperty.call(state.cache, k) ? state.cache[k] : null; }, put: function(k, v) { state.cache[k] = v; }, remove: function(k) { delete state.cache[k]; } }; } },
    PropertiesService: { getScriptProperties: function() { return props; } },
    LockService: { getScriptLock: function() { return { waitLock: function() { if (state.lockFail) throw new Error('Lock timeout'); }, releaseLock: function() {} }; } },
    HtmlService: {
      createHtmlOutputFromFile: function(file) { state.html.files.push(file); const o = { kind: 'html', file: file, setTitle: function(t) { state.html.titles.push(t); return o; }, addMetaTag: function(n, c) { state.html.metas.push([n, c]); return o; }, setXFrameOptionsMode: function() { return o; } }; return o; },
      createTemplateFromFile: function() { throw new Error('templates are not allowed'); }, createTemplate: function() { throw new Error('templates are not allowed'); },
      createHtmlOutput: function() { throw new Error('inline HTML is not allowed'); }, XFrameOptionsMode: { ALLOWALL: 'ALLOWALL', DEFAULT: 'DEFAULT' }
    },
    ContentService: { MimeType: { TEXT: 'TEXT' }, createTextOutput: function(v) { state.texts.push(v); return { kind: 'text', text: v }; } }
  };
  TRIPWIRES.forEach(function(n) { sb[n] = makeTripwire(n, state); });
  vm.createContext(sb);
  const SandboxDate = vm.runInContext('Date', sb);
  sb.Clock = { now: function() { return new SandboxDate(state.nowMs); } };
  REAL_FILES.forEach(function(rel) {
    const name = fs.readFileSync(path.join(ROOT, rel), 'utf8').match(/^(?:const|function|var|let|class)\s+([A-Za-z_$][\w$]*)/m);
    vm.runInContext(fs.readFileSync(path.join(ROOT, rel), 'utf8') + (rel === 'QueueWebApp.js' ? '' : '\n;this.' + name[1] + ' = ' + name[1] + ';'), sb, { filename: rel });
  });
  const server = {
    sb: sb, state: state,
    rows: function(rows) { state.sheets.Availability.rows = plain(rows); return server; },
    asOwner: function() { state.activeEmail = OWNER_EMAIL; state.effectiveEmail = OWNER_EMAIL; return server; },
    asVisitor: function() { state.activeEmail = ''; state.effectiveEmail = OWNER_EMAIL; return server; },
    call: function(name) { const args = Array.prototype.slice.call(arguments, 1); const r = plain(sb[name].apply(null, args)); state.envelopes.push({ name: name, envelope: r }); return r; },
    bootstrap: function(operators) {
      server.asOwner();
      assert.strictEqual(server.call('QUEUE_ownerInit').ok, true);
      (operators || [['sec1', 'السكرتيرة', PIN_1]]).forEach(function(op) { assert.strictEqual(server.call('QUEUE_ownerSetOperator', op[0], op[1], op[2]).ok, true); });
      assert.strictEqual(server.call('QUEUE_ownerSetEnabled', true).ok, true);
      server.asVisitor();
      return server;
    }
  };
  return server;
}

// ═════════════════════════════════════════════════════════════
// جهة الواجهة: DOM مُحاكى + مؤقتات + شيم google.script.run → الخادم الحقيقي
// ═════════════════════════════════════════════════════════════

function createDom() {
  const m = { writes: 0 };
  const document = { hidden: false, activeElement: null, _l: {} };
  class El {
    constructor(tag) { this.tagName = String(tag).toUpperCase(); this.children = []; this.parentNode = null; this._a = {}; this._l = {}; this._text = ''; this._cls = ''; this._hidden = false; this._disabled = false; this.value = ''; }
    get className() { return this._cls; } set className(v) { m.writes++; this._cls = String(v); }
    get hidden() { return this._hidden; } set hidden(v) { m.writes++; this._hidden = !!v; }
    get disabled() { return this._disabled; } set disabled(v) { m.writes++; this._disabled = !!v; }
    get id() { return this._a.id || ''; } set id(v) { this._a.id = String(v); }
    get textContent() { return this._text + this.children.map(function(c) { return c.textContent; }).join(''); }
    set textContent(v) { m.writes++; this.children.forEach(function(c) { c.parentNode = null; }); this.children = []; this._text = String(v); }
    set innerHTML(v) { throw new Error('innerHTML is forbidden'); } get innerHTML() { throw new Error('innerHTML is forbidden'); }
    setAttribute(n, v) { m.writes++; this._a[n] = String(v); } getAttribute(n) { return Object.prototype.hasOwnProperty.call(this._a, n) ? this._a[n] : null; }
    removeAttribute(n) { m.writes++; delete this._a[n]; }
    appendChild(c) { return this.insertBefore(c, null); }
    insertBefore(c, ref) { m.writes++; if (c.parentNode) c.parentNode._detach(c); const i = ref ? this.children.indexOf(ref) : this.children.length; this.children.splice(i < 0 ? this.children.length : i, 0, c); c.parentNode = this; return c; }
    removeChild(c) { m.writes++; this._detach(c); return c; }
    _detach(c) { const i = this.children.indexOf(c); if (i >= 0) this.children.splice(i, 1); c.parentNode = null; }
    get nextSibling() { if (!this.parentNode) return null; const s = this.parentNode.children; return s[s.indexOf(this) + 1] || null; }
    addEventListener(t, f) { (this._l[t] = this._l[t] || []).push(f); }
    dispatchEvent(ev) { ev.target = this; (this._l[ev.type] || []).slice().forEach(function(f) { f(ev); }); return !ev.defaultPrevented; }
    focus() { document.activeElement = this; }
  }
  document.body = new El('body');
  document.createElement = function(t) { return new El(t); };
  document.getElementById = function(id) { return findAll(document.body, function(n) { return n._a.id === id; })[0] || null; };
  document.addEventListener = function(t, f) { (document._l[t] = document._l[t] || []).push(f); };
  document.dispatchEvent = function(ev) { (document._l[ev.type] || []).slice().forEach(function(f) { f(ev); }); };
  const app = new El('div'); app.id = 'app'; document.body.appendChild(app);
  return { document: document, app: app };
}
function walk(n, f) { f(n); n.children.forEach(function(c) { walk(c, f); }); }
function findAll(root, p) { const out = []; walk(root, function(n) { if (p(n)) out.push(n); }); return out; }
function classes(n) { return n.className ? n.className.split(/\s+/) : []; }
function isVisible(n) { for (let x = n; x; x = x.parentNode) { if (x.hidden) return false; } return true; }
function visibleText(n) { if (n.hidden) return ''; return n._text + n.children.map(visibleText).join(' '); }
function btn(root, label) { return findAll(root, function(n) { return n.tagName === 'BUTTON' && n.textContent === label; })[0]; }
function mkEv(type) { return { type: type, defaultPrevented: false, preventDefault: function() { this.defaultPrevented = true; } }; }
function flush() { let p = Promise.resolve(); for (let i = 0; i < 6; i++) p = p.then(function() { return new Promise(function(r) { setImmediate(r); }); }); return p; }

function createClock(start) {
  let now = start, id = 0; const timers = new Map();
  return {
    now: function() { return now; },
    setTimeout: function(fn, ms) { id += 1; timers.set(id, { at: now + Math.max(0, ms), fn: fn, id: id }); return id; },
    clearTimeout: function(i) { timers.delete(i); },
    advance: async function(ms) {
      const target = now + ms;
      for (;;) {
        let next = null;
        timers.forEach(function(t) { if (t.at <= target && (!next || t.at < next.at || (t.at === next.at && t.id < next.id))) next = t; });
        if (!next) break;
        timers.delete(next.id); now = Math.max(now, next.at); next.fn(); await flush();
      }
      now = target; await flush();
    }
  };
}

const FUNCS = ['QUEUE_login', 'QUEUE_getBoard', 'QUEUE_mark', 'QUEUE_revealPhone'];

function makeUi(server, opts) {
  opts = opts || {};
  const clock = createClock(NOW_MS), dom = createDom(), latency = opts.latency || 300, store = {};
  const calls = [];
  function makeRun() {
    return SharedMockServer.createGoogleScriptRun({
      methods: FUNCS,
      latency: latency,
      schedule: clock.setTimeout,
      onCall: function(name, args) {
        server.state.nowMs = clock.now();
        calls.push({ fn: name, args: args, at: clock.now() });
      },
      dispatch: function(name, args) {
        return server.call.apply(null, [name].concat(args));
      }
    });
  }
  const sandbox = { document: dom.document, google: { script: { run: makeRun() } }, navigator: { onLine: true }, __nowMs: clock.now, console: { log: function() {} },
    sessionStorage: { getItem: function(k) { return Object.prototype.hasOwnProperty.call(store, k) ? store[k] : null; }, setItem: function(k, v) { store[k] = String(v); }, removeItem: function(k) { delete store[k]; } },
    setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout };
  sandbox.window = sandbox; sandbox.addEventListener = function() {};
  const ctx = vm.createContext(sandbox);
  vm.runInContext('(function(){ var R = Date; class FD extends R { constructor(...a) { if (a.length === 0) super(__nowMs()); else super(...a); } static now() { return __nowMs(); } } globalThis.Date = FD; })();', ctx);
  vm.runInContext(UI_SCRIPT, ctx, { filename: 'QueueUI.html#script' });
  const ui = {
    clock: clock, dom: dom, calls: calls, store: store, root: dom.app,
    byCalls: function(fn) { return calls.filter(function(c) { return c.fn === fn; }); },
    tick: function(ms) { return clock.advance(ms); },
    click: async function(n) { assert.ok(n, 'element not found'); assert.ok(isVisible(n), 'hidden: ' + n.textContent); assert.ok(!n.disabled, 'disabled: ' + n.textContent); n.dispatchEvent(mkEv('click')); await flush(); },
    login: async function(id, pin) { const form = findAll(dom.app, function(n) { return n.tagName === 'FORM'; })[0]; dom.document.getElementById('qm-op').value = id || 'sec1'; dom.document.getElementById('qm-pin').value = pin || PIN_1; form.dispatchEvent(mkEv('submit')); await clock.advance(1000); },
    card: function(slot) { return findAll(dom.app, function(n) { return n.tagName === 'LI' && n._a['data-slot'] === slot; })[0] || null; },
    info: function(slot) {
      const li = ui.card(slot); assert.ok(li, 'card ' + slot + ' not rendered');
      const q = function(c) { return findAll(li, function(n) { return classes(n).indexOf(c) >= 0; })[0]; };
      return { li: li, name: q('name'), st: q('st'), bus: q('bus'), line: q('stat-line'), arm: q('arm'), text: visibleText(li),
        ok: btn(li, '✓ حضر'), no: btn(li, '✗ لم يحضر'), undo: btn(li, 'تراجع'), verify: btn(li, 'تحقق من الحالة'), rev: btn(li, 'إظهار الرقم'),
        full: findAll(li, function(n) { return classes(n).indexOf('ph') >= 0 && isVisible(n); }).map(function(n) { return n.textContent; }), call: findAll(li, function(n) { return n.tagName === 'A'; })[0],
        chips: findAll(li, function(n) { return classes(n).indexOf('chip') >= 0 && isVisible(n); }).map(function(n) { return n.textContent; }) };
    },
    slots: function() { const ul = findAll(dom.app, function(n) { return n.tagName === 'UL'; })[0]; return ul.children.filter(isVisible).map(function(c) { return c._a['data-slot']; }); },
    stats: function() { const o = {}; findAll(dom.app, function(n) { return classes(n).indexOf('stat') >= 0; }).forEach(function(b) { o[b.children[1].textContent] = b.children[0].textContent; }); return o; },
    alerts: function() { return findAll(dom.app, function(n) { return n.getAttribute('role') === 'alert' && isVisible(n); }).map(function(n) { return n.textContent; }); },
    text: function() { return visibleText(dom.app); },
    loginVisible: function() { return isVisible(findAll(dom.app, function(n) { return n.tagName === 'SECTION' && classes(n).indexOf('login') >= 0; })[0]); },
    boardVisible: function() { return isVisible(findAll(dom.app, function(n) { return n.tagName === 'SECTION' && classes(n).indexOf('board') >= 0; })[0]); },
    setVisible: async function(v) { dom.document.hidden = !v; dom.document.dispatchEvent(mkEv('visibilitychange')); await flush(); }
  };
  return ui;
}

async function boot(opts) {
  const server = createServer().bootstrap().rows(dayRows());
  if (opts && opts.ttlHours) server.state.props.QUEUE_SESSION_TTL_HOURS = String(opts.ttlHours);
  const ui = makeUi(server, opts);
  await flush();
  return { server: server, ui: ui };
}
async function loggedIn(opts) { const w = await boot(opts); await w.ui.login(); assert.ok(w.ui.boardVisible(), 'board visible after login'); return w; }
function auditRows(server) { return server.state.sheets.ATTENDANCE_AUDIT.rows; }
function availability(server, slot) { return server.state.sheets.Availability.rows.filter(function(r) { return r.slot_id === slot; })[0]; }

// ═════════════════════════════════════════════════════════════
// IT-01 … IT-04 — تدفقات الواجهة على الخادم الحقيقي
// ═════════════════════════════════════════════════════════════

test('IT-01: دخول ← لوحة حقيقية (أرقام الباص من BusNumberCalculator) ← تسجيل حضور ← الورقة والتدقيق والإحصائيات متسقة', async function() {
  const w = await loggedIn(), ui = w.ui, srv = w.server;
  assert.deepStrictEqual(ui.slots(), ['SLT_A', 'SLT_B', 'SLT_C', 'SLT_D'], 'FREE slots are not shown');
  assert.deepStrictEqual(['SLT_A', 'SLT_B', 'SLT_C', 'SLT_D'].map(function(s) { return ui.info(s).bus.children[1].textContent; }), ['1', '2', '3', '4'], 'bus numbers computed by the real calculator');
  assert.ok(ui.info('SLT_A').text.indexOf('0001') >= 0 && ui.info('SLT_A').text.indexOf('9647700000001') < 0, 'phone is masked');
  assert.deepStrictEqual(ui.stats(), { 'الإجمالي': '4', 'بانتظار': '3', 'حضروا': '1', 'لم يحضروا': '0', 'غير مكتمل': '0', 'آخر حضور': ui.stats()['آخر حضور'] });
  assert.ok(ui.text().indexOf('أيلول') >= 0 || ui.text().indexOf('سبتمبر') >= 0, 'clinic day in Arabic: ' + ui.text().slice(0, 120));

  const tap = ui.clock.now();
  await ui.click(ui.info('SLT_A').ok);
  await ui.tick(3000);
  const mark = ui.byCalls('QUEUE_mark');
  assert.strictEqual(mark.length, 1);
  assert.strictEqual(mark[0].at, tap + 3000);
  assert.deepStrictEqual(Object.keys(mark[0].args[1]).sort(), ['bk', 'clientRequestId', 'decision', 'slotId']);
  await ui.tick(400);

  assert.strictEqual(availability(srv, 'SLT_A').status, 'COMPLETED', 'real AttendanceService wrote the row');
  const audit = auditRows(srv);
  assert.strictEqual(audit.length, 1);
  assert.strictEqual(audit[0].operator_id, 'queue:sec1');
  assert.strictEqual(audit[0].slot_id, 'SLT_A');
  assert.strictEqual(audit[0].outcome, 'APPLIED');
  assert.strictEqual(audit[0].to_status, 'COMPLETED');
  assert.strictEqual(audit[0].calendar_event_id, 'EVT_001', 'the stored event id is carried without calling the calendar');

  const i = ui.info('SLT_A');
  assert.ok(/done/.test(i.li.className) && /^✓ حضر · /.test(i.line.textContent));
  assert.strictEqual(ui.stats()['بانتظار'], '2'); assert.strictEqual(ui.stats()['حضروا'], '2');
  assert.deepStrictEqual(srv.state.forbidden, [], 'no calendar/network/direct-sheet touch');
  assert.deepStrictEqual(srv.state.writes, []);
  assert.strictEqual(srv.state.console, 0);

  await ui.tick(10500);                                                       // استطلاع الخادم يطابق الحالة المحلية
  assert.ok(/done/.test(ui.info('SLT_A').li.className));
  assert.strictEqual(ui.stats()['حضروا'], '2');
});

test('IT-02: شاشة قديمة — بعد إلغاء وإعادة حجز لمريض آخر على الفتحة نفسها يرفض الخادم الحقيقي bk القديم ثم يعمل الحجز الجديد', async function() {
  const w = await loggedIn(), ui = w.ui, srv = w.server;
  const row = availability(srv, 'SLT_B');
  row.phone = '9647711111111'; row.patient_name = 'مريض جديد'; row.calendar_event_id = 'EVT_NEW';   // أُعيد حجز الفتحة نفسها
  const boardsBefore = ui.byCalls('QUEUE_getBoard').length;
  await ui.click(ui.info('SLT_B').no);
  await ui.tick(3000);                                                         // الإرسال بالـ bk القديم
  await ui.tick(400);
  const i = ui.info('SLT_B');
  assert.strictEqual(i.line.textContent, 'تغيّر هذا الحجز. تم تحديث القائمة.', 'server message shown verbatim');
  assert.strictEqual(availability(srv, 'SLT_B').status, 'CONFIRMED', 'nothing was written for the stale booking');
  assert.strictEqual(auditRows(srv).filter(function(r) { return r.outcome === 'APPLIED'; }).length, 0);
  assert.strictEqual(ui.byCalls('QUEUE_getBoard').length, boardsBefore + 1, 'board refreshed after the rejection');
  await ui.tick(400);
  assert.strictEqual(ui.info('SLT_B').name.textContent, 'مريض جديد', 'the refreshed board shows the new booking');
  await ui.click(ui.info('SLT_B').no); await ui.tick(3400);
  assert.strictEqual(availability(srv, 'SLT_B').status, 'NO_SHOW');
  assert.ok(/done/.test(ui.info('SLT_B').li.className));
});

test('IT-03: قراران متعارضان — الأول يُطبَّق والثاني يُرفض بـ INVALID_TRANSITION ولا تتغير الحالة النهائية', async function() {
  const w = await loggedIn(), ui = w.ui, srv = w.server;
  const other = srv.call('QUEUE_login', 'sec1', PIN_1).data.token;               // مشغّل آخر (نفس الحساب بجلسة ثانية)
  const bk = srv.call('QUEUE_getBoard', other, null, '').data.entries.filter(function(e) { return e.slotId === 'SLT_C'; })[0].bk;
  await ui.click(ui.info('SLT_C').ok);
  const r = srv.call('QUEUE_mark', other, { bk: bk, slotId: 'SLT_C', decision: 'MARK_NO_SHOW', clientRequestId: 'other-1' });
  assert.strictEqual(r.ok, true);
  await ui.tick(3000); await ui.tick(400);
  const i = ui.info('SLT_C');
  assert.strictEqual(i.line.textContent, 'سُجّل قرار نهائي مختلف لهذا المراجع مسبقًا.', 'real server text shown');
  assert.strictEqual(availability(srv, 'SLT_C').status, 'NO_SHOW');
  assert.strictEqual(auditRows(srv).filter(function(a) { return a.slot_id === 'SLT_C' && a.outcome === 'APPLIED'; }).length, 1, 'exactly one APPLIED row');
  await ui.tick(500);
  assert.ok(/done/.test(ui.info('SLT_C').li.className) && /✗ لم يحضر/.test(ui.info('SLT_C').st.textContent), 'the row shows the winning decision after the refresh');
});

test('IT-04: تسجيل الدخول على الخادم الحقيقي — رسائل P5 العربية، القفل مع retryAfterSec، التفعيل، وإبطال الجلسات', async function() {
  const w = await boot(), ui = w.ui, srv = w.server;
  await ui.login('sec1', 'wrong-pin-1');
  assert.ok(ui.alerts().indexOf('بيانات الدخول غير صحيحة.') >= 0, JSON.stringify(ui.alerts()));
  for (let k = 0; k < 4; k++) await ui.login('sec1', 'wrong-pin-' + k);
  await ui.login('sec1', PIN_1);                                              // مقفل حتى مع PIN صحيح
  assert.ok(ui.alerts().indexOf('تم إيقاف الدخول مؤقتًا. حاول بعد قليل.') >= 0);
  assert.ok(/يمكنك المحاولة بعد \d+ ث/.test(ui.text()), 'countdown from the real retryAfterSec');
  const locked = srv.state.envelopes.filter(function(e) { return e.name === 'QUEUE_login' && !e.envelope.ok && e.envelope.code === 'QUEUE_LOGIN_LOCKED'; });
  assert.ok(locked.length >= 1 && typeof locked[0].envelope.retryAfterSec === 'number', 'retryAfterSec is a top-level envelope field');
  await ui.tick(16 * 60 * 1000);
  await ui.login('sec1', PIN_1);
  assert.ok(ui.boardVisible(), 'login works again after the lock window');

  srv.asOwner(); srv.call('QUEUE_ownerSetEnabled', false); srv.asVisitor();
  await ui.tick(10500);
  assert.ok(ui.alerts().indexOf('الخدمة متوقفة حاليًا. راجع المشرف.') >= 0);
  assert.ok(ui.info('SLT_A').ok.disabled);
  srv.asOwner(); srv.call('QUEUE_ownerSetEnabled', true); srv.asVisitor();
  await ui.tick(21000);
  assert.deepStrictEqual(ui.alerts(), []);
  assert.ok(!ui.info('SLT_A').ok.disabled, 'the old session works again after re-enabling');

  srv.asOwner(); srv.call('QUEUE_ownerRevokeSessions'); srv.asVisitor();
  await ui.tick(10500);
  assert.ok(ui.loginVisible() && ui.alerts().indexOf('انتهت الجلسة. سجّل الدخول من جديد.') >= 0);
  assert.strictEqual(ui.store['qm1.session'], undefined);
});

test('IT-05: انتهاء الجلسة الحقيقي (TTL) أثناء العمل يعيد شاشة الدخول ويمسح بيانات المرضى من DOM', async function() {
  const w = await loggedIn({ ttlHours: 0.01 }), ui = w.ui;                       // 36 ثانية
  assert.ok(ui.boardVisible());
  await ui.tick(45000);                                                        // يمرّ استطلاع واحد على الأقل بعد الانتهاء (36 ث)
  assert.ok(ui.loginVisible() && !ui.boardVisible());
  assert.ok(ui.alerts().indexOf('انتهت الجلسة. سجّل الدخول من جديد.') >= 0);
  const dump = JSON.stringify(ui.dom.document.body, function(k, v) { return (k === 'parentNode' || k === '_l') ? undefined : v; });
  assert.ok(!dump.includes('مراجع 1') && !dump.includes('0001'), 'no patient data left in the DOM');
  await ui.login();
  assert.ok(ui.boardVisible());
});

// ═════════════════════════════════════════════════════════════
// IT-07 — حقن أعطال على الخدمات الحقيقية
// ═════════════════════════════════════════════════════════════

test('IT-06: فشل إلحاق التدقيق → التسجيل ناجح و«السجل يحتاج مراجعة» تظهر في الواجهة', async function() {
  const w = await loggedIn(), ui = w.ui, srv = w.server;
  srv.state.auditFail = true;
  await ui.click(ui.info('SLT_A').ok); await ui.tick(3400);
  assert.strictEqual(availability(srv, 'SLT_A').status, 'COMPLETED');
  assert.ok(ui.info('SLT_A').line.textContent.indexOf('السجل يحتاج مراجعة') >= 0);
  assert.strictEqual(auditRows(srv).length, 0);
});

test('IT-07: كتابة لا تُحفظ (قراءة التحقق تخالف) → الخادم الحقيقي يرفض بـ WRITE_NOT_CONFIRMED فتعرض الواجهة «غير مؤكد» ثم تتحقق', async function() {
  const w = await loggedIn(), ui = w.ui, srv = w.server;
  srv.state.swallowWrite = true;
  await ui.click(ui.info('SLT_A').ok); await ui.tick(3000); await ui.tick(350);
  const env = srv.state.envelopes.filter(function(e) { return e.name === 'QUEUE_mark'; })[0].envelope;
  assert.strictEqual(env.ok, false); assert.ok(/CONFIRM/.test(env.code) && /WRITE/.test(env.code), env.code);
  let i = ui.info('SLT_A');
  assert.ok(i.line.textContent.indexOf('غير مؤكد') === 0, i.line.textContent);
  assert.ok(!i.ok || !(isVisible(i.ok)), 'no retry before verification');
  await ui.tick(500);                                                          // التحقق: الصف ما زال CONFIRMED
  i = ui.info('SLT_A');
  assert.strictEqual(i.line.textContent, 'لم يُسجَّل الطلب. يمكنك المحاولة مجددًا.');
  assert.ok(isVisible(i.ok));
  assert.strictEqual(availability(srv, 'SLT_A').status, 'CONFIRMED');
});

test('IT-08: انتهاء مهلة القفل → LOCK_TIMEOUT برسالة P5 العربية وزر إعادة المحاولة، ثم نجاح عند فك القفل', async function() {
  const w = await loggedIn(), ui = w.ui, srv = w.server;
  await ui.click(ui.info('SLT_A').ok);
  srv.state.lockFail = true;
  await ui.tick(3000); await ui.tick(350);
  const lockEnv = srv.state.envelopes.filter(function(e) { return e.name === 'QUEUE_mark'; })[0].envelope;
  assert.strictEqual(lockEnv.ok, false);
  assert.ok(['LOCK_TIMEOUT', 'ATTENDANCE_LIFECYCLE_CHECK_FAILED'].indexOf(lockEnv.code) >= 0, 'a busy lock surfaces as one of the two retryable codes: ' + lockEnv.code);
  assert.strictEqual(lockEnv.retryable, true);
  assert.strictEqual(ui.info('SLT_A').line.textContent, lockEnv.message, 'the real server text is shown verbatim');
  assert.ok(isVisible(ui.info('SLT_A').ok), 'retryable => decision buttons are back');
  srv.state.lockFail = false;
  await ui.tick(500);
  await ui.click(ui.info('SLT_A').ok); await ui.tick(3400);
  assert.strictEqual(availability(srv, 'SLT_A').status, 'COMPLETED');
});

test('IT-09: كشف الهاتف عبر QUEUE_revealPhone الحقيقية، وrk قديم يُرفض', async function() {
  const w = await loggedIn(), ui = w.ui, srv = w.server;
  await ui.click(ui.info('SLT_B').rev); await ui.tick(400);
  let i = ui.info('SLT_B');
  assert.deepStrictEqual(i.full, ['9647700000002']);
  assert.strictEqual(i.call.getAttribute('href'), 'tel:9647700000002');
  await ui.tick(20000);
  assert.ok(ui.info('SLT_B').text.indexOf('9647700000002') < 0 && ui.info('SLT_B').text.indexOf('0002') >= 0, 'auto-hidden after 20s; the masked number is back');
  availability(srv, 'SLT_B').phone = '9647722222222';
  await ui.click(ui.info('SLT_B').rev); await ui.tick(400);
  assert.ok(ui.info('SLT_B').text.indexOf('تغيّر هذا الحجز') >= 0);
});

test('IT-10: كل مغلّف أعاده الخادم الحقيقي بالشكل المتوقع (لا details ولا تتبّع) والواجهة لم تعدّه يوماً فشل نقل', async function() {
  const w = await loggedIn(), ui = w.ui, srv = w.server;
  await ui.click(ui.info('SLT_A').ok); await ui.tick(3400);
  await ui.click(ui.info('SLT_B').rev); await ui.tick(500);
  const names = {};
  srv.state.envelopes.forEach(function(e) {
    names[e.name] = true;
    const keys = Object.keys(e.envelope);
    if (e.envelope.ok) assert.deepStrictEqual(keys, ['ok', 'data', 'serverNowMs'], e.name);
    else assert.ok(['ok', 'code', 'message', 'retryable'].every(function(k) { return keys.indexOf(k) >= 0; }) && !('details' in e.envelope), e.name + ' ' + keys);
  });
  ['QUEUE_login', 'QUEUE_getBoard', 'QUEUE_mark', 'QUEUE_revealPhone'].forEach(function(n) { assert.ok(names[n], n + ' was exercised'); });
  assert.deepStrictEqual(ui.alerts(), [], 'no offline/error banner in normal operation');
  const text = JSON.stringify(srv.state.envelopes);
  [srv.state.props.QUEUE_SESSION_SECRET].forEach(function(s) { assert.ok(!text.includes(s), 'secret leaked in an envelope'); });
  assert.ok(!/"stack"|\bat \S+ \(/.test(text));
  assert.ok(!text.includes(PIN_1), 'PIN never in a response');
});

// ═════════════════════════════════════════════════════════════
// IT-11 — ربط الصفحة والبوابة
// ═════════════════════════════════════════════════════════════

test('IT-11: doGet بالمفتاح الصحيح يخدم ملف QueueUI الموجود فعلاً، وبغيره نصاً محايداً', function() {
  const srv = createServer().bootstrap().rows(dayRows());
  const key = srv.asOwner().call('QUEUE_ownerStatus').data.entryKey; srv.asVisitor();
  assert.ok(fs.existsSync(path.join(ROOT, 'QueueUI.html')), 'the served page file exists in the project');
  const okOut = srv.sb.doGet({ parameter: { k: key } });
  assert.strictEqual(okOut.kind, 'html'); assert.deepStrictEqual(srv.state.html.files, ['QueueUI']);
  assert.deepStrictEqual(srv.state.html.metas, [['viewport', 'width=device-width, initial-scale=1']]);
  const bad = srv.sb.doGet({ parameter: { k: 'wrong' } });
  assert.strictEqual(bad.kind, 'text'); assert.strictEqual(srv.state.html.files.length, 1, 'no HtmlOutput for a rejected request');
  assert.strictEqual(srv.sb.doGet({}).kind, 'text');
  const names = FUNCS.concat(['QUEUE_ownerInit', 'doGet']);
  names.forEach(function(n) { assert.strictEqual(typeof srv.sb[n], 'function', n + ' is a public function'); });
  FUNCS.forEach(function(n) { assert.ok(UI_SCRIPT.indexOf("'" + n + "'") >= 0, 'the UI calls ' + n); });
});

// ═════════════════════════════════════════════════════════════
// IT-12 — سلامة الشجرة المدمجة
// ═════════════════════════════════════════════════════════════

// P4 (AttendanceService)، P3 (BusNumberCalculator)، CI، P9 (PROJECT_CONTEXT.md)،
// shared Router numeric-input normalization, and the owner-approved repository execution policy.
const ALLOWED_MODIFIED = ['.github/workflows/hardening-regression.yml', 'AGENTS.md', 'Application/ActiveAppointmentReconciliationService.js', 'Application/AttendanceService.js', 'Application/B6LifecycleService.js', 'Application/PatientBookingRecoveryService.js', 'Application/PatientRescheduleService.js', 'AppointmentRepository.js', 'BusNumberCalculator.js', 'Changeservice.js', 'Core/Router.js', 'Infrastructure/GoogleSheets.js', 'PROJECT_CONTEXT.md', 'tests/HardeningB1.test.js', 'tests/HardeningB4.test.js', 'tests/HardeningB6.test.js', 'tests/HardeningB6TerminalProof.test.js', 'tests/HardeningPatientBookingRecovery.test.js', 'tests/HardeningPatientRescheduleService.test.js', 'tests/HardeningStaleBookedReconciliation.test.js', 'tests/HardeningTelegramT5Engine.test.js'];

test('IT-12: كل ملفات المستودع الأصلية غير المأذون بتعديلها مطابقة بايتاً للأصل (QM-61) — يتحقق ما لم يتغيّر المانيفست', function() {
  const manifestPath = path.join(__dirname, 'qm1', '_baseline_manifest.json');
  assert.ok(fs.existsSync(manifestPath), 'baseline manifest is part of the integration');
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  const keys = Object.keys(manifest);
  assert.ok(keys.length >= 150, 'manifest covers the baseline: ' + keys.length);
  const changed = [];
  keys.forEach(function(rel) {
    const p = path.join(ROOT, rel);
    assert.ok(fs.existsSync(p), 'baseline file missing: ' + rel);
    if (crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex') !== manifest[rel]) changed.push(rel);
  });
  assert.deepStrictEqual(changed.sort(), ALLOWED_MODIFIED, 'only the explicitly authorised baseline files differ from the original');
});

test('IT-13: أسماء المساحة العامة فريدة في كل الشجرة (Apps Script مساحة أسماء واحدة) وكل دالة عامة جديدة معروفة', function() {
  const decl = {};
  function strip(src) {
    let out = '', i = 0, mode = 'c', q = '';
    while (i < src.length) {
      const c = src[i], d = src[i + 1];
      if (mode === 'c') { if (c === '/' && d === '/') { mode = 'l'; i += 2; continue; } if (c === '/' && d === '*') { mode = 'b'; i += 2; continue; } if (c === '"' || c === "'" || c === '`') { mode = 's'; q = c; out += c; i++; continue; } out += c; i++; continue; }
      if (mode === 'l') { if (c === '\n') { mode = 'c'; out += c; } i++; continue; }
      if (mode === 'b') { if (c === '*' && d === '/') { mode = 'c'; i += 2; continue; } i++; continue; }
      out += c; if (c === '\\') { out += (d || ''); i += 2; continue; } if (c === q) mode = 'c'; i++;
    }
    return out;
  }
  function scan(dir) {
    fs.readdirSync(path.join(ROOT, dir), { withFileTypes: true }).forEach(function(e) {
      const rel = dir ? dir + '/' + e.name : e.name;
      if (e.isDirectory()) { if (['tests', 'node_modules', '.git', '.github', 'docs', 'gateway'].indexOf(e.name) < 0) scan(rel); return; }
      if (!e.name.endsWith('.js')) return;
      strip(fs.readFileSync(path.join(ROOT, rel), 'utf8')).split('\n').forEach(function(line) {
        const m = /^(?:const|let|var|function|class)\s+([A-Za-z_$][\w$]*)/.exec(line);
        if (m) (decl[m[1]] = decl[m[1]] || []).push(rel);
      });
    });
  }
  scan('');
  const dups = Object.keys(decl).filter(function(k) { return decl[k].length > 1; });
  assert.deepStrictEqual(dups, [], 'duplicate global names: ' + dups.join(','));
  const pub = Object.keys(decl).filter(function(k) { return /^(QUEUE_|doGet$)/.test(k); }).sort();
  assert.deepStrictEqual(pub, ['QUEUE_getBoard', 'QUEUE_login', 'QUEUE_mark', 'QUEUE_ownerDisableOperator', 'QUEUE_ownerInit', 'QUEUE_ownerRevokeSessions', 'QUEUE_ownerSetEnabled', 'QUEUE_ownerSetOperator', 'QUEUE_ownerStatus', 'QUEUE_revealPhone', 'doGet'],
    'the only new public functions are the 11 declared by P5');
});

test('IT-14: ملفات QM-1 الجديدة مغطاة بفحص الصياغة في CI، وكل اختبارات QM-1 تلتقطها قاعدة CI', function() {
  const wf = fs.readFileSync(path.join(ROOT, '.github/workflows/hardening-regression.yml'), 'utf8');
  const added = ['Application/QueueAccessService.js', 'Application/QueueBoardService.js', 'Application/QueueBookingToken.js', 'Infrastructure/QueueCache.js', 'Infrastructure/QueueCrypto.js',
    'Infrastructure/QueueOwnerContext.js', 'Repositories/QueueOperatorRepository.js', 'QueueWebApp.js', 'BusNumberCalculator.js', 'Application/AttendanceService.js'];
  added.forEach(function(f) { assert.ok(wf.indexOf('node --check ' + f) >= 0, 'CI syntax check missing for ' + f); });
  const qm1Tests = fs.readdirSync(__dirname).filter(function(f) { return /^HardeningQM1.*\.test\.js$/.test(f); });
  assert.ok(qm1Tests.length >= 7, qm1Tests.join(','));
  qm1Tests.forEach(function(f) { assert.ok(wf.indexOf('node --check tests/' + f) >= 0, 'CI syntax check missing for tests/' + f); });
  assert.ok(/tests\/Hardening\*\.test\.js/.test(wf), 'the CI loop picks every Hardening*.test.js');
});

// ─────────────────────────────────────────────────────────────

(async function main() {
  let passed = 0; const failures = [];
  for (let k = 0; k < tests.length; k++) {
    try { await tests[k].fn(); passed++; console.log('PASS: ' + tests[k].name); }
    catch (e) { failures.push(tests[k].name); console.log('FAIL: ' + tests[k].name + '\n      ' + String(e && e.stack ? e.stack : e).split('\n').slice(0, 8).join('\n      ')); }
  }
  console.log('\nAutomated QM-1 integration (P1..P6 assembled) acceptance: ' + passed + '/' + tests.length + ' PASS');
  if (failures.length) { console.log('FAILED: ' + failures.length); process.exit(1); }
})();
