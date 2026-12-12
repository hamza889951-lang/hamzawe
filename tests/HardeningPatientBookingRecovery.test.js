'use strict';
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const env = { conversation:null, slots:[], lockHeld:false, lockFailure:false, slotReadFailure:false, slotWrites:0 };
const ok = data => ({ok:true,data});
const fail = (code,message) => ({ok:false,error:{code,message}});
const sandbox = vm.createContext({});
sandbox.Result = {ok,fail};
sandbox.PhoneUtils = {normalize:v=>String(v||'').replace(/\D/g,'')};
sandbox.Validators = {validatePhone:p=>/^964[0-9]{8,12}$/.test(p)?ok(p):fail('INVALID_PHONE','invalid')};
sandbox.Clock = { now:()=>new Date('2026-11-23T09:00:00.000Z') };
sandbox.DateUtils = {
 formatClinicDate:()=> '2026-11-23',
 normalizeDate:v=>{
  if(typeof v!=='string')return null;
  const m=/^(\\d{4})[/-](\\d{1,2})[/-](\\d{1,2})$/.exec(v);
  return m?m[1]+'-'+('0'+m[2]).slice(-2)+'-'+('0'+m[3]).slice(-2):null;
 }
};
sandbox.Config = {VOCABULARY:{
 CONVERSATION_STATE:{MENU_MAIN:'MENU_MAIN',BOOKED:'BOOKED'},
 STATUS:{RESERVED:'RESERVED',CONFIRMED:'CONFIRMED',FREE:'FREE'}
}};
sandbox.SlotRepository = {
 runBookingRecoveryExclusive:fn=>{if(env.lockFailure)return fail('LOCK_FAILED','lock');env.lockHeld=true;try{return fn();}finally{env.lockHeld=false;}},
 queryResult:predicate=>env.slotReadFailure?fail('READ_FAILED','read'):ok(env.slots.filter(predicate).map(x=>Object.assign({},x))),
 atomicUpdateWithinScriptLock:(id,decide)=>{assert.strictEqual(env.lockHeld,true);const row=env.slots.find(x=>x.slot_id===id);if(!row)return fail('NOT_FOUND','missing');const d=decide(Object.assign({},row));if(!d.ok)return d;Object.assign(row,d.data);env.slotWrites++;return ok({slotId:id});}
};
sandbox.AppointmentRepository = {
 getActiveAppointmentsByPhone:phone=>{
  const today=sandbox.DateUtils.formatClinicDate(sandbox.Clock.now());
  return sandbox.SlotRepository.queryResult(slot=>{
   if(slot.phone!==phone || !['RESERVED','CONFIRMED'].includes(slot.status))return false;
   if(slot.status==='RESERVED')return true;
   const date=sandbox.DateUtils.normalizeDate(slot.date);
   return !date || date>=today;
  });
 }
};
sandbox.ConversationRepository = {
 validatePatientBookingRecoveryWithinScriptLock:phone=>{
  assert.strictEqual(env.lockHeld,true);
  if(!env.conversation||env.conversation.phone!==phone)return ok({exists:false,conversation:null});
  if(env.conversation.state==='RESCHEDULE_PROCESSING'||env.conversation.reschedule_phase==='RESCHEDULE_PROCESSING')
   return fail('BOOKING_RECOVERY_OPERATION_ACTIVE','active reschedule');
  return ok({exists:true,conversation:Object.assign({},env.conversation)});
 },
 RESCHEDULE_FIELDS:['reschedule_phase','reschedule_selected_slot_id','reschedule_operation_id'],
 DISRUPTION_FIELDS:['disruption_proposal_id','disruption_original_slot_id'],
 resetPatientBookingSessionWithinScriptLock:(phone,state,slotId,name)=>{
  assert.strictEqual(env.lockHeld,true);
  if(!env.conversation||env.conversation.phone!==phone)return fail('CONVERSATION_NOT_FOUND','missing');
  env.conversation.state=state;env.conversation.temp_name=state==='BOOKED'?name:'';
  env.conversation.slot_id=state==='BOOKED'?slotId:'';
  sandbox.ConversationRepository.RESCHEDULE_FIELDS.concat(sandbox.ConversationRepository.DISRUPTION_FIELDS).forEach(k=>env.conversation[k]='');
  return ok({state});
 }
};
const src=fs.readFileSync(path.join(__dirname,'..','Application/PatientBookingRecoveryService.js'),'utf8');
vm.runInContext(src+';this.PatientBookingRecoveryService=PatientBookingRecoveryService;',sandbox);
function reset(state){env.conversation={phone:'9647000000001',state:state||'WAITING_CONFIRMATION',temp_name:'Old',slot_id:'OLD',reschedule_phase:'',reschedule_selected_slot_id:'S2',reschedule_operation_id:'B6_PENDING',disruption_proposal_id:'D1',disruption_original_slot_id:'S3',last_inbound_message_id:'KEEP'};env.slots=[];env.lockHeld=false;env.lockFailure=false;env.slotReadFailure=false;env.slotWrites=0;}
function slot(status,phone,extra){return Object.assign({slot_id:'S1',status,phone,patient_name:'Patient',calendar_event_id:status==='CONFIRMED'?'EVT1':'',reserved_until:'x',reserved_until_unix:'1'},extra||{});}
function recover(){return sandbox.PatientBookingRecoveryService.recover('9647000000001');}

reset('WAITING_DISRUPTION_CONFIRMATION');env.slots=[slot('RESERVED','9647000000001')];
let r=recover();assert.strictEqual(r.data.recoveryReset,true);assert.strictEqual(env.conversation.state,'MENU_MAIN');assert.strictEqual(env.conversation.temp_name,'');assert.strictEqual(env.conversation.slot_id,'');assert.strictEqual(env.conversation.reschedule_operation_id,'');assert.strictEqual(env.conversation.disruption_proposal_id,'');assert.strictEqual(env.conversation.last_inbound_message_id,'KEEP');assert.strictEqual(env.slots[0].status,'FREE');

// Legacy/stale callback: the UI may have been rendered before the
// conversation entered processing. The server-side guard must win.
reset('RESCHEDULE_BUS_SELECTION');
env.conversation.reschedule_phase='RESCHEDULE_PROCESSING';
env.slots=[slot('RESERVED','9647000000001')];
const processingConversation=JSON.stringify(env.conversation);
const processingSlot=JSON.stringify(env.slots[0]);
r=recover();
assert.strictEqual(r.ok,true);
assert.strictEqual(r.data.recoveryBlocked,true);
assert.match(r.data.reply,/ما زالت قيد المعالجة/);
assert.strictEqual(JSON.stringify(env.conversation),processingConversation);
assert.strictEqual(JSON.stringify(env.slots[0]),processingSlot);
assert.strictEqual(env.slotWrites,0);

// A persisted processing state marker is also rejected, even if the phase
// column is absent or stale.
reset('RESCHEDULE_PROCESSING');
env.slots=[slot('RESERVED','9647000000001')];
const processingStateConversation=JSON.stringify(env.conversation);
r=recover();
assert.strictEqual(r.data.recoveryBlocked,true);
assert.strictEqual(JSON.stringify(env.conversation),processingStateConversation);
assert.strictEqual(env.slots[0].status,'RESERVED');
assert.strictEqual(env.slotWrites,0);

reset('WAITING_CONFIRMATION');env.slots=[slot('RESERVED','9647000000001',{calendar_event_id:'CAL_EVENT'})];r=recover();assert.strictEqual(env.conversation.state,'MENU_MAIN');assert.strictEqual(env.slots[0].status,'RESERVED');

reset('WAITING_CONFIRMATION');env.slots=[slot('CONFIRMED','9647000000001')];r=recover();assert.strictEqual(env.conversation.state,'BOOKED');assert.strictEqual(env.conversation.slot_id,'S1');assert.strictEqual(env.slots[0].status,'CONFIRMED');
reset('WAITING_CONFIRMATION');
env.slots=[
 slot('CONFIRMED','9647000000001',{slot_id:'PAST',date:'2026/11/21'}),
 slot('RESERVED','9647000000001',{slot_id:'CURRENT_HOLD',date:'2026/11/24'})
];
r=recover();
assert.strictEqual(r.ok,true);
assert.strictEqual(env.conversation.state,'MENU_MAIN',
 'historical CONFIRMED row must not block recovery of a current RESERVED flow');
assert.strictEqual(env.slots[0].status,'CONFIRMED',
 'historical Availability row must remain untouched');
assert.strictEqual(env.slots[1].status,'FREE',
 'only the simple owned RESERVED hold may be released');


reset('WAITING_CONFIRMATION');env.slotReadFailure=true;r=recover();assert.strictEqual(env.conversation.state,'WAITING_CONFIRMATION');assert.strictEqual(r.data.recoveryRetryable,true);

env.slotReadFailure=false;env.slots=[];r=recover();assert.strictEqual(env.conversation.state,'MENU_MAIN');assert.strictEqual(env.slots.length,0);

reset();env.lockFailure=true;r=recover();assert.strictEqual(r.data.recoveryRetryable,true);assert.strictEqual(env.conversation.state,'WAITING_CONFIRMATION');
console.log('Patient booking restart: 7 reset, ownership, confirmed-appointment, read-failure and idempotency checks PASS.');
