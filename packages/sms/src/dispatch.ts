import { isQuiet, nextQuietOpening, quietHolds, type QuietClass } from './quiet.ts'
import { submitMock, type MockMode, type MockReceipt } from './mock-provider.ts'
import { databaseTimestampMicros } from '../../shared/src/database-clock.ts'

export type Revisions = {
  occurrence: number
  plan: number
  contact: number
  template: number
}

export type AttemptState = 'none' | 'uncertain' | 'mock_accepted' | 'delivered' | 'definite_reject'

export type OutboundIntent = {
  id: string
  purpose: 'ride' | 'user_otp' | 'carrier_opt_out_confirmation'
  quietClass: QuietClass
  userInitiatedOtp: boolean
  rideConsent: boolean
  stopAll: boolean
  carrierBlocked: boolean
  pinned: Revisions
  current: Revisions
  expiresAt: string | null
  priorAttempt: AttemptState
}

export type SendDecision = {
  effect: 'suppress' | 'hold' | 'expire' | 'reconcile' | 'provider_owned' | 'mock_submit' | 'already_settled'
  reason: string
  appSend: boolean
  callAction: boolean
  reopenAt: string | null
  mock: MockReceipt | null
}

function revisionsMatch(pinned: Revisions, current: Revisions): boolean {
  return (['occurrence', 'plan', 'contact', 'template'] as const).every(key =>
    Number.isSafeInteger(pinned?.[key]) && pinned[key] >= 0
    && Number.isSafeInteger(current?.[key]) && current[key] >= 0
    && pinned[key] === current[key])
}

export function decideSend(intent: OutboundIntent, now: Date, timeZone: string, mockMode: MockMode = 'accept'): SendDecision {
  if (intent.purpose === 'carrier_opt_out_confirmation' || intent.quietClass === 'carrier_opt_out_confirmation') {
    return { effect: 'provider_owned', reason: 'carrier confirmation is not an app send', appSend: false, callAction: false, reopenAt: null, mock: null }
  }
  if (intent.priorAttempt === 'uncertain') {
    return { effect: 'reconcile', reason: 'possible acceptance is reconciled from evidence, never resent', appSend: false, callAction: true, reopenAt: null, mock: null }
  }
  if (intent.priorAttempt === 'delivered' || intent.priorAttempt === 'mock_accepted') {
    return { effect: 'already_settled', reason: 'duplicate submit blocked', appSend: false, callAction: false, reopenAt: null, mock: null }
  }
  if (intent.stopAll) {
    return { effect: 'suppress', reason: 'stop_all', appSend: false, callAction: true, reopenAt: null, mock: null }
  }
  if (intent.carrierBlocked) {
    return { effect: 'suppress', reason: 'carrier_block', appSend: false, callAction: true, reopenAt: null, mock: null }
  }
  if (intent.purpose === 'ride' && !intent.rideConsent) {
    return { effect: 'suppress', reason: 'no_ride_consent', appSend: false, callAction: true, reopenAt: null, mock: null }
  }
  if (intent.purpose === 'user_otp' && !intent.userInitiatedOtp) {
    return { effect: 'suppress', reason: 'otp_not_user_initiated', appSend: false, callAction: false, reopenAt: null, mock: null }
  }
  if (!revisionsMatch(intent.pinned, intent.current)) {
    return { effect: 'suppress', reason: 'stale_revision', appSend: false, callAction: true, reopenAt: null, mock: null }
  }
  if (intent.expiresAt !== null) {
    const expiry = typeof intent.expiresAt === 'string' && intent.expiresAt.trim() === intent.expiresAt
      ? databaseTimestampMicros(intent.expiresAt)
      : null
    if (expiry === null || BigInt(now.getTime()) * 1000n >= expiry) {
      return { effect: 'expire', reason: 'expired', appSend: false, callAction: true, reopenAt: null, mock: null }
    }
  }
  const quiet = isQuiet(now, timeZone)
  if (quietHolds(intent.quietClass, quiet)) {
    return {
      effect: 'hold',
      reason: 'quiet_hours',
      appSend: false,
      callAction: intent.quietClass === 'first_assignment',
      reopenAt: nextQuietOpening(now, timeZone).toISOString(),
      mock: null,
    }
  }
  return {
    effect: 'mock_submit',
    reason: 'authorized',
    appSend: true,
    callAction: false,
    reopenAt: null,
    mock: submitMock(mockMode),
  }
}

export type CallbackEvent = {
  kind: 'delivered' | 'failed' | 'undelivered'
  observedAt: string
}

export type DeliveryState = 'uncertain' | 'mock_accepted' | 'delivered' | 'definite_reject'

/** A delivered status is never downgraded by an older or later failure callback. */
export function applyCallback(state: DeliveryState, event: CallbackEvent): DeliveryState {
  if (state === 'delivered') return 'delivered'
  if (event.kind === 'delivered') return 'delivered'
  if (state === 'uncertain' || state === 'mock_accepted') return 'definite_reject'
  return state
}
