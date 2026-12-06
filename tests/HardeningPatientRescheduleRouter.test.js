'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const source = fs.readFileSync(path.resolve(__dirname, '../Core/Router.js'), 'utf8');
const states = [
  'RESCHEDULE_MENU',
  'RESCHEDULE_DATE_SELECTION',
  'RESCHEDULE_BUS_SELECTION',
  'RESCHEDULE_CONFIRMATION',
  'RESCHEDULE_PROCESSING'
];
let conversationState = null;
let calls = [];
let serviceAvailable = true;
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
      CONVERSATION_STATE: {
        BOOKED: 'BOOKED',
        WAITING_DISRUPTION_CONFIRMATION: 'WAITING_DISRUPTION_CONFIRMATION'
      }
    }
  },
  PhoneUtils: { normalize: value => String(value).replace(/[^0-9]/g, '') },
  ConversationRepository: {
    findByPhone: phone => ({ phone: phone, state: conversationState })
  },
  BookingService: {
    handleIncomingMessageFromRouter: function() {
      return context.Result.ok({ _routerDispatch: { conversationState: conversationState } });
    },
    handleBookedFallback: function() { return context.Result.ok({ reply: 'BOOKED_FALLBACK' }); },
    handleUnsupportedRouterState: function() { return context.Result.ok({ reply: 'UNKNOWN_FALLBACK' }); }
  },
  PatientRescheduleService: {
    handleIncomingMessage: function(phone, message, options) {
      calls.push({ phone: phone, message: message, options: options });
      return context.Result.ok({ routed: true, phase: conversationState });
    }
  },
  console
};
vm.runInNewContext(source + '\nthis.__router = Router;', context);
const router = context.__router;

states.forEach(function(state) {
  conversationState = state;
  calls = [];
  const result = router.dispatch({ phone: '+964 700 000 0000', message: 'NEXT', channel: 'WHATSAPP' });
  assert.strictEqual(result.ok, true);
  assert.strictEqual(result.data.routed, true);
  assert.strictEqual(calls.length, 1);
  assert.strictEqual(calls[0].phone, '9647000000000');
  assert.strictEqual(calls[0].message, 'NEXT');
  assert.strictEqual(calls[0].options.channel, 'WHATSAPP');
});
console.log('PASS: all five persisted rescheduling states route to the application boundary');

conversationState = 'RESCHEDULE_BUS_SELECTION';
delete context.PatientRescheduleService;
let unavailable = router.dispatch({ phone: '9647000000000', message: 'CANDIDATE_1' });
assert.strictEqual(unavailable.ok, false);
assert.strictEqual(unavailable.error.code, 'RESCHEDULE_SERVICE_UNAVAILABLE');
console.log('PASS: missing application boundary fails closed without ordinary booking fallback');

conversationState = 'WAITING_DISRUPTION_CONFIRMATION';
context.PatientDisruptionService = {
  handleIncomingMessage: function() { return context.Result.ok({ routed: 'DISRUPTION' }); }
};
let disruption = router.dispatch({ phone: '9647000000000', message: '1' });
assert.strictEqual(disruption.ok, true);
assert.strictEqual(disruption.data.routed, 'DISRUPTION');
console.log('PASS: existing patient disruption route remains reachable');

console.log('Patient rescheduling Router tests: 3/3 PASS');
