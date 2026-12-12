'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const source = fs.readFileSync(path.resolve(__dirname, '../Core/Router.js'), 'utf8');
const states = {
  WAITING_CONFIRMATION: 'WAITING_CONFIRMATION',
  BOOKED: 'BOOKED',
  WAITING_DISRUPTION_CONFIRMATION: 'WAITING_DISRUPTION_CONFIRMATION'
};
const calls = { booking: [], reschedule: [], begin: [], cancel: [], doctor: [] };
let currentState = 'MENU_MAIN';

const context = {
  Result: {
    ok: data => ({ ok: true, data: data }),
    fail: (code, message, details) => ({
      ok: false,
      error: { code: code, message: message, details: details || null }
    })
  },
  Config: {
    VOCABULARY: {
      CONVERSATION_STATE: states,
      STATUS: { RESERVED: 'RESERVED', CONFIRMED: 'CONFIRMED' }
    }
  },
  PhoneUtils: { normalize: value => String(value).replace(/[^0-9]/g, '') },
  DoctorAuthorizationService: {
    authorizeDoctor: phone => context.Result.ok({ authorized: phone === '9647000000001' })
  },
  DoctorControlEntry: {
    enter: auth => context.Result.ok({ controlContext: { actorId: 'doctor-1' } })
  },
  DoctorControlInteractionService: {
    handle: function(controlContext, message) {
      calls.doctor.push({ controlContext: controlContext, message: message });
      return context.Result.ok({ routed: 'DOCTOR' });
    }
  },
  BookingService: {
    handleIncomingMessageFromRouter: function(phone, message) {
      calls.booking.push({ phone: phone, message: message });
      return context.Result.ok({ _routerDispatch: { conversationState: currentState } });
    },
    handleBookedFallback: function() { return context.Result.ok({ reply: 'BOOKED_FALLBACK' }); },
    handleUnsupportedRouterState: function() { return context.Result.ok({ reply: 'UNKNOWN_FALLBACK' }); }
  },
  PatientRescheduleService: {
    handleIncomingMessage: function(phone, message, options) {
      calls.reschedule.push({ phone: phone, message: message, options: options });
      return context.Result.ok({ routed: 'RESCHEDULE' });
    },
    begin: function(phone, status, channel) {
      calls.begin.push({ phone: phone, status: status, channel: channel });
      return context.Result.ok({ routed: 'RESCHEDULE_BEGIN' });
    }
  },
  CancelService: {
    cancelAppointment: function(phone) {
      calls.cancel.push(phone);
      return context.Result.ok({ routed: 'CANCEL' });
    }
  },
  console: console
};
vm.runInNewContext(source + '\nthis.__router = Router;', context);
const router = context.__router;

// Every decimal digit in both supported Arabic digit blocks maps to ASCII.
assert.strictEqual(
  router._normalizeInboundDigits('٠١٢٣٤٥٦٧٨٩'),
  '0123456789'
);
assert.strictEqual(
  router._normalizeInboundDigits('۰۱۲۳۴۵۶۷۸۹'),
  '0123456789'
);
assert.strictEqual(
  router._normalizeInboundDigits('اختر ١ أو ۲، الموعد ٢٠٢٦/١٢/١٢'),
  'اختر 1 أو 2، الموعد 2026/12/12'
);
assert.strictEqual(router._normalizeInboundDigits('لا توجد أرقام'), 'لا توجد أرقام');
const nonString = { value: '١' };
assert.strictEqual(router._normalizeInboundDigits(nonString), nonString);

// WhatsApp and Telegram enter the same Router and therefore receive identical
// numeric normalization before the application sees the message.
['WHATSAPP', 'TELEGRAM'].forEach(function(channel) {
  const before = calls.booking.length;
  const result = router.dispatch({
    phone: '9647001111111',
    message: 'اختيار ١ / رقم ۲',
    channel: channel
  });
  assert.strictEqual(result.ok, true);
  assert.strictEqual(calls.booking.length, before + 1);
  assert.strictEqual(calls.booking[before].message, 'اختيار 1 / رقم 2');
});

// The doctor path is normalized too; normalization happens before the
// authorization hand-off, not only in the patient booking branch.
const doctor = router.dispatch({
  phone: '9647000000001',
  message: '٢',
  channel: 'WHATSAPP'
});
assert.strictEqual(doctor.ok, true);
assert.strictEqual(calls.doctor.length, 1);
assert.strictEqual(calls.doctor[0].message, '2');

// Rescheduling receives the canonical text, including embedded numeric data.
currentState = 'RESCHEDULE_CONFIRMATION';
const reschedule = router.dispatch({
  phone: '9647001111111',
  message: 'تأكيد الموعد ٢',
  channel: 'TELEGRAM'
});
assert.strictEqual(reschedule.ok, true);
assert.strictEqual(calls.reschedule[calls.reschedule.length - 1].message, 'تأكيد الموعد 2');

// Existing numeric route decisions now work with Arabic-Indic digits.
currentState = states.WAITING_CONFIRMATION;
const change = router.dispatch({
  phone: '9647001111111',
  message: '٢',
  channel: 'WHATSAPP'
});
assert.strictEqual(change.ok, true);
assert.deepStrictEqual(calls.begin[calls.begin.length - 1], {
  phone: '9647001111111',
  status: 'RESERVED',
  channel: 'WHATSAPP'
});

currentState = states.BOOKED;
const cancel = router.dispatch({
  phone: '9647001111111',
  message: '٣',
  channel: 'TELEGRAM'
});
assert.strictEqual(cancel.ok, true);
assert.strictEqual(calls.cancel.length, 1);

console.log('PASS: Arabic numeric input normalization across both channels and patient/doctor routes');
