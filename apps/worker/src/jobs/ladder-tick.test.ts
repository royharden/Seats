import assert from 'node:assert/strict'
import test from 'node:test'
import { buildLadder, type Meeting } from '../../../../packages/sms/src/ladder.ts'
import { authorizeLadderTick, LADDER_TICK_MS, type ScheduleLeaseProof } from './tick.ts'

const spring: Meeting = { year: 2026, month: 3, day: 8, hour: 11, minute: 0, timeZone: 'America/New_York' }
const tenantId = '11111111-1111-4111-8111-111111111111'

function lease(until: string, patch: Partial<ScheduleLeaseProof> = {}): ScheduleLeaseProof {
  return {
    purpose: 'messaging.schedule',
    tenantId,
    holderId: 'worker-1',
    leaseUntil: until,
    revoked: false,
    ...patch,
  }
}

test('what_bug_this_catches: an executed-key set authorizes enqueue without a current messaging.schedule lease', () => {
  const ladder = buildLadder(spring)
  const friday = ladder.actions.find((action) => action.key === 'friday_driver_ask')
  assert.ok(friday)
  const now = new Date(friday.dueAt)
  const result = authorizeLadderTick(now, ladder, new Set(), false, true, null, tenantId, false)
  assert.deepEqual(result.observed.enqueue, ['friday_driver_ask'])
  assert.deepEqual(result.authorizedEnqueue, [])
  assert.equal(result.leaseAccepted, false)
  assert.equal(result.providerContact, 'none')
  assert.equal(result.reason, 'messaging schedule lease unavailable')
})

test('what_bug_this_catches: expired, revoked, foreign, or wrong-purpose leases still authorize the tick', () => {
  const ladder = buildLadder(spring)
  const friday = ladder.actions.find((action) => action.key === 'friday_driver_ask')
  assert.ok(friday)
  const now = new Date(friday.dueAt)
  const cases = [
    lease(friday.dueAt),
    lease('2026-03-07T00:00:00.000Z', { revoked: true }),
    lease('2026-03-07T00:00:00.000Z', { tenantId: '22222222-2222-4222-8222-222222222222' }),
    lease('2026-03-07T00:00:00.000Z', { purpose: 'messaging.dispatch' }),
    lease('2026-03-07T00:00:00.000Z', { holderId: '' }),
    lease('not-a-time'),
  ]
  for (const proof of cases) {
    const result = authorizeLadderTick(now, ladder, new Set(), false, true, proof, tenantId, false)
    assert.deepEqual(result.authorizedEnqueue, [], JSON.stringify(proof))
    assert.equal(result.leaseAccepted, false)
  }
})

test('what_bug_this_catches: the one-minute boundary treats a full tick of lateness as still on time', () => {
  const ladder = buildLadder(spring)
  const friday = ladder.actions.find((action) => action.key === 'friday_driver_ask')
  assert.ok(friday)
  const due = Date.parse(friday.dueAt)
  const proof = lease('2026-03-07T00:00:00.000Z')
  const onTime = authorizeLadderTick(new Date(due + LADDER_TICK_MS - 1), ladder, new Set(), false, true, proof, tenantId, false)
  assert.deepEqual(onTime.onTime, ['friday_driver_ask'])
  assert.deepEqual(onTime.missed, [])
  assert.deepEqual(onTime.authorizedEnqueue, ['friday_driver_ask'])
  const missed = authorizeLadderTick(new Date(due + LADDER_TICK_MS), ladder, new Set(), false, true, proof, tenantId, false)
  assert.deepEqual(missed.onTime, [])
  assert.deepEqual(missed.missed, ['friday_driver_ask'])
  assert.deepEqual(missed.authorizedEnqueue, ['friday_driver_ask'])
  assert.equal(missed.providerContact, 'none')
})

test('what_bug_this_catches: stop_all still authorizes friday ask, or it holds an operational deadline', () => {
  const ladder = buildLadder(spring)
  const friday = ladder.actions.find((action) => action.key === 'friday_driver_ask')
  const history = ladder.actions.find((action) => action.key === 'history_opens')
  assert.ok(friday && history)
  const proof = lease('2026-03-10T00:00:00.000Z')
  const held = authorizeLadderTick(new Date(friday.dueAt), ladder, new Set(), false, true, proof, tenantId, true)
  assert.deepEqual(held.heldByStopAll, ['friday_driver_ask'])
  assert.deepEqual(held.authorizedEnqueue, [])
  assert.equal(held.leaseAccepted, true)
  const open = authorizeLadderTick(new Date(history.dueAt), ladder, new Set(), true, true, proof, tenantId, true)
  assert.equal(open.heldByStopAll.includes('history_opens'), false)
  assert.equal(open.authorizedEnqueue.includes('history_opens'), true)
  assert.equal(open.providerContact, 'none')
})

test('what_bug_this_catches: a leased tick repeats friday ask after publication', () => {
  const ladder = buildLadder(spring)
  const friday = ladder.actions.find((action) => action.key === 'friday_driver_ask')
  assert.ok(friday)
  const result = authorizeLadderTick(new Date(friday.dueAt), ladder, new Set(), true, true, lease('2026-03-07T00:00:00.000Z'), tenantId, false)
  assert.deepEqual(result.observed.enqueue, [])
  assert.deepEqual(result.observed.supersede, ['friday_driver_ask'])
  assert.deepEqual(result.authorizedSupersede, ['friday_driver_ask'])
  assert.deepEqual(result.authorizedEnqueue, [])
})
