'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.resolve(__dirname, '..');
const sandbox = vm.createContext({ console: console });

function load(relativePath, globalName) {
  const source = fs.readFileSync(path.join(ROOT, relativePath), 'utf8');
  vm.runInContext(source + '\nthis.' + globalName + ' = ' + globalName + ';', sandbox, {
    filename: relativePath
  });
}

load('Result.js', 'Result');
load('Config.js', 'Config');

let lockHeld = false;
sandbox.LockService = {
  getScriptLock: function() {
    return {
      waitLock: function() {
        if (lockHeld) throw new Error('LOCK_ALREADY_HELD');
        lockHeld = true;
      },
      releaseLock: function() { lockHeld = false; }
    };
  }
};

let properties = {};
sandbox.PropertiesService = {
  getScriptProperties: function() {
    return {
      getProperty: function(key) {
        return Object.prototype.hasOwnProperty.call(properties, key) ? properties[key] : null;
      },
      setProperty: function(key, value) { properties[key] = value; },
      deleteProperty: function(key) { delete properties[key]; }
    };
  }
};

let rows = [];
sandbox.GoogleSheets = {
  findRowByColumn: function(sheetName, column, value) {
    const row = rows.find(function(item) { return String(item[column]) === String(value); });
    return row ? Object.assign({}, row) : null;
  },
  updateRowByColumn: function(sheetName, column, value, patch) {
    const row = rows.find(function(item) { return String(item[column]) === String(value); });
    if (!row) return false;
    Object.assign(row, patch);
    return true;
  }
};

load('Infrastructure/Lock.js', 'Lock');
load('AppointmentRepository.js', 'AppointmentRepository');
load('Repositories/SlotRepository.js', 'SlotRepository');

const PHONE = '9647001111111';
const OPERATION = 'B6_OPERATION_1';
const SLOT = 'SLOT_1';

function seedClaim(overrides) {
  const claim = Object.assign({
    operation_id: OPERATION,
    phone: PHONE,
    ownerToken: 'OWNER_1',
    ownershipState: 'HELD_ACTIVE'
  }, overrides || {});
  properties['b6_lifecycle_claim:' + PHONE] = JSON.stringify(claim);
  return claim;
}

function seedSlot() {
  rows = [{
    slot_id: SLOT,
    status: 'CONFIRMED',
    phone: PHONE,
    patient_name: 'Patient',
    calendar_event_id: 'EVENT_1'
  }];
}

function attempt(token, operationId, nextStatus) {
  return sandbox.AppointmentRepository.atomicUpdateB6OwnedSlot(
    SLOT, PHONE, operationId || OPERATION, token,
    function(fresh) {
      if (fresh.phone !== PHONE || fresh.status !== 'CONFIRMED') {
        return sandbox.Result.fail('SLOT_IDENTITY_MISMATCH', 'fresh slot changed');
      }
      return sandbox.Result.ok({ status: nextStatus });
    }
  );
}

function testCurrentOwnerMayMutateWithinFence() {
  properties = {};
  seedClaim();
  seedSlot();
  const result = attempt('OWNER_1', OPERATION, 'FREE');
  assert.strictEqual(result.ok, true);
  assert.strictEqual(rows[0].status, 'FREE');
}

function testStaleOwnerCannotMutateAfterOwnerRotation() {
  properties = {};
  seedClaim({ ownerToken: 'OWNER_2' });
  seedSlot();
  const result = attempt('OWNER_1', OPERATION, 'FREE');
  assert.strictEqual(result.ok, false);
  assert.strictEqual(result.error.code, 'B6_OWNERSHIP_FENCE_REJECTED');
  assert.strictEqual(rows[0].status, 'CONFIRMED');
}

function testOperationMismatchCannotMutate() {
  properties = {};
  seedClaim();
  seedSlot();
  const result = attempt('OWNER_1', 'B6_OTHER_OPERATION', 'FREE');
  assert.strictEqual(result.ok, false);
  assert.strictEqual(result.error.code, 'B6_OWNERSHIP_FENCE_REJECTED');
  assert.strictEqual(rows[0].status, 'CONFIRMED');
}

function testStaleOwnerCannotReleaseNewClaim() {
  properties = {};
  seedClaim({ ownerToken: 'OWNER_NEW', ownershipState: 'RELEASE_PENDING' });
  const staleRelease = sandbox.AppointmentRepository.releaseB6LifecycleOwnership(PHONE, 'OWNER_OLD');
  assert.strictEqual(staleRelease.ok, false);
  assert.strictEqual(staleRelease.error.code, 'B6_OWNERSHIP_TOKEN_MISMATCH');
  assert.ok(properties['b6_lifecycle_claim:' + PHONE],
    'stale owner must not delete the newer owner claim');

  const currentRelease = sandbox.AppointmentRepository.releaseB6LifecycleOwnership(PHONE, 'OWNER_NEW');
  assert.strictEqual(currentRelease.ok, true);
  assert.strictEqual(properties['b6_lifecycle_claim:' + PHONE], undefined);
}

function testUnresolvedOwnerCannotMutate() {
  properties = {};
  seedClaim({ ownershipState: 'HELD_UNRESOLVED' });
  seedSlot();
  const result = attempt('OWNER_1', OPERATION, 'FREE');
  assert.strictEqual(result.ok, false);
  assert.strictEqual(result.error.code, 'B6_OWNERSHIP_FENCE_STATE_REJECTED');
  assert.strictEqual(rows[0].status, 'CONFIRMED');
}

function testRecoveryOwnerTokenFencesRecoveryMutation() {
  properties = {};
  seedClaim({
    ownerToken: 'ORIGINAL_OWNER',
    ownershipState: 'HELD_RECOVERY',
    recoveryOwnerToken: 'RECOVERY_OWNER'
  });
  seedSlot();
  const stale = attempt('ORIGINAL_OWNER', OPERATION, 'FREE');
  assert.strictEqual(stale.ok, false);
  assert.strictEqual(rows[0].status, 'CONFIRMED');
  const recovery = attempt('RECOVERY_OWNER', OPERATION, 'FREE');
  assert.strictEqual(recovery.ok, true);
  assert.strictEqual(rows[0].status, 'FREE');
}

[
  testCurrentOwnerMayMutateWithinFence,
  testStaleOwnerCannotMutateAfterOwnerRotation,
  testOperationMismatchCannotMutate,
  testStaleOwnerCannotReleaseNewClaim,
  testUnresolvedOwnerCannotMutate,
  testRecoveryOwnerTokenFencesRecoveryMutation
].forEach(function(testFn) {
  testFn();
  console.log('PASS:', testFn.name);
});

console.log('HardeningB6OwnershipFencing.test.js: 6/6 PASS');
