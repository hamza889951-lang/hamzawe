/**
 * HardeningQM1UI.test.js
 * QM-1 / الحزمة P6 — واجهة المستخدم (QueueUI.html).
 *
 * معايير القبول المغطاة (§8-د): QM-41 .. QM-53  (QM-54 يدوي في staging — P10، غير مغطى هنا).
 *
 * طريقة الاختبار (بطاقة P6 في §7.4):
 *   1) استخراج وسم <script> وتجميعه بـ vm.Script (فحص صياغة)، وفحوص بنيوية على HTML/CSS.
 *   2) تشغيل المنطق النقي (reduce) على حالات مجمَّدة بعمق — أي تعديل في المكان يرمي خطأ.
 *   3) تشغيل الصفحة الحقيقية داخل vm مع: DOM مُحاكى يرمي عند أي استعمال لـ innerHTML،
 *      مؤقتات وهمية يتحكم بها الاختبار، وخادم وهمي لدوال QUEUE_* وفق §6.4 يحاكي
 *      تأخر الاستجابة وضياعها وانقطاع الشبكة. لا ساعة حقيقية ولا شبكة.
 *
 * الخادم الوهمي هنا محلي لهذا الملف (محمّل P0 المشترك غير متاح لمطوّر P6)؛ عند الدمج
 * يمكن استبداله بخادم P0 دون تغيير السيناريوهات.
 *
 * التشغيل:  TZ=Asia/Baghdad node tests/HardeningQM1UI.test.js
 */

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.resolve(__dirname, '..');
const HTML_FILE = 'QueueUI.html';
const HTML = fs.readFileSync(path.join(ROOT, HTML_FILE), 'utf8');
const BASE_MS = Date.UTC(2026, 10, 16, 6, 0, 0);
const PIN = '482913';

// ─────────────────────────────────────────────────────────────
// استخراج الأجزاء
// ─────────────────────────────────────────────────────────────

const PARTS = (function() {
  var scripts = [], styles = [], m;
  var re = /<script\b([^>]*)>([\s\S]*?)<\/script>/gi;
  while ((m = re.exec(HTML))) scripts.push({ attrs: m[1], body: m[2] });
  var re2 = /<style\b[^>]*>([\s\S]*?)<\/style>/gi;
  while ((m = re2.exec(HTML))) styles.push(m[1]);
  return { scripts: scripts, styles: styles };
})();
const SCRIPT = PARTS.scripts[0] ? PARTS.scripts[0].body : '';
// Test-only VM instrumentation captures start()'s return value without adding a production hook.
const TEST_SCRIPT = SCRIPT.replace('  start({ document:', '  root.__qm1TestState = start({ document:');
const CSS = PARTS.styles.join('\n');

function stripJsComments(src) {
  var out = '', i = 0, mode = 'code', quote = '';
  while (i < src.length) {
    var c = src[i], d = src[i + 1];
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
const CODE = stripJsComments(SCRIPT);

// ─────────────────────────────────────────────────────────────
// DOM مُحاكى
// ─────────────────────────────────────────────────────────────

function createDom() {
  var metrics = { writes: 0, created: 0 };
  var document = { hidden: false, activeElement: null, _l: {} };

  class El {
    constructor(tag) {
      this.tagName = String(tag).toUpperCase(); this.children = []; this.parentNode = null;
      this._a = {}; this._l = {}; this._text = ''; this._cls = ''; this._hidden = false; this._disabled = false; this.value = '';
      metrics.created++;
    }
    get className() { return this._cls; }
    set className(v) { metrics.writes++; this._cls = String(v); }
    get hidden() { return this._hidden; }
    set hidden(v) { metrics.writes++; this._hidden = !!v; }
    get disabled() { return this._disabled; }
    set disabled(v) { metrics.writes++; this._disabled = !!v; }
    get id() { return this._a.id || ''; }
    set id(v) { this._a.id = String(v); }
    get textContent() { return this._text + this.children.map(function(c) { return c.textContent; }).join(''); }
    set textContent(v) {
      metrics.writes++;
      this.children.forEach(function(c) { c.parentNode = null; });
      this.children = []; this._text = String(v);
    }
    get innerHTML() { throw new Error('innerHTML is forbidden'); }
    set innerHTML(v) { throw new Error('innerHTML is forbidden'); }
    set outerHTML(v) { throw new Error('outerHTML is forbidden'); }
    insertAdjacentHTML() { throw new Error('insertAdjacentHTML is forbidden'); }
    setAttribute(n, v) { metrics.writes++; this._a[n] = String(v); }
    getAttribute(n) { return Object.prototype.hasOwnProperty.call(this._a, n) ? this._a[n] : null; }
    removeAttribute(n) { metrics.writes++; delete this._a[n]; }
    hasAttribute(n) { return Object.prototype.hasOwnProperty.call(this._a, n); }
    appendChild(c) { return this.insertBefore(c, null); }
    insertBefore(c, ref) {
      metrics.writes++;
      if (c.parentNode) c.parentNode._detach(c);
      var i = ref ? this.children.indexOf(ref) : this.children.length;
      this.children.splice(i < 0 ? this.children.length : i, 0, c); c.parentNode = this;
      return c;
    }
    removeChild(c) { metrics.writes++; this._detach(c); return c; }
    _detach(c) { var i = this.children.indexOf(c); if (i >= 0) this.children.splice(i, 1); c.parentNode = null; }
    get nextSibling() {
      if (!this.parentNode) return null;
      var s = this.parentNode.children;
      return s[s.indexOf(this) + 1] || null;
    }
    addEventListener(t, fn) { (this._l[t] = this._l[t] || []).push(fn); }
    dispatchEvent(ev) { ev.target = this; (this._l[ev.type] || []).slice().forEach(function(fn) { fn(ev); }); return !ev.defaultPrevented; }
    focus() { document.activeElement = this; }
  }

  document.body = new El('body');
  document.createElement = function(t) { return new El(t); };
  document.getElementById = function(id) { return findAll(document.body, function(n) { return n._a.id === id; })[0] || null; };
  document.addEventListener = function(t, fn) { (document._l[t] = document._l[t] || []).push(fn); };
  document.dispatchEvent = function(ev) { (document._l[ev.type] || []).slice().forEach(function(fn) { fn(ev); }); };
  var app = new El('div'); app.id = 'app'; document.body.appendChild(app);
  return { document: document, app: app, metrics: metrics };
}

function walk(n, fn) { fn(n); n.children.forEach(function(c) { walk(c, fn); }); }
function findAll(root, pred) { var out = []; walk(root, function(n) { if (pred(n)) out.push(n); }); return out; }
function classes(n) { return n.className ? n.className.split(/\s+/) : []; }
function isVisible(n) { for (var x = n; x; x = x.parentNode) { if (x.hidden) return false; } return true; }
function visibleText(n) { if (n.hidden) return ''; return n._text + n.children.map(visibleText).join(' '); }
function btn(root, label) { return findAll(root, function(n) { return n.tagName === 'BUTTON' && n.textContent === label; })[0]; }
function mkEv(type, extra) { return Object.assign({ type: type, defaultPrevented: false, preventDefault: function() { this.defaultPrevented = true; } }, extra || {}); }

// ─────────────────────────────────────────────────────────────
// مؤقتات وهمية
// ─────────────────────────────────────────────────────────────

function flush() {
  var p = Promise.resolve();
  for (var i = 0; i < 6; i++) p = p.then(function() { return new Promise(function(r) { setImmediate(r); }); });
  return p;
}

function createClock(start) {
  var now = start, id = 0, timers = new Map();
  var clock = {
    now: function() { return now; },
    setTimeout: function(fn, ms) { id += 1; timers.set(id, { at: now + Math.max(0, ms), fn: fn, id: id }); return id; },
    clearTimeout: function(i) { timers.delete(i); },
    pending: function() { return timers.size; },
    advance: async function(ms) {
      var target = now + ms;
      for (;;) {
        var next = null;
        timers.forEach(function(t) { if (t.at <= target && (!next || t.at < next.at || (t.at === next.at && t.id < next.id))) next = t; });
        if (!next) break;
        timers.delete(next.id); now = Math.max(now, next.at);
        next.fn();
        await flush();
      }
      now = target;
      await flush();
    }
  };
  return clock;
}

function createStorage(initial) {
  var map = Object.assign({}, initial || {});
  return { raw: map, getItem: function(k) { return Object.prototype.hasOwnProperty.call(map, k) ? map[k] : null; },
    setItem: function(k, v) { map[k] = String(v); }, removeItem: function(k) { delete map[k]; } };
}

// ─────────────────────────────────────────────────────────────
// بيانات وخادم وهمي (§6.4)
// ─────────────────────────────────────────────────────────────

const MSG = {
  disabled: 'الخدمة متوقفة حاليًا. راجع المشرف.', expired: 'انتهت الجلسة. سجّل الدخول من جديد.',
  bad: 'بيانات الدخول غير صحيحة.', locked: 'تم إيقاف الدخول مؤقتًا. حاول بعد قليل.',
  boardFail: 'تعذّر تحميل القائمة. أعد المحاولة.', changed: 'تغيّر هذا الحجز. تم تحديث القائمة.',
  transition: 'سُجّل قرار نهائي مختلف لهذا المراجع مسبقًا.',
  blocked: 'هناك طلب إلغاء أو تغيير قيد التنفيذ لهذا المراجع. انتظر ثم أعد المحاولة.',
  lock: 'النظام مشغول لحظيًا. أعد المحاولة.', unconfirmed: 'لم يتأكد الحفظ. تحقّق من الحالة قبل المحاولة مجددًا.'
};

function mkEntry(n, o) {
  var slot = 'S' + String(n).padStart(2, '0');
  var e = { slotId: slot, busNumber: n, patientName: 'مراجع ' + n, phoneMasked: '*******' + String(1000 + n),
    status: 'CONFIRMED', bookingState: 'BOOKED', attendanceState: 'AWAITING', bk: ('b' + n).padEnd(24, '0'),
    flags: { hasCalendarEvent: true, reservedStale: false, busUnavailable: false, duplicatePhone: false } };
  Object.keys(o || {}).forEach(function(k) { if (k === 'flags') Object.assign(e.flags, o.flags); else e[k] = o[k]; });
  return e;
}

function fixtureRows() {
  return [
    mkEntry(1, { patientName: 'أحمد علي حسين' }),
    mkEntry(2, { patientName: 'فاطمة محمد' }),
    mkEntry(3, { patientName: 'علي كاظم', phoneMasked: '*******3333', flags: { duplicatePhone: true } }),
    mkEntry(4, { patientName: 'مريم جاسم', status: 'RESERVED', bookingState: 'PENDING', attendanceState: 'NONE', flags: { hasCalendarEvent: false } }),
    mkEntry(5, { patientName: 'حسين عبد الله', status: 'RESERVED', bookingState: 'PENDING', attendanceState: 'NONE', flags: { hasCalendarEvent: false, reservedStale: true } }),
    mkEntry(6, { patientName: 'زينب كريم', flags: { hasCalendarEvent: false } }),
    mkEntry(7, { patientName: 'علي كاظم', phoneMasked: '*******3333', flags: { duplicatePhone: true } }),
    mkEntry(8, { patientName: 'سارة حيدر', busNumber: null, flags: { busUnavailable: true } }),
    mkEntry(9, { patientName: 'عمر نبيل', status: 'COMPLETED', attendanceState: 'PRESENT' }),
    mkEntry(10, { patientName: 'ليلى صباح', status: 'NO_SHOW', attendanceState: 'NO_SHOW' }),
    mkEntry(11, { patientName: '<img src=x onerror=alert(1)>' }),
    mkEntry(12, { patientName: 'محمد أحمد' })
  ];
}

function manyRows(n) {
  var rows = [];
  for (var i = 1; i <= n; i++) {
    rows.push(mkEntry(i, { patientName: 'مراجع رقم ' + i, status: i % 5 === 0 ? 'COMPLETED' : 'CONFIRMED', attendanceState: i % 5 === 0 ? 'PRESENT' : 'AWAITING' }));
  }
  return rows;
}

function createServer(clock, rows) {
  var J = function(v) { return JSON.parse(JSON.stringify(v)); };
  var S = { rows: J(rows), calls: [], version: 1, enabled: true, expired: false, boardFail: false, lockedLogin: false, token: 'tok-abc',
    degraded: [], auditFail: false, script: {}, latency: 300, markHook: null, revealFail: false,
    lastPresent: { slotId: 'S09', busNumber: 9, atMs: BASE_MS - 20 * 60000 } };
  function ok(data) { return { ok: true, data: J(data), serverNowMs: clock.now() }; }
  function fail(code, message, retryable, retryAfterSec) {
    var e = { ok: false, code: code, message: message, retryable: !!retryable };
    if (retryAfterSec) e.retryAfterSec = retryAfterSec;
    return e;
  }
  function auth(token) {
    if (!S.enabled) return fail('QUEUE_DISABLED', MSG.disabled, false);
    if (S.expired || token !== S.token) return fail('QUEUE_TOKEN_EXPIRED', MSG.expired, false);
    return null;
  }
  function find(slotId) { return S.rows.filter(function(r) { return r.slotId === slotId; })[0]; }
  S.byCall = function(fn) { return S.calls.filter(function(c) { return c.fn === fn; }); };
  S.handle = function(fn, args) {
    var bad, r;
    if (fn === 'QUEUE_login') {
      if (!S.enabled) return fail('QUEUE_DISABLED', MSG.disabled, false);
      if (S.lockedLogin) return fail('QUEUE_LOGIN_LOCKED', MSG.locked, false, 90);
      if (args[0] === 'sec1' && args[1] === PIN) return ok({ token: S.token, expiresAtMs: clock.now() + 12 * 3600000, operator: { id: 'sec1', label: 'السكرتيرة' } });
      return fail('QUEUE_LOGIN_FAILED', MSG.bad, false);
    }
    bad = auth(args[0]); if (bad) return bad;
    if (fn === 'QUEUE_getBoard') {
      if (S.boardFail) return fail('QUEUE_BOARD_READ_FAILED', MSG.boardFail, true);
      var v = 'v' + S.version, since = args[2];
      if (since && since === v) return ok({ dayKey: '20261116', generatedAtMs: clock.now(), boardVersion: v, unchanged: true });
      var st = { total: 0, awaiting: 0, present: 0, noShow: 0, incomplete: 0, lastPresent: S.lastPresent };
      S.rows.forEach(function(x) {
        if (x.bookingState === 'PENDING') { st.incomplete++; return; }
        st.total++;
        if (x.attendanceState === 'AWAITING') st.awaiting++; else if (x.attendanceState === 'PRESENT') st.present++; else st.noShow++;
      });
      return ok({ dayKey: '20261116', generatedAtMs: clock.now(), boardVersion: v, entries: S.rows, stats: st, degraded: S.degraded });
    }
    if (fn === 'QUEUE_mark') {
      var req = args[1];
      r = find(req.slotId);
      if (S.markHook) { var h = S.markHook(req, r); if (h) return h; }
      if (!r || r.bk !== req.bk) return fail('ATTENDANCE_BOOKING_CHANGED', MSG.changed, false);
      var target = req.decision === 'MARK_COMPLETED' ? 'COMPLETED' : 'NO_SHOW';
      if (r.status === target) return ok({ status: target, applied: false, alreadyApplied: true, auditRecorded: true, entry: r });
      if (r.status !== 'CONFIRMED') return fail('INVALID_TRANSITION', MSG.transition, false);
      r.status = target; r.attendanceState = target === 'COMPLETED' ? 'PRESENT' : 'NO_SHOW'; S.version++;
      if (target === 'COMPLETED') S.lastPresent = { slotId: r.slotId, busNumber: r.busNumber, atMs: clock.now() };
      return ok({ status: target, applied: true, alreadyApplied: false, auditRecorded: !S.auditFail, entry: r });
    }
    if (fn === 'QUEUE_revealPhone') {
      r = find(args[1]);
      if (S.revealFail) return fail('QUEUE_INTERNAL_ERROR', 'حدث خطأ غير متوقع. أعد المحاولة.', true);
      if (!r || r.bk !== args[2]) return fail('ATTENDANCE_BOOKING_CHANGED', MSG.changed, false);
      return ok({ phone: '07701234567' });
    }
    throw new TypeError('unknown function ' + fn);
  };
  // سلوك التسليم لكل استدعاء: normal | lost-response | lost-request | transport | transport-after-apply | late | {delay}
  S.invoke = function(name, args, okCb, failCb) {
    var idx = S.calls.length, beh = (S.script[name] && S.script[name].length) ? S.script[name].shift() : 'normal', env = null, ms = S.latency;
    S.calls.push({ fn: name, args: J(args), at: clock.now() });
    var apply = beh !== 'lost-request' && beh !== 'transport';
    if (apply) env = J(S.handle(name, args));
    if (beh && beh.delay) ms = beh.delay;
    if (beh === 'late') ms = 25000;
    if (beh === 'normal' || beh === 'late' || (beh && beh.delay)) clock.setTimeout(function() { okCb(env); }, ms);
    else if (beh === 'transport' || beh === 'transport-after-apply') clock.setTimeout(function() { failCb(new Error('network')); }, ms);
  };
  return S;
}

function makeRun(S) {
  function builder(okCb, failCb) {
    var b = { withSuccessHandler: function(f) { return builder(f, failCb); }, withFailureHandler: function(f) { return builder(okCb, f); } };
    ['QUEUE_login', 'QUEUE_getBoard', 'QUEUE_mark', 'QUEUE_revealPhone'].forEach(function(name) {
      b[name] = function() { S.invoke(name, Array.prototype.slice.call(arguments), okCb, failCb); };
    });
    return b;
  }
  return builder(function() {}, function() {});
}

// ─────────────────────────────────────────────────────────────
// بيئة التشغيل
// ─────────────────────────────────────────────────────────────

function makeEnv(opts) {
  opts = opts || {};
  var clock = createClock(BASE_MS), dom = createDom(), S = createServer(clock, opts.rows || fixtureRows());
  var storage = createStorage(opts.stored ? { 'qm1.session': JSON.stringify(opts.stored) } : {});
  var winL = {};
  var sandbox = { document: dom.document, google: { script: { run: makeRun(S) } }, sessionStorage: storage, navigator: { onLine: true },
    setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout, __nowMs: clock.now, console: { log: function() {} } };
  sandbox.__qm1TestState = null; // predeclared test-only slot; absent from production HTML
  sandbox.window = sandbox;
  sandbox.addEventListener = function(t, fn) { (winL[t] = winL[t] || []).push(fn); };
  var ctx = vm.createContext(sandbox);
  vm.runInContext('(function(){ var R = Date; class FD extends R { constructor(...a) { if (a.length === 0) super(__nowMs()); else super(...a); } static now() { return __nowMs(); } } globalThis.Date = FD; })();', ctx);
  var before = Object.keys(sandbox);
  vm.runInContext(TEST_SCRIPT, ctx, { filename: 'QueueUI.html#script (test-only instrumentation)' });
  // Capture test-only controller functions once; never read an app instance from window.QueueUI.
  var testController = sandbox.__qm1TestState;
  var testDispatch = testController && testController.dispatch;
  var testGetState = testController && testController.getState;
  var env = {
    clock: clock, dom: dom, S: S, storage: storage, ctx: ctx, root: dom.app, globalsAdded: Object.keys(sandbox).filter(function(k) { return before.indexOf(k) < 0; }),
    tick: function(ms) { return clock.advance(ms); }, flush: flush,
    qui: function() { return sandbox.QueueUI; },
    state: function() { return testGetState(); },
    controller: function() { return { dispatch: testDispatch, getState: testGetState }; },
    byId: function(id) { return dom.document.getElementById(id); },
    cards: function() { var ul = findAll(dom.app, function(n) { return n.tagName === 'UL'; })[0]; return ul ? ul.children : []; },
    card: function(slot) { return findAll(dom.app, function(n) { return n.tagName === 'LI' && n._a['data-slot'] === slot; })[0] || null; },
    setVisible: async function(v) { dom.document.hidden = !v; dom.document.dispatchEvent(mkEv('visibilitychange')); await flush(); },
    setOnline: async function(v) { sandbox.navigator.onLine = v; (winL[v ? 'online' : 'offline'] || []).forEach(function(fn) { fn(mkEv(v ? 'online' : 'offline')); }); await flush(); },
    click: async function(n) {
      assert.ok(n, 'element not found');
      assert.ok(isVisible(n), 'a user cannot click a hidden element: ' + n.textContent);
      assert.ok(!n.disabled, 'a user cannot click a disabled element: ' + n.textContent);
      n.dispatchEvent(mkEv('click')); await flush();
    },
    login: async function(id, pin) {
      var form = findAll(dom.app, function(n) { return n.tagName === 'FORM'; })[0];
      env.byId('qm-op').value = id || 'sec1'; env.byId('qm-pin').value = pin || PIN;
      form.dispatchEvent(mkEv('submit')); await clock.advance(1000);
    },
    type: async function(value) { var s = findAll(dom.app, function(n) { return n.tagName === 'INPUT' && n.getAttribute('type') === 'search'; })[0]; s.value = value; s.dispatchEvent(mkEv('input')); await flush(); },
    filter: async function(label) { await env.click(btn(dom.app, label)); },
    info: function(slot) {
      var li = env.card(slot); assert.ok(li, 'card ' + slot + ' is not rendered');
      var q = function(cls) { return findAll(li, function(n) { return classes(n).indexOf(cls) >= 0; })[0]; };
      return { li: li, name: q('name'), st: q('st'), bus: q('bus'), line: q('stat-line'), arm: q('arm'), next: q('nextb'),
        chips: findAll(li, function(n) { return classes(n).indexOf('chip') >= 0 && isVisible(n); }).map(function(n) { return n.textContent; }),
        ok: btn(li, '✓ حضر'), no: btn(li, '✗ لم يحضر'), undo: btn(li, 'تراجع'), verify: btn(li, 'تحقق من الحالة'), rev: btn(li, 'إظهار الرقم'),
        call: findAll(li, function(n) { return n.tagName === 'A'; })[0], text: visibleText(li) };
    },
    stats: function() {
      var out = {};
      findAll(dom.app, function(n) { return classes(n).indexOf('stat') >= 0; }).forEach(function(b) { out[b.children[1].textContent] = b.children[0].textContent; });
      return out;
    },
    visibleSlots: function() { return env.cards().filter(isVisible).map(function(c) { return c._a['data-slot']; }); },
    loginVisible: function() { return isVisible(findAll(dom.app, function(n) { return n.tagName === 'SECTION' && classes(n).indexOf('login') >= 0; })[0]); },
    boardVisible: function() { return isVisible(findAll(dom.app, function(n) { return n.tagName === 'SECTION' && classes(n).indexOf('board') >= 0; })[0]); },
    allText: function() { return visibleText(dom.app); },
    alerts: function() { return findAll(dom.app, function(n) { return n.getAttribute('role') === 'alert' && isVisible(n); }).map(function(n) { return n.textContent; }); }
  };
  return env;
}

async function boot(opts) { var env = makeEnv(opts); await env.flush(); return env; }
async function loggedIn(opts) { var env = await boot(opts); await env.login(); assert.ok(env.boardVisible(), 'board should be visible after login'); return env; }

async function tapAndFire(env, slot, label) {
  var i = env.info(slot);
  await env.click(label === 'no' ? i.no : i.ok);
  await env.tick(3000);
}

const tests = [];
function test(name, fn) { tests.push({ name: name, fn: fn }); }

// ═════════════════════════════════════════════════════════════
// QM-41 — صفحة واحدة بلا موارد خارجية ولا eval
// ═════════════════════════════════════════════════════════════

test('QM-41a (static): ملف واحد — سكربت واحد مضمّن وستايل واحد، بلا موارد خارجية', function() {
  assert.strictEqual(PARTS.scripts.length, 1);
  assert.ok(!/\bsrc\s*=/i.test(PARTS.scripts[0].attrs), 'script must be inline');
  assert.strictEqual(PARTS.styles.length, 1);
  assert.ok(!/http/i.test(HTML), 'no http/https anywhere (src, href, url(), strings, comments)');
  assert.ok(!/url\s*\(|@import|<link\b|<img\b|<iframe\b|<object\b|<embed\b|<audio\b|<video\b|<source\b|<svg\b|<base\b|<form[^>]*\baction\s*=/i.test(HTML));
  assert.ok(!/(?:src|href|action)\s*=\s*["']?\s*\/\//i.test(HTML), 'no protocol-relative URLs');
  var tags = {};
  (HTML.match(/<([a-z][a-z0-9]*)\b/gi) || []).forEach(function(t) { tags[t.slice(1).toLowerCase()] = true; });
  assert.deepStrictEqual(Object.keys(tags).sort(), ['body', 'div', 'head', 'html', 'meta', 'noscript', 'p', 'script', 'style', 'title']);
});

test('QM-41b (static): لا eval ولا new Function ولا مؤقتات نصية ولا استدعاءات شبكة غير google.script.run', function() {
  [
    [/\beval\s*\(/, 'eval('], [/\bnew\s+Function\b/, 'new Function'], [/(?:^|[^.\w])Function\s*\(/, 'Function('],
    [/set(?:Timeout|Interval)\s*\(\s*["'`]/, 'string timer'], [/\bdocument\s*\.\s*write/, 'document.write'], [/\bimportScripts\b|\bimport\s*\(/, 'dynamic import'],
    [/XMLHttpRequest|\bfetch\s*\(|WebSocket|EventSource|sendBeacon/, 'network API'], [/\blocalStorage\b|indexedDB|document\s*\.\s*cookie/, 'persistent storage'],
    [/javascript\s*:/i, 'javascript: URL'], [/\balert\s*\(|\bconfirm\s*\(|\bprompt\s*\(/, 'blocking dialogs'],
    [/Notification|serviceWorker|manifest|navigator\s*\.\s*share|createObjectURL|\.download\b|print\s*\(/, 'out of v1 scope (notifications, PWA, export)'], [/window\s*\.\s*open|location\s*\.\s*(?:href|assign|replace)/, 'navigation'], [/Math\s*\.\s*random/, 'Math.random']
  ].forEach(function(r) { assert.ok(!r[0].test(CODE), 'forbidden: ' + r[1]); });
  assert.ok(/google\.script\.run/.test(CODE), 'google.script.run is the only server channel');
  ['QUEUE_login', 'QUEUE_getBoard', 'QUEUE_mark', 'QUEUE_revealPhone'].forEach(function(fn) {
    assert.strictEqual((CODE.match(new RegExp("'" + fn + "'", 'g')) || []).length, 1, fn + ' appears once (single place to rename)');
  });
  assert.ok(/sessionStorage/.test(CODE), 'token lives in sessionStorage only');
});

test('QM-41c: السكربت يُجمَّع بصياغة صحيحة ولا يضيف عالمياً سوى QueueUI', function() {
  new vm.Script(SCRIPT, { filename: 'QueueUI.html#script' });
  var env = makeEnv();
  assert.deepStrictEqual(env.globalsAdded, ['QueueUI']);
  assert.strictEqual(typeof env.controller().dispatch, 'function',
    'isolated test controller must expose dispatch; captured keys=' + Object.keys(env.controller()).join(','));
  assert.strictEqual(Object.prototype.hasOwnProperty.call(env.qui(), 'app'), false,
    'the live application instance and its session state are never exported on window.QueueUI');
  assert.strictEqual(env.qui().getState, undefined, 'no live state accessor is public');
});

// ═════════════════════════════════════════════════════════════
// QM-42 — textContent فقط لبيانات المرضى
// ═════════════════════════════════════════════════════════════

test('QM-42a (static): لا innerHTML ولا outerHTML ولا insertAdjacentHTML ولا مُحلِّل HTML ولا معالجات inline', function() {
  assert.ok(!/innerHTML|outerHTML|insertAdjacentHTML|DOMParser|createContextualFragment|createRange|\.html\s*\(/.test(CODE));
  assert.ok(!/\son[a-z]+\s*=/i.test(HTML), 'no inline event handler attributes');
  assert.ok(/textContent/.test(CODE));
  assert.ok(!/tabindex/i.test(HTML));
});

test('QM-42b: اسم مراجع خبيث يظهر نصاً فقط (لا عنصر IMG ولا استدعاء innerHTML)', async function() {
  var env = await loggedIn();
  var i = env.info('S11');
  assert.strictEqual(i.name.textContent, '<img src=x onerror=alert(1)>');
  var tags = {};
  walk(env.root, function(n) { tags[n.tagName] = true; });
  assert.ok(!tags.IMG && !tags.SCRIPT && !tags.IFRAME, 'no element was created from patient data');
});

// ═════════════════════════════════════════════════════════════
// QM-43 — RTL عربي، خط ≥ 16px، أهداف لمس ≥ 48px، الحالة ليست باللون وحده
// ═════════════════════════════════════════════════════════════

test('QM-43a (static): RTL عربي كامل، viewport، تركيز مرئي، وعمود واحد بعرض أقصى 720px', function() {
  assert.ok(/<html lang="ar" dir="rtl">/.test(HTML));
  assert.ok(/<meta name="viewport" content="width=device-width, initial-scale=1/.test(HTML));
  assert.ok(/:focus-visible\s*\{[^}]*outline\s*:\s*3px/.test(CSS), 'visible keyboard focus indicator');
  assert.ok(/#app\s*\{[^}]*max-width\s*:\s*720px/.test(CSS) && /#app\s*\{[^}]*margin\s*:\s*0 auto/.test(CSS));
  assert.ok(/\.filters\s*\{[^}]*flex-wrap\s*:\s*wrap/.test(CSS), 'filters wrap instead of scrolling horizontally');
  var plainCss = CSS.replace(/@media\s*\([^)]*\)/g, '');
  assert.ok(!/overflow-x\s*:\s*(?:scroll|auto)/.test(plainCss) && !/min-width\s*:\s*\d{3,}px/.test(plainCss), 'no horizontal scrolling');
});

test('QM-43b (static): كل أحجام الخط 16px فأكثر وكل أهداف اللمس 48px فأكثر', function() {
  var sizes = [];
  CSS.replace(/font-size\s*:\s*([0-9.]+)\s*(px|rem|em|%)/g, function(m, v, u) { sizes.push([parseFloat(v), u]); return m; });
  CSS.replace(/font\s*:\s*([0-9.]+)px/g, function(m, v) { sizes.push([parseFloat(v), 'px']); return m; });
  assert.ok(sizes.length >= 5);
  sizes.forEach(function(s) { assert.strictEqual(s[1], 'px', 'font sizes are px'); assert.ok(s[0] >= 16, 'font-size ' + s[0] + 'px < 16px'); });
  var rules = [], m, re = /([^{}]+)\{([^{}]*)\}/g;
  while ((m = re.exec(CSS))) rules.push({ sel: m[1].trim(), body: m[2] });
  var targets = rules.filter(function(r) { return /(^|,)\s*(button|a\.btn|input)\b/.test(r.sel); });
  var minH = targets.map(function(r) { var h = /min-height\s*:\s*(\d+)px/.exec(r.body); return h ? +h[1] : 0; });
  assert.ok(minH.some(function(h) { return h >= 48; }), 'button/link min-height >= 48px');
  assert.ok(/button,a\.btn\s*\{[^}]*min-width\s*:\s*48px/.test(CSS.replace(/\s+/g, '')) || /min-width\s*:\s*48px/.test(CSS));
  rules.forEach(function(r) {
    var h = /(?:^|;)\s*(?:min-)?height\s*:\s*(\d+)px/.exec(r.body);
    if (h && /button|\.btn|input/.test(r.sel)) assert.ok(+h[1] >= 48, r.sel + ' height ' + h[1] + 'px < 48px');
  });
});

test('QM-43c: الحالة لا تعتمد على اللون وحده — كل شارة حالة فيها رمز ونص', async function() {
  var env = await loggedIn();
  var expect = { S01: ['⏳', 'بانتظار'], S04: ['…', 'حجز غير مكتمل'], S09: ['✓', 'حضر'], S10: ['✗', 'لم يحضر'] };
  Object.keys(expect).forEach(function(slot) {
    var t = env.info(slot).st.textContent;
    assert.ok(t.indexOf(expect[slot][0]) >= 0 && t.indexOf(expect[slot][1]) >= 0, slot + ' badge: ' + t);
  });
  var i = env.info('S01');
  assert.strictEqual(i.ok.textContent, '✓ حضر'); assert.strictEqual(i.no.textContent, '✗ لم يحضر');
  assert.strictEqual(i.chips.length, 0);
  ['S03', 'S05', 'S06', 'S08'].forEach(function(slot) { env.info(slot).chips.forEach(function(c) { assert.ok(c.indexOf('⚠') === 0, 'chip has an icon: ' + c); }); });
});

test('QM-43d: كل العناصر التفاعلية أصلية (button/input/a/form) فتعمل بلوحة المفاتيح، ويُنقل التركيز إلى «تراجع»', async function() {
  var env = await loggedIn();
  var allowed = { BUTTON: 1, INPUT: 1, A: 1, FORM: 1 };
  walk(env.root, function(n) { if ((n._l.click && n._l.click.length) || (n._l.input && n._l.input.length) || (n._l.submit && n._l.submit.length)) assert.ok(allowed[n.tagName], n.tagName + ' has handlers but is not natively focusable'); });
  await env.click(env.info('S01').ok);
  assert.strictEqual(env.dom.document.activeElement, env.info('S01').undo, 'focus moves to the undo button when a decision is armed');
});

// ═════════════════════════════════════════════════════════════
// الدخول والجلسة
// ═════════════════════════════════════════════════════════════

test('UI-login-a: بلا جلسة محفوظة → شاشة الدخول فقط، ولا نداء للخادم', async function() {
  var env = await boot();
  assert.ok(env.loginVisible() && !env.boardVisible());
  assert.strictEqual(env.S.calls.length, 0);
  var form = findAll(env.root, function(n) { return n.tagName === 'FORM'; })[0];
  assert.ok(form._l.submit.length === 1);
  assert.strictEqual(env.byId('qm-pin').getAttribute('type'), 'password');
});

test('UI-login-b: نجاح الدخول — الرمز في sessionStorage فقط، ولا PIN في أي مكان، ثم تُحمَّل اللوحة', async function() {
  var env = await boot();
  env.byId('qm-op').value = 'sec1'; env.byId('qm-pin').value = PIN;
  findAll(env.root, function(n) { return n.tagName === 'FORM'; })[0].dispatchEvent(mkEv('submit'));
  assert.strictEqual(env.byId('qm-pin').value, '', 'PIN field is cleared immediately on submit');
  await env.tick(1000);
  assert.ok(env.boardVisible() && !env.loginVisible());
  assert.deepStrictEqual(env.S.byCall('QUEUE_login').map(function(c) { return c.args; }), [['sec1', PIN]]);
  var stored = JSON.parse(env.storage.raw['qm1.session']);
  assert.deepStrictEqual(Object.keys(stored).sort(), ['expiresAtMs', 'operator', 'token']);
  assert.strictEqual(stored.token, 'tok-abc');
  var everything = JSON.stringify([env.storage.raw, env.state(), env.allText()]);
  assert.ok(!everything.includes(PIN), 'PIN is never retained');
  walk(env.root, function(n) { assert.notStrictEqual(n.value, PIN); });
  var bc = env.S.byCall('QUEUE_getBoard');
  assert.deepStrictEqual(bc[0].args, ['tok-abc', null, ''], 'first board request carries the token and asks for the full payload');
});

test('UI-login-c: فشل الدخول — رسالة الخادم في تنبيه، ولا لوحة، والزر يعود متاحاً', async function() {
  var env = await boot();
  await env.login('sec1', 'wrong-pin');
  assert.ok(env.loginVisible() && !env.boardVisible());
  assert.ok(env.alerts().indexOf(MSG.bad) >= 0);
  assert.strictEqual(env.byId('qm-pin').value, '');
  var go = findAll(env.root, function(n) { return n.tagName === 'BUTTON' && n.getAttribute('type') === 'submit'; })[0];
  assert.strictEqual(go.disabled, false);
  assert.strictEqual(env.storage.raw['qm1.session'], undefined);
});

test('UI-login-d: القفل المؤقت يعطّل زر الدخول ويعرض العدّ التنازلي ثم يعود', async function() {
  var env = await boot();
  env.S.lockedLogin = true;
  await env.login('sec1', PIN);
  var go = findAll(env.root, function(n) { return n.tagName === 'BUTTON' && n.getAttribute('type') === 'submit'; })[0];
  assert.ok(env.alerts().indexOf(MSG.locked) >= 0);
  assert.strictEqual(go.disabled, true);
  assert.ok(/يمكنك المحاولة بعد \d+ ث/.test(env.allText()));
  await env.tick(91000);
  assert.strictEqual(go.disabled, false);
  assert.ok(!/يمكنك المحاولة بعد/.test(env.allText()));
});

test('UI-login-e: انقطاع الشبكة أثناء الدخول يعرض رسالة اتصال ولا يترك الواجهة عالقة', async function() {
  var env = await boot();
  env.S.script.QUEUE_login = ['transport'];
  await env.login('sec1', PIN);
  assert.ok(env.alerts().some(function(a) { return a.indexOf('تعذّر الاتصال بالخادم') === 0; }));
  env.S.script.QUEUE_login = ['lost-request'];
  await env.login('sec1', PIN);
  await env.tick(20000);
  assert.ok(env.alerts().some(function(a) { return a.indexOf('تعذّر الاتصال بالخادم') === 0; }), 'login request timeout is reported');
  var go = findAll(env.root, function(n) { return n.tagName === 'BUTTON' && n.getAttribute('type') === 'submit'; })[0];
  assert.strictEqual(go.disabled, false);
});

test('QM-49a: جلسة محفوظة في sessionStorage → اللوحة مباشرة، ورمز منتهٍ يعيد شاشة الدخول', async function() {
  var env = await boot({ stored: { token: 'tok-abc', expiresAtMs: BASE_MS + 1e7, operator: { id: 'sec1', label: 'السكرتيرة' } } });
  await env.tick(1000);
  assert.ok(env.boardVisible());
  assert.strictEqual(env.S.byCall('QUEUE_login').length, 0);

  var env2 = await boot({ stored: { token: 'stale-token', expiresAtMs: BASE_MS + 1e7, operator: { id: 'sec1', label: 'x' } } });
  await env2.tick(1000);
  assert.ok(env2.loginVisible() && !env2.boardVisible());
  assert.ok(env2.alerts().indexOf(MSG.expired) >= 0);
  assert.strictEqual(env2.storage.raw['qm1.session'], undefined, 'invalid token is removed');
});

test('QM-49b: انتهاء الجلسة أثناء العمل → شاشة الدخول بلا بيانات مرضى في DOM، وحالة العرض محفوظة بعد الدخول من جديد', async function() {
  var env = await loggedIn();
  await env.type('فاطمة'); await env.filter('بانتظار');
  assert.deepStrictEqual(env.visibleSlots(), ['S02']);
  env.S.expired = true;
  await env.tick(10400);
  assert.ok(env.loginVisible() && !env.boardVisible());
  assert.ok(env.alerts().indexOf(MSG.expired) >= 0);
  assert.strictEqual(env.storage.raw['qm1.session'], undefined, 'token cleared');
  var dump = JSON.stringify(env.dom.document.body, function(k, v) { return (k === 'parentNode' || k === '_l') ? undefined : v; });
  ['فاطمة محمد', 'أحمد علي', 'علي كاظم', 'عمر نبيل', '*******1002'].forEach(function(secret) { assert.ok(!dump.includes(secret), 'patient data left in the DOM: ' + secret); });
  var before = env.S.calls.length;
  await env.tick(120000);
  assert.strictEqual(env.S.calls.length, before, 'no polling without a session');

  env.S.expired = false;
  await env.login();
  assert.ok(env.boardVisible());
  var search = findAll(env.root, function(n) { return n.getAttribute('type') === 'search'; })[0];
  assert.strictEqual(search.value, 'فاطمة', 'search text survives session expiry');
  assert.strictEqual(btn(env.root, 'بانتظار').getAttribute('aria-pressed'), 'true', 'filter survives session expiry');
  assert.deepStrictEqual(env.visibleSlots(), ['S02']);
});

test('QM-49c: تسجيل الخروج يمسح الرمز ويوقف التحديث ويصفّر العرض', async function() {
  var env = await loggedIn();
  await env.type('أحمد');
  await env.click(btn(env.root, 'خروج'));
  assert.ok(env.loginVisible());
  assert.strictEqual(env.storage.raw['qm1.session'], undefined);
  var before = env.S.calls.length;
  await env.tick(120000);
  assert.strictEqual(env.S.calls.length, before);
  await env.login();
  var search = findAll(env.root, function(n) { return n.getAttribute('type') === 'search'; })[0];
  assert.strictEqual(search.value, '');
  assert.strictEqual(btn(env.root, 'الكل').getAttribute('aria-pressed'), 'true');
});

test('UI-login-f: حقول فارغة لا ترسل شيئاً؛ والخدمة المتوقفة تُعرض بنصها', async function() {
  var env = await boot();
  var form = findAll(env.root, function(n) { return n.tagName === 'FORM'; })[0];
  env.byId('qm-op').value = ''; env.byId('qm-pin').value = '';
  form.dispatchEvent(mkEv('submit')); await env.flush();
  assert.ok(env.alerts().indexOf('أدخل المعرّف والرقم السري.') >= 0);
  assert.strictEqual(env.S.calls.length, 0);
  env.S.enabled = false;
  await env.login();
  assert.ok(env.alerts().indexOf(MSG.disabled) >= 0);
});

test('UI-storage: sessionStorage غير متاح أو تالف → تعمل الواجهة بالذاكرة ولا ينهار شيء', async function() {
  var env = await boot({ stored: null });
  var bad = { getItem: function() { throw new Error('blocked'); }, setItem: function() { throw new Error('blocked'); }, removeItem: function() { throw new Error('blocked'); } };
  var clock = createClock(BASE_MS), dom = createDom(), S = createServer(clock, fixtureRows());
  var winL = {};
  var sandbox = { document: dom.document, google: { script: { run: makeRun(S) } }, get sessionStorage() { throw new Error('SecurityError'); }, navigator: { onLine: true },
    setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout, __nowMs: clock.now, console: { log: function() {} } };
  sandbox.window = sandbox; sandbox.addEventListener = function() {};
  var ctx = vm.createContext(sandbox);
  vm.runInContext('(function(){ var R = Date; class FD extends R { constructor(...a) { if (a.length === 0) super(__nowMs()); else super(...a); } static now() { return __nowMs(); } } globalThis.Date = FD; })();', ctx);
  vm.runInContext(SCRIPT, ctx);
  dom.document.getElementById('qm-op').value = 'sec1'; dom.document.getElementById('qm-pin').value = PIN;
  findAll(dom.app, function(n) { return n.tagName === 'FORM'; })[0].dispatchEvent(mkEv('submit'));
  await clock.advance(1000);
  assert.ok(isVisible(findAll(dom.app, function(n) { return classes(n).indexOf('board') >= 0 && n.tagName === 'SECTION'; })[0]), 'works without sessionStorage');
  assert.strictEqual(S.byCall('QUEUE_getBoard').length >= 1, true);
  void bad; void env;
  var env3 = await boot();
  env3.storage.raw['qm1.session'] = '{not json';
  var env4 = makeEnv({ stored: { token: 5 } });
  await env4.flush();
  assert.ok(env4.loginVisible() && env4.S.calls.length === 0, 'a malformed stored session is ignored');
});

test('QM-49d: رمز QUEUE_TOKEN_INVALID أثناء الاستطلاع يعيد شاشة الدخول كالمنتهي', async function() {
  var env = await loggedIn();
  env.S.token = 'rotated-token';
  await env.tick(10400);
  assert.ok(env.loginVisible());
  assert.ok(env.alerts().indexOf(MSG.expired) >= 0);
});

// ═════════════════════════════════════════════════════════════
// QM-44 — ضغطة واحدة + تراجع 3 ثوانٍ
// ═════════════════════════════════════════════════════════════

test('QM-44a: ضغطة واحدة تعرض «سيُسجَّل حضور باص 1 خلال 3 ث» ولا إرسال قبل انقضاء 3 ثوانٍ ثم إرسال واحد', async function() {
  var env = await loggedIn();
  var i = env.info('S01');
  var tapAt = env.clock.now();
  await env.click(i.ok);
  i = env.info('S01');
  assert.strictEqual(i.arm.textContent, 'سيُسجَّل حضور باص 1 خلال 3 ث');
  assert.ok(isVisible(i.arm) && isVisible(i.undo) && !isVisible(i.ok) && !isVisible(i.no));
  assert.strictEqual(env.S.byCall('QUEUE_mark').length, 0);
  await env.tick(2999);
  assert.strictEqual(env.S.byCall('QUEUE_mark').length, 0, 'nothing is sent before the 3 seconds elapse');
  assert.ok(/خلال [12] ث$/.test(env.info('S01').arm.textContent), 'countdown ticks down');
  await env.tick(1);
  var marks = env.S.byCall('QUEUE_mark');
  assert.strictEqual(marks.length, 1);
  assert.strictEqual(marks[0].at, tapAt + 3000);
  assert.strictEqual(marks[0].args[0], 'tok-abc');
  assert.deepStrictEqual(Object.keys(marks[0].args[1]).sort(), ['bk', 'clientRequestId', 'decision', 'slotId']);
  assert.strictEqual(marks[0].args[1].bk, 'b1'.padEnd(24, '0'));
  assert.strictEqual(marks[0].args[1].slotId, 'S01');
  assert.strictEqual(marks[0].args[1].decision, 'MARK_COMPLETED');
  assert.ok(typeof marks[0].args[1].clientRequestId === 'string' && marks[0].args[1].clientRequestId.length > 3);
});

test('QM-44b: «لم يحضر» يرسل MARK_NO_SHOW، والتراجع قبل 3 ثوانٍ لا يرسل شيئاً ويعيد الأزرار', async function() {
  var env = await loggedIn();
  await env.click(env.info('S02').no);
  assert.strictEqual(env.info('S02').arm.textContent, 'سيُسجَّل عدم حضور باص 2 خلال 3 ث');
  await env.tick(2000);
  await env.click(env.info('S02').undo);
  var i = env.info('S02');
  assert.ok(isVisible(i.ok) && isVisible(i.no) && !isVisible(i.undo) && !i.ok.disabled);
  await env.tick(10000);
  assert.strictEqual(env.S.byCall('QUEUE_mark').length, 0, 'undo sends nothing');

  await env.click(env.info('S02').no); await env.tick(3000);
  var m = env.S.byCall('QUEUE_mark');
  assert.strictEqual(m.length, 1);
  assert.strictEqual(m[0].args[1].decision, 'MARK_NO_SHOW');
});

test('QM-44c: ضغط مزدوج وأحداث مكررة لا تنتج أكثر من طلب واحد للصف نفسه', async function() {
  var env = await loggedIn();
  var app = env.controller();
  app.dispatch({ type: 'TAP', slotId: 'S01', decision: 'MARK_COMPLETED' });
  app.dispatch({ type: 'TAP', slotId: 'S01', decision: 'MARK_COMPLETED' });
  app.dispatch({ type: 'TAP', slotId: 'S01', decision: 'MARK_NO_SHOW' });
  await env.tick(3000);
  app.dispatch({ type: 'TAP', slotId: 'S01', decision: 'MARK_COMPLETED' });
  await env.tick(5000);
  assert.strictEqual(env.S.byCall('QUEUE_mark').length, 1);
  assert.strictEqual(env.S.byCall('QUEUE_mark')[0].args[1].decision, 'MARK_COMPLETED');
});

test('QM-44d: تغيّر الحجز أثناء الثواني الثلاث → لا إرسال أبداً ورسالة «تغيّر هذا الحجز»', async function() {
  var env = await loggedIn();
  await env.tick(7000);
  await env.click(env.info('S01').ok);                    // الإرسال المقرر عند t+3000
  env.S.rows[0].bk = 'zz'.padEnd(24, '1'); env.S.version++;
  await env.tick(2960);                                    // يصل الاستطلاع (t+2900) بالحجز الجديد قبل الإرسال (t+3000)
  var i = env.info('S01');
  assert.strictEqual(i.line.textContent, MSG.changed);
  assert.ok(!isVisible(i.undo) && isVisible(i.ok), 'armed state cancelled, new booking can be marked');
  await env.tick(5000);
  assert.strictEqual(env.S.byCall('QUEUE_mark').length, 0, 'a cancelled arm never sends');
});

test('QM-44e: سُجّل الصف نهائياً من مشغّل آخر أثناء الثواني الثلاث → تُلغى البطاقة بلا إرسال', async function() {
  var env = await loggedIn();
  await env.tick(7000);
  await env.click(env.info('S02').no);
  env.S.rows[1].status = 'COMPLETED'; env.S.rows[1].attendanceState = 'PRESENT'; env.S.version++;
  await env.tick(6000);
  assert.strictEqual(env.S.byCall('QUEUE_mark').length, 0);
  var i = env.info('S02');
  assert.ok(/done/.test(i.li.className) && /✓ حضر/.test(i.st.textContent));
  assert.ok(!isVisible(i.arm) && !isVisible(i.undo));
});

// ═════════════════════════════════════════════════════════════
// QM-45 — لا نجاح قبل رد الخادم، والبطاقة من entry المرتجع فقط
// ═════════════════════════════════════════════════════════════

test('QM-45a: أثناء «جارٍ الحفظ...» لا نجاح ولا تغيير في الإحصائيات؛ الأزرار ظاهرة ومعطّلة', async function() {
  var env = await loggedIn();
  env.S.script.QUEUE_mark = [{ delay: 2000 }];
  var before = env.stats();
  await env.click(env.info('S01').ok);
  await env.tick(3000);
  var i = env.info('S01');
  assert.strictEqual(i.line.textContent, 'جارٍ الحفظ...');
  assert.ok(isVisible(i.ok) && isVisible(i.no) && i.ok.disabled && i.no.disabled, 'buttons are shown but disabled while saving');
  assert.ok(!/done/.test(i.li.className));
  await env.tick(1500);
  assert.deepStrictEqual(env.stats(), before, 'no optimistic stats update before the server replies');
  assert.strictEqual(env.info('S01').line.textContent, 'جارٍ الحفظ...');
  await env.tick(1000);
  i = env.info('S01');
  assert.ok(/done/.test(i.li.className));
  assert.ok(/^✓ حضر · /.test(i.line.textContent));
  assert.strictEqual(env.stats()['بانتظار'], '7'); assert.strictEqual(env.stats()['حضروا'], '2');
});

test('QM-45b: البطاقة والإحصائيات تُحدَّث من entry المرتجع فقط (حتى لو خالف توقع الواجهة)', async function() {
  var env = await loggedIn();
  env.S.markHook = function(req, row) {
    var e = JSON.parse(JSON.stringify(row)); e.status = 'COMPLETED'; e.attendanceState = 'PRESENT'; e.patientName = 'اسم كما أعاده الخادم'; e.busNumber = 77;
    return { ok: true, data: { status: 'COMPLETED', applied: true, alreadyApplied: false, auditRecorded: true, entry: e }, serverNowMs: env.clock.now() };
  };
  await tapAndFire(env, 'S01'); await env.tick(500);
  var i = env.info('S01');
  assert.strictEqual(i.name.textContent, 'اسم كما أعاده الخادم');
  assert.strictEqual(i.bus.children[1].textContent, '77');
  assert.ok(/^باص 77 · /.test(env.stats()['آخر حضور']), 'last-present uses the returned entry');
});

test('QM-45c: auditRecorded=false يعرض تحذير «السجل يحتاج مراجعة» والتسجيل ناجح', async function() {
  var env = await loggedIn();
  env.S.auditFail = true;
  await tapAndFire(env, 'S01'); await env.tick(500);
  var i = env.info('S01');
  assert.ok(/done/.test(i.li.className));
  assert.ok(i.line.textContent.indexOf('السجل يحتاج مراجعة') >= 0);
  assert.ok(classes(i.line).indexOf('bad') >= 0);
});

test('QM-45d: استجابة استطلاع قديمة (أُرسلت قبل التسجيل) لا تعيد الصف إلى «بانتظار»', async function() {
  var env = await loggedIn();
  await env.tick(7000);                       // T0+7000 (الاستطلاع التالي عند T0+10600)
  env.S.version++;                            // تغيّر الإصدار: الاستطلاع القادم لقطة كاملة تحوي S01 «بانتظار»
  env.S.script.QUEUE_getBoard = [{ delay: 5000 }];
  await env.click(env.info('S01').ok);        // ينطلق الإرسال عند T0+10000
  await env.tick(3300);                       // الإرسال t+3000 ← استجابة t+3300
  await env.tick(300);
  var i = env.info('S01');
  assert.ok(/done/.test(i.li.className), 'row is marked');
  await env.tick(6000);                       // تصل استجابة الاستطلاع القديمة
  i = env.info('S01');
  assert.ok(/done/.test(i.li.className) && /^✓ حضر/.test(i.st.textContent), 'stale poll must not revert the row');
  assert.strictEqual(env.stats()['بانتظار'], '7');
  var polls = env.S.byCall('QUEUE_getBoard');
  assert.notStrictEqual(polls[1].args[2], 'v' + env.S.version, 'the in-flight poll was requested before the mark and carried a full stale snapshot');
  await env.tick(10400);
  assert.ok(/done/.test(env.info('S01').li.className), 'the next poll (newer than the mark) agrees with the local state');
});

// ═════════════════════════════════════════════════════════════
// QM-46 — غير مؤكد ثم تحقق، ولا إعادة قبل التحقق
// ═════════════════════════════════════════════════════════════

test('QM-46a: ضياع الاستجابة بعد التطبيق → «غير مؤكد» ثم تحقق بلوحة كاملة فيُثبَّت النجاح بلا إعادة إرسال', async function() {
  var env = await loggedIn();
  env.S.script.QUEUE_mark = ['lost-response'];
  await tapAndFire(env, 'S01');
  await env.tick(19999);
  assert.strictEqual(env.info('S01').line.textContent, 'جارٍ الحفظ...');
  var boardsBefore = env.S.byCall('QUEUE_getBoard').length;
  await env.tick(1);
  var i = env.info('S01');
  assert.strictEqual(i.line.textContent, 'غير مؤكد — جارٍ التحقق من الحالة...');
  assert.ok(!isVisible(i.ok) && !isVisible(i.no), 'no retry offered before verification');
  var boards = env.S.byCall('QUEUE_getBoard');
  assert.strictEqual(boards.length, boardsBefore + 1, 'a verification board fetch is issued');
  assert.deepStrictEqual(boards[boards.length - 1].args, ['tok-abc', '20261116', ''], 'verification asks for the full payload for the selected day');
  await env.tick(500);
  i = env.info('S01');
  assert.ok(/done/.test(i.li.className));
  assert.ok(i.line.textContent.indexOf('✓ حضر') === 0 && i.line.textContent.indexOf('تأكد التسجيل بعد انقطاع الاتصال') > 0);
  assert.strictEqual(env.S.byCall('QUEUE_mark').length, 1, 'never re-sent');
});

test('QM-46b: الطلب لم يصل الخادم → التحقق يجده «بانتظار» → فشل قابل للإعادة وتعود الأزرار', async function() {
  var env = await loggedIn();
  env.S.script.QUEUE_mark = ['lost-request'];
  await tapAndFire(env, 'S01');
  await env.tick(20800);
  var i = env.info('S01');
  assert.strictEqual(i.line.textContent, 'لم يُسجَّل الطلب. يمكنك المحاولة مجددًا.');
  assert.ok(isVisible(i.ok) && isVisible(i.no) && !i.ok.disabled);
  await env.click(i.ok); await env.tick(3500);
  assert.strictEqual(env.S.byCall('QUEUE_mark').length, 2);
  assert.ok(/done/.test(env.info('S01').li.className));
});

test('QM-46c: انقطاع أثناء الإرسال ثم فشل التحقق → يبقى «غير مؤكد» بزر «تحقق من الحالة» بلا أزرار قرار ولا إعادة إرسال', async function() {
  var env = await loggedIn();
  env.S.script.QUEUE_mark = ['transport-after-apply'];
  env.S.script.QUEUE_getBoard = ['transport'];
  await tapAndFire(env, 'S01'); await env.tick(400);
  await env.tick(400);
  var i = env.info('S01');
  assert.ok(i.line.textContent.indexOf('غير مؤكد — تعذّر التحقق من الحالة') === 0, i.line.textContent);
  assert.ok(isVisible(i.verify) && !isVisible(i.ok) && !isVisible(i.no));
  assert.ok(env.alerts().indexOf('لا يوجد اتصال بالخادم. الأزرار معطّلة حتى يعود الاتصال.') >= 0 || env.allText().indexOf('غير متصل') >= 0);
  assert.strictEqual(env.S.byCall('QUEUE_mark').length, 1);
  await env.tick(21000);                       // استطلاع بتراجع أسّي يتحقق تلقائياً
  assert.strictEqual(env.S.byCall('QUEUE_mark').length, 1, 'still never re-sent');
  i = env.info('S01');
  assert.ok(/done/.test(i.li.className), 'the regular poll resolved the unknown card (the write had been applied)');
});

test('QM-46d: زر «تحقق من الحالة» اليدوي يعيد التحقق ويحسم البطاقة', async function() {
  var env = await loggedIn();
  env.S.script.QUEUE_mark = ['transport'];
  env.S.script.QUEUE_getBoard = ['transport'];
  await tapAndFire(env, 'S01'); await env.tick(800);
  var i = env.info('S01');
  assert.ok(isVisible(i.verify));
  var before = env.S.byCall('QUEUE_getBoard').length;
  await env.click(i.verify); await env.tick(400);
  assert.strictEqual(env.S.byCall('QUEUE_getBoard').length, before + 1);
  i = env.info('S01');
  assert.strictEqual(i.line.textContent, 'لم يُسجَّل الطلب. يمكنك المحاولة مجددًا.', 'transport failure before apply => verification shows it was not applied');
  assert.ok(isVisible(i.ok));
});

test('QM-46e: استجابة متأخرة بعد المهلة لا تكسر شيئاً وتُثبَّت من entry المرتجع', async function() {
  var env = await loggedIn();
  env.S.script.QUEUE_mark = ['late'];
  await tapAndFire(env, 'S01');
  await env.tick(21000);
  assert.ok(/done/.test(env.info('S01').li.className));
  await env.tick(6000);
  assert.ok(/done/.test(env.info('S01').li.className));
  assert.strictEqual(env.S.byCall('QUEUE_mark').length, 1);
});

test('QM-46f: رمز «لم يتأكد الحفظ» من الخادم يُعامَل كغير مؤكد ويُتحقق منه', async function() {
  var env = await loggedIn();
  env.S.markHook = function() { return { ok: false, code: 'ATTENDANCE_WRITE_NOT_CONFIRMED', message: MSG.unconfirmed, retryable: false }; };
  await tapAndFire(env, 'S01'); await env.tick(350);
  var i = env.info('S01');
  assert.ok(i.line.textContent.indexOf('غير مؤكد') === 0);
  assert.ok(!isVisible(i.ok));
  assert.strictEqual(env.S.byCall('QUEUE_mark').length, 1);
});

// ═════════════════════════════════════════════════════════════
// QM-47 — رسائل الأخطاء العربية وتحديث اللوحة
// ═════════════════════════════════════════════════════════════

test('QM-47a: ATTENDANCE_BOOKING_CHANGED — رسالة عربية وتحديث اللوحة؛ الحجز الجديد يقبل الضغط', async function() {
  var env = await loggedIn();
  env.S.script.QUEUE_mark = ['normal'];
  env.S.rows[0].bk = 'zz'.padEnd(24, '1');      // استُبدل الحجز على الفتحة نفسها
  env.S.version++;
  var boardsBefore = env.S.byCall('QUEUE_getBoard').length;
  await tapAndFire(env, 'S01'); await env.tick(350);
  var i = env.info('S01');
  assert.strictEqual(i.line.textContent, MSG.changed);
  assert.strictEqual(env.S.byCall('QUEUE_getBoard').length, boardsBefore + 1, 'board refreshed');
  await env.tick(400);
  i = env.info('S01');
  assert.strictEqual(i.line.textContent, MSG.changed);
  assert.ok(isVisible(i.ok) && !i.ok.disabled, 'the new booking can be marked');
  await env.click(i.ok); await env.tick(3400);
  assert.strictEqual(env.S.byCall('QUEUE_mark')[1].args[1].bk, 'zz'.padEnd(24, '1'), 'retry uses the refreshed bk');
});

test('QM-47b: INVALID_TRANSITION / TRANSITION_INVALID — رسالة «قرار نهائي مختلف» ثم تُنظَّف الملاحظة بعد 30 ثانية', async function() {
  ['INVALID_TRANSITION', 'TRANSITION_INVALID'].forEach(function() {});
  var env = await loggedIn();
  env.S.rows[0].status = 'NO_SHOW'; env.S.rows[0].attendanceState = 'NO_SHOW'; env.S.version++;
  await tapAndFire(env, 'S01'); await env.tick(350);
  var i = env.info('S01');
  assert.strictEqual(i.line.textContent, MSG.transition);
  assert.ok(isVisible(i.line) && !isVisible(i.ok));
  await env.tick(500);
  i = env.info('S01');
  assert.ok(/done/.test(i.li.className), 'board refreshed: the row now shows the final state');
  assert.strictEqual(i.line.textContent, MSG.transition, 'the explanation stays visible after the refresh');
  await env.tick(32000);
  assert.ok(!isVisible(env.info('S01').line), 'the note is cleaned up later');

  var env2 = await loggedIn();
  env2.S.markHook = function() { return { ok: false, code: 'TRANSITION_INVALID', message: MSG.transition, retryable: false }; };
  await tapAndFire(env2, 'S02'); await env2.tick(350);
  assert.strictEqual(env2.info('S02').line.textContent, MSG.transition);
  env2.S.markHook = function() { return { ok: false, code: 'TRANSITION_INVALID', retryable: false }; };
  await env2.click(env2.info('S03').ok); await env2.tick(3350);
  assert.strictEqual(env2.info('S03').line.textContent, MSG.transition, 'fallback table when the envelope has no message');
  env2.S.markHook = function() { return { ok: false, code: 'INVALID_TRANSITION', retryable: false }; };
  await env2.click(env2.info('S06').ok); await env2.tick(3350);
  assert.strictEqual(env2.info('S06').line.textContent, MSG.transition, 'repository code name INVALID_TRANSITION has the same fallback');
});

test('QM-47c: ATTENDANCE_BLOCKED_BY_LIFECYCLE — رسالة عربية وإعادة محاولة ممكنة وتحديث اللوحة', async function() {
  var env = await loggedIn();
  var n = 0;
  env.S.markHook = function() { n++; return n === 1 ? { ok: false, code: 'ATTENDANCE_BLOCKED_BY_LIFECYCLE', message: MSG.blocked, retryable: true } : null; };
  var boardsBefore = env.S.byCall('QUEUE_getBoard').length;
  await tapAndFire(env, 'S01'); await env.tick(350);
  var i = env.info('S01');
  assert.strictEqual(i.line.textContent, MSG.blocked);
  assert.ok(isVisible(i.ok) && isVisible(i.no), 'retryable error => decision buttons are back');
  assert.strictEqual(env.S.byCall('QUEUE_getBoard').length, boardsBefore + 1);
  await env.tick(500);
  await env.click(env.info('S01').ok); await env.tick(3500);
  assert.ok(/done/.test(env.info('S01').li.className));
});

test('QM-47d: أخطاء أخرى من الجدول (LOCK_TIMEOUT غير مصرّح… ) تُعرض بنصها، وغير القابلة للإعادة تخفي الأزرار', async function() {
  var env = await loggedIn();
  env.S.markHook = function() { return { ok: false, code: 'LOCK_TIMEOUT', message: MSG.lock, retryable: true }; };
  await tapAndFire(env, 'S01'); await env.tick(350);
  assert.strictEqual(env.info('S01').line.textContent, MSG.lock);
  assert.ok(isVisible(env.info('S01').ok));

  env.S.markHook = function() { return { ok: false, code: 'ATTENDANCE_OPERATOR_UNAUTHORIZED', retryable: false }; };
  await tapAndFire(env, 'S02'); await env.tick(350);
  var i = env.info('S02');
  assert.strictEqual(i.line.textContent, 'غير مصرّح لك بهذا الإجراء.');
  assert.ok(!isVisible(i.ok) && !isVisible(i.no));
});

test('QM-47e: رمز جلسة منتهٍ أثناء التسجيل يعيد شاشة الدخول', async function() {
  var env = await loggedIn();
  await env.click(env.info('S01').ok);
  env.S.expired = true;
  await env.tick(3400);
  assert.ok(env.loginVisible());
  assert.ok(env.alerts().indexOf(MSG.expired) >= 0);
});

// ═════════════════════════════════════════════════════════════
// QM-48 — التحديث الدوري
// ═════════════════════════════════════════════════════════════

test('QM-48a: تحديث كل 10 ثوانٍ والصفحة ظاهرة، واستخدام sinceVersion ثم unchanged', async function() {
  var env = await loggedIn();
  await env.tick(10000 * 3 + 2000);
  var calls = env.S.byCall('QUEUE_getBoard');
  assert.ok(calls.length >= 4, 'login + 3 polls, got ' + calls.length);
  for (var k = 1; k < calls.length; k++) assert.strictEqual(calls[k].at - calls[k - 1].at, 10000 + env.S.latency, 'interval is 10s after each reply');
  assert.strictEqual(calls[1].args[2], 'v1', 'poll sends sinceVersion');
  assert.strictEqual(env.S.rows.length, env.cards().length);
});

test('QM-48b: تراجع أسّي عند الأخطاء 20 ← 40 ← 60 ← 60 ثانية ثم عودة إلى 10 عند النجاح', async function() {
  var env = await loggedIn();
  env.S.boardFail = true;
  await env.tick(10300 + 20300 + 40300 + 60300 + 60300 + 100);
  var calls = env.S.byCall('QUEUE_getBoard'), d = [];
  for (var k = 1; k < calls.length; k++) d.push(calls[k].at - calls[k - 1].at);
  assert.deepStrictEqual(d.slice(0, 5), [10300, 20300, 40300, 60300, 60300]);
  assert.ok(env.alerts().indexOf(MSG.boardFail) >= 0, 'failure banner is shown');
  assert.ok(env.allText().indexOf('تعذّر التحديث') >= 0);
  assert.ok(!env.info('S01').ok.disabled, 'server-side read failure alone does not disable the buttons');
  env.S.boardFail = false;
  await env.tick(60400);
  var after = env.S.byCall('QUEUE_getBoard'), n = after.length;
  await env.tick(10400);
  after = env.S.byCall('QUEUE_getBoard');
  assert.strictEqual(after[after.length - 1].at - after[after.length - 2].at, 10300, 'back to 10s after a success');
  assert.ok(env.alerts().indexOf(MSG.boardFail) < 0);
  assert.ok(after.length > n);
});

test('QM-48c: الإخفاء يوقف التحديث والعدّ، والعودة تستأنف فوراً', async function() {
  var env = await loggedIn();
  await env.setVisible(false);
  assert.strictEqual(env.clock.pending(), 0, 'poll and tick timers are cancelled the moment the page is hidden');
  var before = env.S.calls.length;
  await env.tick(300000);
  assert.strictEqual(env.S.calls.length, before, 'no requests while hidden');
  assert.strictEqual(env.clock.pending(), 0, 'no timers at all while hidden');
  var t = env.clock.now();
  await env.setVisible(true);
  var calls = env.S.byCall('QUEUE_getBoard');
  assert.strictEqual(calls[calls.length - 1].at, t, 'immediate refresh on return');
  await env.tick(400);
  assert.ok(env.clock.pending() > 0);
});

test('QM-48d: مؤشر «آخر تحديث قبل N ث» يتبع الزمن ويعود «الآن» بعد تحديث', async function() {
  var env = await loggedIn();
  var age = function() { return findAll(env.root, function(n) { return classes(n).indexOf('sub') >= 0; })[0].children[1].textContent; };
  assert.ok(age() === 'آخر تحديث الآن' || /^آخر تحديث قبل \d ث$/.test(age()), age());
  env.S.boardFail = true;                      // لا تحديث ناجح: يكبر العمر
  var loadedAt = env.state().board.loadedAtMs;
  await env.tick(8000);
  env.controller().dispatch({ type: 'TICK' });
  assert.strictEqual(age(), 'آخر تحديث قبل ' + Math.floor((env.clock.now() - loadedAt) / 1000) + ' ث');
  await env.tick(60000);
  env.controller().dispatch({ type: 'TICK' });
  var secs = Math.floor((env.clock.now() - loadedAt) / 1000);
  assert.ok(secs >= 60 && secs < 120);
  assert.strictEqual(age(), 'آخر تحديث قبل 1 د', 'minutes are shown as whole minutes, not seconds');
});

test('QM-48e: مهلة طلب الاستطلاع (لا استجابة 20 ث) تُعامَل كفشل: وضع بلا اتصال ثم تراجع أسّي', async function() {
  var env = await loggedIn();
  env.S.script.QUEUE_getBoard = ['lost-request'];
  await env.tick(10400);
  var calls = env.S.byCall('QUEUE_getBoard');
  assert.strictEqual(calls.length, 2);
  await env.tick(20000);
  assert.ok(env.alerts().indexOf('لا يوجد اتصال بالخادم. الأزرار معطّلة حتى يعود الاتصال.') >= 0);
  assert.ok(env.info('S01').ok.disabled);
  await env.tick(20300);
  calls = env.S.byCall('QUEUE_getBoard');
  assert.strictEqual(calls.length, 3, 'the next poll is scheduled after the timeout');
  assert.strictEqual(calls[2].at - calls[1].at, 20000 + 20000, 'timeout (20s) + first backoff step (20s)');
  await env.tick(400);
  assert.ok(env.alerts().length === 0 && !env.info('S01').ok.disabled, 'recovers on the next success');
});

test('QM-48f: استجابة unchanged تجدّد مؤشر آخر تحديث دون إعادة بناء', async function() {
  var env = await loggedIn();
  var c0 = env.dom.metrics.created;
  await env.tick(10400);
  assert.strictEqual(env.S.byCall('QUEUE_getBoard')[1].args[2], 'v1');
  assert.strictEqual(env.dom.metrics.created, c0);
  var st = env.state();
  assert.ok(st.nowMs - st.board.loadedAtMs < 1500, 'loadedAt refreshed by an unchanged reply');
});

// ═════════════════════════════════════════════════════════════
// QM-50 — البحث والتصفية والإحصائيات
// ═════════════════════════════════════════════════════════════

test('QM-50a: الإحصائيات المحلية: الإجمالي بانتظار حضروا لم يحضروا غير مكتمل وآخر حضور (باص ووقت)', async function() {
  var env = await loggedIn();
  var st = env.stats();
  assert.strictEqual(st['الإجمالي'], '10'); assert.strictEqual(st['بانتظار'], '8'); assert.strictEqual(st['حضروا'], '1');
  assert.strictEqual(st['لم يحضروا'], '1'); assert.strictEqual(st['غير مكتمل'], '2');
  assert.ok(/^باص 9 · \d{1,2}:\d{2}/.test(st['آخر حضور']), st['آخر حضور']);
  assert.ok(env.allText().indexOf('تشرين الثاني') > 0 && env.allText().indexOf('2026') > 0, 'clinic day in Arabic');
});

test('QM-50b: بحث بالاسم (تطبيع عربي) وبالباص وبآخر 4 أرقام وبعدة كلمات', async function() {
  var env = await loggedIn();
  var cases = [
    ['احمد', ['S01', 'S12']], ['فاطمه', ['S02']], ['  فاطمة   ', ['S02']], ['7', ['S07']], ['٧', ['S07']],
    ['3333', ['S03', 'S07']], ['1002', ['S02']], ['علي', ['S01', 'S03', 'S07']], ['علي 7', ['S07']], ['علي 3333', ['S03', 'S07']],
    ['حضر', []], ['zzz', []], ['', ['S01', 'S02', 'S03', 'S04', 'S05', 'S06', 'S07', 'S08', 'S09', 'S10', 'S11', 'S12']]
  ];
  for (var k = 0; k < cases.length; k++) {
    await env.type(cases[k][0]);
    assert.deepStrictEqual(env.visibleSlots(), cases[k][1], 'search "' + cases[k][0] + '"');
  }
  await env.type('zzz');
  assert.ok(env.allText().indexOf('لا نتائج مطابقة.') >= 0);
  assert.strictEqual(env.stats()['الإجمالي'], '10', 'stats ignore search and filter');
});

test('QM-50c: التصفية: الكل / بانتظار / حضر / لم يحضر / غير مكتمل', async function() {
  var env = await loggedIn();
  var expect = { 'بانتظار': ['S01', 'S02', 'S03', 'S06', 'S07', 'S08', 'S11', 'S12'], 'حضر': ['S09'], 'لم يحضر': ['S10'], 'غير مكتمل': ['S04', 'S05'] };
  var labels = Object.keys(expect);
  for (var k = 0; k < labels.length; k++) {
    await env.filter(labels[k]);
    assert.deepStrictEqual(env.visibleSlots(), expect[labels[k]], labels[k]);
    assert.strictEqual(btn(env.root, labels[k]).getAttribute('aria-pressed'), 'true');
  }
  await env.filter('الكل');
  assert.strictEqual(env.visibleSlots().length, 12);
  await env.filter('بانتظار'); await env.type('علي');
  assert.deepStrictEqual(env.visibleSlots(), ['S01', 'S03', 'S07'], 'filter and search combine');
  assert.strictEqual(env.stats()['حضروا'], '1');
});

test('QM-50d: ترتيب البطاقات بترتيب الخادم (الباص)، وأول «بانتظار» يحمل «التالي» وينتقل بعد تسجيله', async function() {
  var env = await loggedIn();
  assert.deepStrictEqual(env.cards().map(function(c) { return c._a['data-slot']; }), ['S01', 'S02', 'S03', 'S04', 'S05', 'S06', 'S07', 'S08', 'S09', 'S10', 'S11', 'S12']);
  assert.ok(isVisible(env.info('S01').next) && !isVisible(env.info('S02').next));
  await tapAndFire(env, 'S01'); await env.tick(500);
  assert.ok(!isVisible(env.info('S01').next) && isVisible(env.info('S02').next), 'the "next" marker moves');
  assert.strictEqual(env.cards()[0]._a['data-slot'], 'S01', 'finished rows keep their place');
  assert.ok(/done/.test(env.info('S01').li.className) && /done/.test(env.info('S09').li.className), 'finished rows are collapsed');
});

// ═════════════════════════════════════════════════════════════
// QM-51 — وضع بلا اتصال
// ═════════════════════════════════════════════════════════════

test('QM-51a: انقطاع الاتصال: شريط تنبيه وتعطيل الأزرار وإيقاف الاستطلاع ثم استئناف فوري', async function() {
  var env = await loggedIn();
  await env.setOnline(false);
  assert.ok(env.alerts().indexOf('لا يوجد اتصال بالخادم. الأزرار معطّلة حتى يعود الاتصال.') >= 0);
  var i = env.info('S01');
  assert.ok(i.ok.disabled && i.no.disabled);
  assert.ok(i.rev.disabled);
  assert.ok(env.allText().indexOf('غير متصل') >= 0);
  env.controller().dispatch({ type: 'TAP', slotId: 'S01', decision: 'MARK_COMPLETED' });
  assert.ok(!isVisible(env.info('S01').arm), 'a tap event while offline never arms a card');
  var before = env.S.calls.length;
  await env.tick(120000);
  assert.strictEqual(env.S.calls.length, before, 'no polling while offline');
  assert.strictEqual(env.S.byCall('QUEUE_mark').length, 0);
  var t = env.clock.now();
  await env.setOnline(true);
  var calls = env.S.byCall('QUEUE_getBoard');
  assert.strictEqual(calls[calls.length - 1].at, t, 'immediate refresh when the connection returns');
  await env.tick(400);
  assert.ok(env.alerts().length === 0);
  i = env.info('S01');
  assert.ok(!i.ok.disabled && !i.no.disabled);
});

test('QM-51b: الانقطاع بعد الضغط وقبل الإرسال لا يرسل شيئاً ويعرض «لم يُرسل الطلب»', async function() {
  var env = await loggedIn();
  await env.click(env.info('S01').ok);
  await env.setOnline(false);
  await env.tick(3000);
  assert.strictEqual(env.S.byCall('QUEUE_mark').length, 0);
  var i = env.info('S01');
  assert.strictEqual(i.line.textContent, 'لا يوجد اتصال. لم يُرسل الطلب.');
  await env.setOnline(true); await env.tick(500);
  i = env.info('S01');
  assert.ok(isVisible(i.ok) && !i.ok.disabled, 'can retry after the connection returns');
});

test('QM-51c: فشل نقل في الاستطلاع (بلا حدث offline) يدخل وضع «بلا اتصال» ثم يتعافى', async function() {
  var env = await loggedIn();
  env.S.script.QUEUE_getBoard = ['transport'];
  await env.tick(10700);
  assert.ok(env.alerts().indexOf('لا يوجد اتصال بالخادم. الأزرار معطّلة حتى يعود الاتصال.') >= 0);
  assert.ok(env.info('S01').ok.disabled);
  await env.tick(20500);
  assert.ok(env.alerts().length === 0);
  assert.ok(!env.info('S01').ok.disabled);
});

test('QM-51d: إيقاف الخدمة (QUEUE_DISABLED) يعرض شريط «الخدمة متوقفة» ويعطّل الأزرار ثم يتعافى', async function() {
  var env = await loggedIn();
  env.S.enabled = false;
  await env.tick(10700);
  assert.ok(env.alerts().indexOf(MSG.disabled) >= 0);
  assert.ok(env.allText().indexOf('الخدمة متوقفة') >= 0);
  assert.ok(env.info('S01').ok.disabled);
  env.S.enabled = true;
  await env.tick(21000);
  assert.ok(env.alerts().length === 0);
  assert.ok(!env.info('S01').ok.disabled);
});

// ═════════════════════════════════════════════════════════════
// QM-52 — المؤشرات
// ═════════════════════════════════════════════════════════════

test('QM-52a: مؤشرات الحجز العالق والمنتهي والهاتف المكرر والباص غير المتاح ظاهرة', async function() {
  var env = await loggedIn();
  assert.deepStrictEqual(env.info('S05').chips, ['⚠ حجز غير مكتمل منتهٍ']);
  assert.ok(/حجز غير مكتمل/.test(env.info('S05').st.textContent));
  assert.deepStrictEqual(env.info('S04').chips, [], 'a non-expired incomplete reservation has no expiry chip');
  assert.deepStrictEqual(env.info('S06').chips, ['⚠ حجز عالق بلا حدث']);
  assert.ok(isVisible(env.info('S06').ok), 'a stuck booking can still be marked');
  assert.deepStrictEqual(env.info('S03').chips, ['⚠ رقم هاتف مكرر']);
  assert.deepStrictEqual(env.info('S07').chips, ['⚠ رقم هاتف مكرر']);
  assert.deepStrictEqual(env.info('S08').chips, ['⚠ رقم الباص غير متاح']);
  assert.strictEqual(env.info('S08').bus.children[1].textContent, '؟');
  assert.ok(classes(env.info('S08').bus).indexOf('none') >= 0);
});

test('QM-52b: الحجز غير المكتمل لا أزرار حضور له (والمنتهي كذلك)', async function() {
  var env = await loggedIn();
  ['S04', 'S05'].forEach(function(slot) {
    var i = env.info(slot);
    assert.ok(!isVisible(i.ok) && !isVisible(i.no), slot);
  });
  ['S09', 'S10'].forEach(function(slot) { var i = env.info(slot); assert.ok(!isVisible(i.ok) && !isVisible(i.no), slot + ' is final'); });
});

test('QM-52c: إشعارات الحالة المتدهورة: باص غير متاح وسجل الحضور', async function() {
  var env = await loggedIn();
  assert.ok(env.allText().indexOf('تعذّر حساب أرقام الباص') < 0);
  env.S.degraded = ['BUS_SETTINGS_UNAVAILABLE', 'AUDIT_READ_FAILED']; env.S.version++;
  await env.tick(10700);
  assert.ok(env.allText().indexOf('تعذّر حساب أرقام الباص حاليًا.') > 0);
  assert.ok(env.allText().indexOf('تعذّر قراءة سجل الحضور') > 0);
});

// ═════════════════════════════════════════════════════════════
// الهاتف المقنّع والكشف عند الطلب
// ═════════════════════════════════════════════════════════════

test('UI-phone-a: الرقم مقنّع افتراضياً؛ الكشف لصف واحد عند الطلب ثم يُخفى تلقائياً', async function() {
  var env = await loggedIn();
  var i = env.info('S02');
  assert.ok(i.text.indexOf('*******1002') >= 0);
  assert.ok(!isVisible(i.call));
  await env.click(i.rev); await env.tick(400);
  var rc = env.S.byCall('QUEUE_revealPhone');
  assert.deepStrictEqual(rc.map(function(c) { return c.args; }), [['tok-abc', 'S02', 'b2'.padEnd(24, '0')]]);
  i = env.info('S02');
  assert.ok(i.text.indexOf('07701234567') >= 0 && i.text.indexOf('*******1002') < 0);
  assert.strictEqual(i.call.getAttribute('href'), 'tel:07701234567');
  assert.ok(env.info('S01').text.indexOf('07701234567') < 0, 'only one row is revealed');
  await env.tick(20000);
  i = env.info('S02');
  assert.ok(i.text.indexOf('07701234567') < 0 && i.text.indexOf('*******1002') >= 0 && !isVisible(i.call));
});

test('UI-phone-b: الرقم يُخفى عند إخفاء الصفحة، ويظهر خطأ الكشف ثم يزول', async function() {
  var env = await loggedIn();
  await env.click(env.info('S02').rev); await env.tick(400);
  assert.ok(env.info('S02').text.indexOf('07701234567') >= 0);
  await env.setVisible(false); await env.setVisible(true); await env.tick(400);
  assert.ok(env.info('S02').text.indexOf('07701234567') < 0, 'revealed number is hidden when the page is hidden');
  env.S.revealFail = true;
  await env.click(env.info('S02').rev); await env.tick(400);
  assert.ok(env.info('S02').text.indexOf('حدث خطأ غير متوقع. أعد المحاولة.') >= 0);
  await env.tick(6500);
  assert.ok(env.info('S02').text.indexOf('حدث خطأ غير متوقع') < 0);
});

// ═════════════════════════════════════════════════════════════
// QM-53 — الحجم والأداء
// ═════════════════════════════════════════════════════════════

test('QM-43e (static): التباين اللوني ≥ 4.5:1 لكل أزواج النص والخلفية في CSS', function() {
  var vars = {}, m, re = /--([a-z]+)\s*:\s*(#[0-9a-fA-F]{3,6})/g;
  function full(v) { return v.length === 4 ? '#' + v[1] + v[1] + v[2] + v[2] + v[3] + v[3] : v; }
  while ((m = re.exec(CSS))) vars[m[1]] = full(m[2]);
  function hex(v) { v = v.trim(); var mv = /^var\(--([a-z]+)\)$/.exec(v); if (mv) v = vars[mv[1]]; return /^#[0-9a-fA-F]{3}$|^#[0-9a-fA-F]{6}$/.test(v || '') ? full(v) : null; }
  function lum(h) { var c = [1, 3, 5].map(function(i) { var u = parseInt(h.substr(i, 2), 16) / 255; return u <= 0.03928 ? u / 12.92 : Math.pow((u + 0.055) / 1.055, 2.4); }); return 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2]; }
  function ratio(a, b) { var x = lum(a), y = lum(b); return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05); }
  var pairs = [['ink', 'bg'], ['ink', 'card'], ['mute', 'bg'], ['mute', 'card'], ['brand', 'card'], ['no', 'card'], ['ok', 'card']];
  pairs.forEach(function(p) { var r = ratio(vars[p[0]], vars[p[1]]); assert.ok(r >= 4.5, p.join(' on ') + ' = ' + r.toFixed(2)); });
  var checked = 0, rules = [], mr, rr = /([^{}]+)\{([^{}]*)\}/g;
  while ((mr = rr.exec(CSS))) rules.push({ sel: mr[1].trim(), body: mr[2] });
  rules.forEach(function(r) {
    var fg = /(?:^|;)\s*color\s*:\s*([^;]+)/.exec(r.body), bg = /(?:^|;)\s*background(?:-color)?\s*:\s*([^;]+)/.exec(r.body);
    if (!fg || !bg) return;
    var f = hex(fg[1]), b = hex(bg[1]);
    if (!f || !b) return;
    checked++;
    assert.ok(ratio(f, b) >= 4.5, r.sel + ' contrast ' + ratio(f, b).toFixed(2));
  });
  assert.ok(checked >= 10, 'checked ' + checked + ' foreground/background pairs');
});

test('QM-53a (static): حجم الصفحة 80KB فأقل', function() {
  var bytes = Buffer.byteLength(HTML, 'utf8');
  assert.ok(bytes <= 80 * 1024, 'page is ' + bytes + ' bytes');
});

test('QM-53b: 120 بطاقة — بناء مرة واحدة، وإعادة العرض المتطابقة بلا أي كتابة DOM، وتصفية سريعة', async function() {
  var env = await loggedIn({ rows: manyRows(120) });
  assert.strictEqual(env.cards().length, 120);
  assert.ok(env.dom.metrics.created < 120 * 40 + 200, 'bounded node count: ' + env.dom.metrics.created);
  var app = env.controller(), w0 = env.dom.metrics.writes;
  app.dispatch({ type: 'SEARCH', value: '' }); app.dispatch({ type: 'FILTER', value: 'ALL' }); app.dispatch({ type: 'REFRESH' });
  assert.strictEqual(env.dom.metrics.writes, w0, 'an unchanged state performs zero DOM writes');
  var t0 = process.hrtime.bigint();
  app.dispatch({ type: 'FILTER', value: 'AWAITING' });
  app.dispatch({ type: 'FILTER', value: 'ALL' });
  var ms = Number(process.hrtime.bigint() - t0) / 1e6;
  assert.ok(ms < 400, 'two full re-renders of 120 cards took ' + ms.toFixed(1) + 'ms');
  var c0 = env.dom.metrics.created;
  await env.tick(10400);
  assert.strictEqual(env.dom.metrics.created, c0, 'a poll with unchanged data creates no nodes');
  var u = env.S.byCall('QUEUE_getBoard');
  assert.strictEqual(u[u.length - 1].args[2], 'v1');
});

// ═════════════════════════════════════════════════════════════
// المنطق النقي (reduce) — حالات مجمَّدة بعمق
// ═════════════════════════════════════════════════════════════

function deepFreeze(o) { if (o && typeof o === 'object' && !Object.isFrozen(o)) { Object.freeze(o); Object.keys(o).forEach(function(k) { deepFreeze(o[k]); }); } return o; }

test('UI-reduce-a: reduce نقي — لا يعدّل الحالة في المكان، ولا يحتفظ بـ PIN، وتأثيراته أوصاف فقط', function() {
  var ctx = vm.createContext({});
  vm.runInContext(SCRIPT, ctx);
  var Q = ctx.QueueUI, s = deepFreeze(Q.initialState()), allowed = { TIMER_SET: 1, TIMER_CLEAR: 1, TIMER_CLEAR_PREFIX: 1, STORE_SESSION: 1, CLEAR_SESSION: 1, API_LOGIN: 1, API_BOARD: 1, API_MARK: 1, API_REVEAL: 1 };
  var now = 1000, last = {};
  function step(ev) {
    ev.nowMs = (now += 500);
    var next = Q.reduce(s, ev);
    assert.notStrictEqual(next, s);
    next.effects.forEach(function(e) { assert.ok(allowed[e.type], 'unexpected effect ' + e.type); last[e.type] = e; });
    var effects = next.effects.slice();
    s = deepFreeze(Object.assign({}, next, { effects: [] }));
    assert.ok(!JSON.stringify(s).includes(PIN), 'PIN must not live in state');
    return effects;
  }
  var rows = fixtureRows();
  step({ type: 'BOOT', session: null, online: true, visible: true });
  var e1 = step({ type: 'LOGIN_SUBMIT', operatorId: 'sec1', pin: PIN });
  assert.strictEqual(e1.filter(function(e) { return e.type === 'API_LOGIN'; })[0].pin, PIN);
  step({ type: 'RESULT', seq: last.API_LOGIN.seq, env: { ok: true, data: { token: 't', expiresAtMs: 9e12, operator: { id: 'sec1', label: 'x' } }, serverNowMs: 1500 } });
  step({ type: 'RESULT', seq: last.API_BOARD.seq, env: { ok: true, data: { dayKey: '20261116', boardVersion: 'v1', entries: rows, stats: {}, degraded: [] }, serverNowMs: 2000 } });
  step({ type: 'TAP', slotId: 'S01', decision: 'MARK_COMPLETED' });
  step({ type: 'FIRE', slotId: 'S01', bk: rows[0].bk });
  var mark = last.API_MARK;
  step({ type: 'TIMEOUT', seq: mark.seq });
  step({ type: 'RESULT', seq: last.API_BOARD.seq, env: { ok: true, data: { dayKey: '20261116', boardVersion: 'v2', entries: rows, stats: {}, degraded: [] }, serverNowMs: 3000 } });
  step({ type: 'TAP', slotId: 'S02', decision: 'MARK_NO_SHOW' });
  step({ type: 'UNDO', slotId: 'S02' });
  step({ type: 'VISIBILITY', visible: false }); step({ type: 'VISIBILITY', visible: true });
  step({ type: 'NET', online: false }); step({ type: 'NET', online: true });
  step({ type: 'SEARCH', value: 'علي' }); step({ type: 'FILTER', value: 'AWAITING' });
  step({ type: 'REVEAL', slotId: 'S03' }); step({ type: 'HIDE_REVEAL' });
  step({ type: 'NOT_AN_EVENT' }); step({ type: 'TICK' });
  step({ type: 'LOGOUT' });
  assert.strictEqual(s.screen, 'login'); assert.strictEqual(s.session, null); assert.deepStrictEqual(Object.keys(s.cards), []);
});

test('UI-reduce-b: آلة حالات البطاقة IDLE → ARMED(3ث) → SENDING → DONE/FAILED/UNKNOWN', function() {
  var ctx = vm.createContext({});
  vm.runInContext(SCRIPT, ctx);
  var Q = ctx.QueueUI, rows = fixtureRows();
  var s = Q.reduce(Q.initialState(), { type: 'BOOT', session: { token: 't', expiresAtMs: 9e12 }, online: true, visible: true, nowMs: 0 });
  var bseq = s.effects.filter(function(e) { return e.type === 'API_BOARD'; })[0].seq;
  s = Q.reduce(Object.assign({}, s, { effects: [] }), { type: 'RESULT', seq: bseq, env: { ok: true, data: { dayKey: '20261116', boardVersion: 'v1', entries: rows, stats: {}, degraded: [] } }, nowMs: 100 });
  s.effects = [];
  assert.strictEqual(s.cards.S01, undefined);                                   // IDLE
  s = Q.reduce(s, { type: 'TAP', slotId: 'S01', decision: 'MARK_COMPLETED', nowMs: 200 });
  assert.strictEqual(s.cards.S01.phase, 'ARMED'); assert.strictEqual(s.cards.S01.fireAtMs, 3200);
  var timer = s.effects.filter(function(e) { return e.type === 'TIMER_SET' && e.key === 'arm:S01'; })[0];
  assert.strictEqual(timer.ms, 3000); assert.strictEqual(timer.event.type, 'FIRE');
  assert.strictEqual(s.effects.filter(function(e) { return /^API_/.test(e.type); }).length, 0, 'no API effect while ARMED');
  s.effects = [];
  var u = Q.reduce(s, { type: 'UNDO', slotId: 'S01', nowMs: 400 });
  assert.strictEqual(u.cards.S01, undefined); assert.ok(u.effects.some(function(e) { return e.type === 'TIMER_CLEAR' && e.key === 'arm:S01'; }));
  assert.ok(!u.effects.some(function(e) { return /^API_/.test(e.type); }));
  var f = Q.reduce(s, { type: 'FIRE', slotId: 'S01', bk: rows[0].bk, nowMs: 3200 });
  assert.strictEqual(f.cards.S01.phase, 'SENDING');
  var api = f.effects.filter(function(e) { return e.type === 'API_MARK'; });
  assert.strictEqual(api.length, 1); assert.strictEqual(api[0].req.slotId, 'S01');
  var ok = Q.reduce(Object.assign({}, f, { effects: [] }), { type: 'RESULT', seq: api[0].seq, nowMs: 3300,
    env: { ok: true, data: { status: 'COMPLETED', applied: true, auditRecorded: true, entry: Object.assign({}, rows[0], { status: 'COMPLETED', attendanceState: 'PRESENT' }) }, serverNowMs: 3300 } });
  assert.strictEqual(ok.cards.S01.phase, 'DONE');
  var tm = Q.reduce(Object.assign({}, f, { effects: [] }), { type: 'TIMEOUT', seq: api[0].seq, nowMs: 23200 });
  assert.strictEqual(tm.cards.S01.phase, 'UNKNOWN'); assert.strictEqual(tm.cards.S01.verifying, true);
  var failed = Q.reduce(Object.assign({}, f, { effects: [] }), { type: 'RESULT', seq: api[0].seq, nowMs: 3300, env: { ok: false, code: 'LOCK_TIMEOUT', retryable: true } });
  assert.strictEqual(failed.cards.S01.phase, 'FAILED'); assert.strictEqual(failed.cards.S01.retryable, true);
});

test('QM-11D — سهم اليوم السابق/اللاحق يحمّل اليوم المختار بلا sinceVersion ويمنع إجراءات الأيام غير الحالية', function() {
  var ctx = vm.createContext({}); vm.runInContext(SCRIPT, ctx);
  var Q = ctx.QueueUI, base = Q.initialState();
  base.screen = 'board'; base.session = { token: 't', expiresAtMs: 9e12 };
  base.view.dayKey = '20261116'; base.view.todayDayKey = '20261116';
  base.board.dayKey = '20261116'; base.board.todayDayKey = '20261116'; base.board.version = 'v1'; base.board.entries = fixtureRows(); base.board.hasData = true;
  var prev = Q.reduce(base, { type: 'NAV_DAY', delta: -1, nowMs: 100 });
  assert.strictEqual(prev.view.dayKey, '20261115');
  var request = prev.effects.filter(function(e) { return e.type === 'API_BOARD'; })[0];
  assert.ok(request); assert.strictEqual(request.dayKey, '20261115'); assert.strictEqual(request.sinceVersion, '');
  assert.strictEqual(prev.board.entries.length, 0, 'old-day entries must not remain visible while loading');
  prev = Q.reduce(Object.assign({}, prev, { effects: [] }), { type: 'RESULT', seq: request.seq, nowMs: 200,
    env: { ok: true, data: { dayKey: '20261115', todayDayKey: '20261116', readOnly: true, boardVersion: 'old-v', entries: fixtureRows(), stats: {}, degraded: ['BUS_SETTINGS_NOT_APPLICABLE'] } } });
  assert.strictEqual(prev.board.readOnly, true);
  var blocked = Q.reduce(Object.assign({}, prev, { effects: [] }), { type: 'TAP', slotId: 'S01', decision: 'MARK_COMPLETED', nowMs: 300 });
  assert.strictEqual(blocked.cards.S01, undefined);
  blocked = Q.reduce(Object.assign({}, blocked, { effects: [] }), { type: 'REVEAL', slotId: 'S01', nowMs: 400 });
  assert.ok(!blocked.effects.some(function(e) { return e.type === 'API_REVEAL'; }));
  var boundary = Q.initialState(); boundary.screen = 'board'; boundary.session = { token: 't' };
  boundary.view.dayKey = '20261017'; boundary.view.todayDayKey = '20261116';
  boundary.board.dayKey = '20261017'; boundary.board.todayDayKey = '20261116';
  var denied = Q.reduce(boundary, { type: 'NAV_DAY', delta: -1, nowMs: 500 });
  assert.strictEqual(denied.view.dayKey, '20261017', 'navigation must stop at 30 days');
  assert.ok(!denied.effects.some(function(e) { return e.type === 'API_BOARD'; }));
});

// ─────────────────────────────────────────────────────────────
// المشغّل
// ─────────────────────────────────────────────────────────────

(async function main() {
  var passed = 0, failures = [];
  for (var k = 0; k < tests.length; k++) {
    try {
      await tests[k].fn();
      passed++;
      console.log('PASS: ' + tests[k].name);
    } catch (e) {
      failures.push(tests[k].name);
      console.log('FAIL: ' + tests[k].name + '\n      ' + String(e && e.stack ? e.stack : e).split('\n').slice(0, 7).join('\n      '));
    }
  }
  console.log('\nAutomated QM-1 P6 (UI) acceptance: ' + passed + '/' + tests.length + ' PASS');
  console.log('Manual (staging, P10): QM-54 — real iOS/Android phone at 390px and desktop at 1280px.');
  if (failures.length) { console.log('FAILED: ' + failures.length); process.exit(1); }
})();
