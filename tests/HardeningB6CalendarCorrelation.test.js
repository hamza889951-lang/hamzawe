'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const sandbox = vm.createContext({ console: console });
let events = [];
let createCalls = 0;
let failNextTag = false;

function makeEvent(id, description) {
  let tag = '';
  return {
    getId: function() { return id; },
    getTag: function(key) { return key === 'operation_id' ? tag : ''; },
    setTag: function(key, value) {
      if (failNextTag) {
        failNextTag = false;
        throw new Error('TAG_WRITE_FAILED');
      }
      if (key === 'operation_id') tag = value;
    },
    getDescription: function() { return description; },
    addGuest: function() {}
  };
}

const calendar = {
  getId: function() { return 'CAL_TEST'; },
  getEvents: function() { return events.slice(); },
  createEvent: function(title, start, end, options) {
    createCalls += 1;
    const event = makeEvent('EVENT_' + createCalls, options.description || '');
    events.push(event);
    return event;
  },
  getEventById: function(id) {
    return events.find(function(event) { return event.getId() === id; }) || null;
  }
};

sandbox.CalendarApp = {
  getDefaultCalendar: function() { return calendar; },
  getCalendarById: function() { return calendar; }
};

const source = fs.readFileSync(
  path.join(__dirname, '..', 'Infrastructure/GoogleCalendar.js'), 'utf8'
);
vm.runInContext(source + '\nthis.GoogleCalendar = GoogleCalendar;', sandbox, {
  filename: 'Infrastructure/GoogleCalendar.js'
});

function reset() {
  events = [];
  createCalls = 0;
  failNextTag = false;
}

function params() {
  return {
    operationId: 'B6_OP_123',
    calendarId: 'CAL_TEST',
    title: 'Test appointment',
    startTime: new Date('2026-12-08T09:00:00Z'),
    endTime: new Date('2026-12-08T09:30:00Z'),
    description: 'Appointment'
  };
}

function testCreateTagFailureIsReconciledOnRetry() {
  reset();
  failNextTag = true;
  assert.throws(function() {
    sandbox.GoogleCalendar.createLifecycleEvent(params());
  }, /TAG_WRITE_FAILED/);
  assert.strictEqual(createCalls, 1);
  assert.strictEqual(events.length, 1);

  const retry = sandbox.GoogleCalendar.createLifecycleEvent(params());
  assert.strictEqual(retry.eventId, 'EVENT_1');
  assert.strictEqual(retry.reused, true);
  assert.strictEqual(retry.calendarId, 'CAL_TEST');
  assert.strictEqual(createCalls, 1);
}

function testTaggedEventIsReusedWithoutDuplicateCreation() {
  reset();
  const first = sandbox.GoogleCalendar.createLifecycleEvent(params());
  const second = sandbox.GoogleCalendar.createLifecycleEvent(params());
  assert.strictEqual(first.reused, false);
  assert.strictEqual(second.reused, true);
  assert.strictEqual(first.eventId, second.eventId);
  assert.strictEqual(createCalls, 1);
}

function testMultipleCorrelatedEventsFailClosed() {
  reset();
  const p = params();
  const marker = sandbox.GoogleCalendar._operationMarker(p.operationId);
  events.push(makeEvent('EVENT_A', marker));
  events.push(makeEvent('EVENT_B', marker));
  assert.throws(function() {
    sandbox.GoogleCalendar.createLifecycleEvent(p);
  }, /B6_CALENDAR_CORRELATION_AMBIGUOUS/);
  assert.strictEqual(createCalls, 0);
}

function testKnownEventInspectionAcceptsDescriptionMarkerWhenTagWriteFailed() {
  reset();
  const p = params();
  const marker = sandbox.GoogleCalendar._operationMarker(p.operationId);
  events.push(makeEvent('EVENT_ORPHAN', marker));
  const inspected = sandbox.GoogleCalendar.inspectLifecycleEvent(
    'EVENT_ORPHAN', p.calendarId, p.operationId
  );
  assert.strictEqual(inspected.status, 'MATCH');
  assert.strictEqual(inspected.operationId, p.operationId);
  assert.strictEqual(inspected.correlationSource, 'DESCRIPTION_MARKER');
}

function testCorrelationLookupFindsDescriptionMarkerWithoutTag() {
  reset();
  const p = params();
  const marker = sandbox.GoogleCalendar._operationMarker(p.operationId);
  events.push(makeEvent('EVENT_ORPHAN', 'legacy text\n' + marker));
  const result = sandbox.GoogleCalendar.findLifecycleEventsByOperationId(
    p.operationId, p.startTime, p.endTime, p.calendarId
  );
  assert.strictEqual(result.matches.length, 1);
  assert.strictEqual(result.matches[0].eventId, 'EVENT_ORPHAN');
  assert.strictEqual(result.matches[0].correlationSource, 'DESCRIPTION_MARKER');
}

const tests = [
  ['Calendar create/tag failure is reconciled on retry without duplicate event', testCreateTagFailureIsReconciledOnRetry],
  ['same operation reuses existing correlated event', testTaggedEventIsReusedWithoutDuplicateCreation],
  ['multiple correlated events fail closed', testMultipleCorrelatedEventsFailClosed],
  ['description marker recovers an event without operation tag', testCorrelationLookupFindsDescriptionMarkerWithoutTag],
  ['known event inspection accepts description marker when tag write failed', testKnownEventInspectionAcceptsDescriptionMarkerWhenTagWriteFailed]
];

let passed = 0;
for (const [name, fn] of tests) {
  try {
    fn();
    passed += 1;
    console.log('PASS: ' + name);
  } catch (error) {
    console.error('FAIL: ' + name);
    console.error(error && error.stack ? error.stack : error);
    process.exitCode = 1;
  }
}
console.log('HardeningB6CalendarCorrelation.test.js: ' + passed + '/' + tests.length + ' PASS');
