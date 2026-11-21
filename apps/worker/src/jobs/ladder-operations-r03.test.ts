// Pure helper contract only. No downstream scheduler, notice enforcement, SQL lease or provider proof.
import assert from 'node:assert/strict'
import test from 'node:test'
import { buildLadder } from '../../../../packages/sms/src/ladder.ts'
import { authorizeLadderTick, LADDER_TICK_MS, type ScheduleLeaseProof } from './tick.ts'

const tenantId = '11111111-1111-4111-8111-111111111111'
const ladder = buildLadder({ year: 2026, month: 3, day: 8, hour: 11, minute: 0, timeZone: 'America/New_York' })
function lease(patch: Partial<ScheduleLeaseProof> = {}): ScheduleLeaseProof {
  return { purpose: 'messaging.schedule', tenantId, holderId: 'offline-worker',
    leaseUntil: '2026-03-10T00:00:00Z', revoked: false, ...patch }
}

for (const key of ['saturday_close', 'saturday_publish']) {
  const action = ladder.actions.find(item => item.key === key)!
  const due = Date.parse(action.dueAt)
  const others = new Set(ladder.actions.filter(item => item.key !== key).map(item => item.key))
  for (const offset of [-1, 0, LADDER_TICK_MS]) {
    test(`what_bug_this_catches: stop-all delays ${key} operation at due offset ${offset} or releases its app-text portion`, () => {
      const result = authorizeLadderTick(new Date(due + offset), ladder, others, false, true, lease(), tenantId, true)
      const eligible = offset >= 0 ? [key] : []
      assert.equal(result.leaseAccepted, true)
      assert.deepEqual(result.observed.enqueue, eligible)
      assert.deepEqual(result.authorizedEnqueue, eligible)
      assert.deepEqual(result.heldByStopAll, eligible)
      assert.deepEqual(result.onTime, offset === 0 ? [key] : [])
      assert.deepEqual(result.missed, offset === LADDER_TICK_MS ? [key] : [])
      assert.deepEqual(result.authorizedEscalate, offset >= 0 && key === 'saturday_close' ? [key] : [])
      assert.deepEqual(result.authorizedSupersede, [])
      assert.equal(result.providerContact, 'none')
      // Same key in heldByStopAll and authorizedEnqueue means operation only; no consumer is run here.
    })
  }
}

test('what_bug_this_catches: allowing mixed operations also releases a pure Friday app text under stop-all', () => {
  const friday = ladder.actions.find(item => item.key === 'friday_driver_ask')!
  const others = new Set(ladder.actions.filter(item => item.key !== friday.key).map(item => item.key))
  const stopped = authorizeLadderTick(new Date(friday.dueAt), ladder, others, false, true, lease(), tenantId, true)
  assert.deepEqual(stopped.observed.enqueue, [friday.key])
  assert.deepEqual(stopped.heldByStopAll, [friday.key])
  assert.deepEqual(stopped.authorizedEnqueue, [])
  assert.equal(stopped.providerContact, 'none')
  const open = authorizeLadderTick(new Date(friday.dueAt), ladder, others, false, true, lease(), tenantId, false)
  assert.deepEqual(open.authorizedEnqueue, [friday.key])
  assert.deepEqual(open.heldByStopAll, [])
  assert.equal(open.providerContact, 'none')
})

const publication = ladder.actions.find(item => item.key === 'saturday_publish')!
const denialTime = new Date(publication.dueAt)
const keep = new Set(['friday_driver_ask', 'saturday_close', 'saturday_publish'])
const prior = new Set(ladder.actions.filter(item => !keep.has(item.key)).map(item => item.key))
const denials: { name: string; proof: ScheduleLeaseProof | null }[] = [
  { name: 'null', proof: null },
  { name: 'expired at equality', proof: lease({ leaseUntil: publication.dueAt }) },
  { name: 'revoked', proof: lease({ revoked: true }) },
  { name: 'foreign tenant', proof: lease({ tenantId: '22222222-2222-4222-8222-222222222222' }) },
  { name: 'wrong purpose', proof: lease({ purpose: 'messaging.dispatch' }) },
  { name: 'empty holder', proof: lease({ holderId: '' }) },
  { name: 'unparseable expiry', proof: lease({ leaseUntil: 'not-a-time' }) },
]

test('what_bug_this_catches: lease-denial controls are vacuous because no operation/escalation/supersession was due', () => {
  const result = authorizeLadderTick(denialTime, ladder, prior, true, true, lease(), tenantId, true)
  assert.deepEqual(result.authorizedEnqueue, ['saturday_close', 'saturday_publish'])
  assert.deepEqual(result.authorizedEscalate, ['saturday_close'])
  assert.deepEqual(result.authorizedSupersede, ['friday_driver_ask'])
  assert.deepEqual(result.heldByStopAll, ['saturday_close', 'saturday_publish'])
  assert.equal(result.leaseAccepted, true)
  assert.equal(result.providerContact, 'none')
})

for (const { name, proof } of denials) {
  test(`what_bug_this_catches: ${name} schedule lease authorizes enqueue, escalation or supersession`, () => {
    const result = authorizeLadderTick(denialTime, ladder, prior, true, true, proof, tenantId, true)
    assert.deepEqual(result.observed, {
      enqueue: ['saturday_close', 'saturday_publish'], escalate: ['saturday_close'], supersede: ['friday_driver_ask'],
    })
    assert.equal(result.leaseAccepted, false)
    assert.deepEqual(result.authorizedEnqueue, [])
    assert.deepEqual(result.authorizedEscalate, [])
    assert.deepEqual(result.authorizedSupersede, [])
    assert.equal(result.providerContact, 'none')
  })
}
