'use strict';
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const bookingSource = fs.readFileSync(path.resolve(__dirname, '../Application/BookingService.js'), 'utf8');
const routerSource = fs.readFileSync(path.resolve(__dirname, '../Core/Router.js'), 'utf8');
const states = {
  MENU_MAIN:'MENU_MAIN', WAITING_NAME:'WAITING_NAME', WAITING_CONFIRMATION:'WAITING_CONFIRMATION',
  BOOKED:'BOOKED', WAITING_DISRUPTION_CONFIRMATION:'WAITING_DISRUPTION_CONFIRMATION'
};
let row = { phone:'9647000000000', state:states.MENU_MAIN };
let reads=0, transitions=0;
const resultApi = {
  ok:data=>({ok:true,data}),
  fail:(code,message,details)=>({ok:false,error:{code,message,details}})
};
const booking = vm.createContext({
  Result:resultApi, Config:{VOCABULARY:{CONVERSATION_STATE:states}},
  PhoneUtils:{normalize:v=>String(v).replace(/[^0-9]/g,'')},
  Validators:{validatePhone:v=>({ok:true,data:v})},
  ConversationRepository:{
    findByPhone:phone=>{reads++;return row&&row.phone===phone?Object.assign({},row):null;},
    moveToWaitingName:phone=>{transitions++;row=Object.assign({},row,{state:states.WAITING_NAME});return {ok:true};},
    startNew:()=>{throw Error('unexpected first contact');}, resetToMenuMain:()=>({ok:true})
  }
});
vm.runInContext(bookingSource+'\nthis.__booking=BookingService;',booking);
const ordinary=booking.__booking.handleIncomingMessageFromRouter('9647000000000','start');
assert.strictEqual(ordinary.ok,true);
assert.strictEqual(ordinary.data.conversationState,states.WAITING_NAME);
assert.strictEqual(reads,1);
assert.strictEqual(transitions,1);
row={phone:'9647000000000',state:'RESCHEDULE_MENU'};
const special=booking.__booking.handleIncomingMessageFromRouter('9647000000000','NEXT');
assert.strictEqual(special.data._routerDispatch.conversationState,'RESCHEDULE_MENU');
assert.strictEqual(reads,2);
row={phone:'9647000000000',state:states.BOOKED};
const direct=booking.__booking.handleIncomingMessage('9647000000000','hello');
assert.strictEqual(direct.data.conversationState,states.BOOKED);
assert.strictEqual(reads,3,'direct entry compatibility remains');

let routerReads=0, bookingCalls=0, rescheduleCalls=0;
const router=vm.createContext({
  Result:resultApi,
  Config:{VOCABULARY:{CONVERSATION_STATE:states,STATUS:{RESERVED:'RESERVED',CONFIRMED:'CONFIRMED'}}},
  PhoneUtils:{normalize:v=>String(v).replace(/[^0-9]/g,'')},
  ConversationRepository:{findByPhone:()=>{routerReads++;throw Error('Router must not read Conversations');}},
  BookingService:{
    handleIncomingMessageFromRouter:(phone,message)=>{
      bookingCalls++;
      return message==='ordinary'?resultApi.ok({reply:'ORDINARY_HANDLED'}):
        resultApi.ok({_routerDispatch:{conversationState:'RESCHEDULE_MENU'}});
    },
    handleBookedFallback:()=>resultApi.ok({reply:'BOOKED_FALLBACK'}),
    handleUnsupportedRouterState:()=>resultApi.ok({reply:'UNKNOWN_FALLBACK'})
  },
  PatientRescheduleService:{handleIncomingMessage:()=>{rescheduleCalls++;return resultApi.ok({reply:'RESCHEDULE_HANDLED'});}}
});
vm.runInContext(routerSource+'\nthis.__router=Router;',router);
assert.strictEqual(router.__router.dispatch({phone:'9647000000000',message:'ordinary'}).data.reply,'ORDINARY_HANDLED');
assert.strictEqual(router.__router.dispatch({phone:'9647000000000',message:'NEXT'}).data.reply,'RESCHEDULE_HANDLED');
assert.strictEqual(bookingCalls,2);
assert.strictEqual(routerReads,0);
assert.strictEqual(rescheduleCalls,1);
console.log('Router / BookingService lookup consolidation: PASS');
