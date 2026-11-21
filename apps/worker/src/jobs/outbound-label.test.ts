import assert from 'node:assert/strict'
import test from 'node:test'
import type { OutboundIntent } from '../../../../packages/sms/src/dispatch.ts'
import { runOutbound } from './outbound.ts'

function authorizedIntent(): OutboundIntent {
  return {
    id: 'offline-ride-label', purpose: 'ride', quietClass: 'routine',
    userInitiatedOtp: false, rideConsent: true, stopAll: false, carrierBlocked: false,
    pinned: { occurrence: 1, plan: 2, contact: 3, template: 4 },
    current: { occurrence: 1, plan: 2, contact: 3, template: 4 },
    expiresAt: null, priorAttempt: 'none',
  }
}

test('what_bug_this_catches: an authorized offline ride submit loses its mock delivery label', () => {
  const result = runOutbound(authorizedIntent(), new Date('2026-10-23T16:00:00Z'), 'America/New_York')
  assert.equal(result.effect, 'mock_submit')
  assert.ok(result.mock)
  assert.equal(result.mock.label, 'mock delivery')
  assert.equal(result.appSend, true)
})

test('what_bug_this_catches: stop-all emits a labelled mock submission instead of suppressing', () => {
  const result = runOutbound({ ...authorizedIntent(), stopAll: true }, new Date('2026-10-23T16:00:00Z'), 'America/New_York')
  assert.equal(result.effect, 'suppress')
  assert.equal(result.reason, 'stop_all')
  assert.equal(result.mock, null)
  assert.equal(result.appSend, false)
})
