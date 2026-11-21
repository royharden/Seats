import { tickDue, type Ladder, type TickResult } from '../../../../packages/sms/src/ladder.ts'

/** Contract 03: a one-minute worker tick. Age at this boundary is already the next tick. */
export const LADDER_TICK_MS = 60_000

/**
 * Actions with app-originated texts on the weekly ladder (contract 03 time
 * table). Stop-all holds their texts, including those accompanying operations.
 */
export const APP_TEXT_ACTION_KEYS: ReadonlySet<string> = new Set([
  'friday_driver_ask',
  'saturday_driver_reminder',
  'saturday_rider_ask',
  'saturday_chase',
  'saturday_rider_reminder',
  'saturday_close',
  'saturday_publish',
  'sunday_recap',
])

/** These actions also perform operations that stop-all must not delay. */
const OPERATIONAL_ACTION_KEYS: ReadonlySet<string> = new Set([
  'saturday_close',
  'saturday_publish',
])

export function runTick(now: Date, ladder: Ladder, executed: ReadonlySet<string>, publicationExecuted: boolean, recapUseful: boolean): TickResult {
  return tickDue(now, ladder, executed, publicationExecuted, recapUseful)
}

/** In-memory proof that a messaging.schedule lease is current. Not a SQL lease row. */
export type ScheduleLeaseProof = {
  purpose: string
  tenantId: string
  holderId: string
  leaseUntil: string
  revoked: boolean
}

export type LadderTickAuthorization = {
  observed: TickResult
  onTime: string[]
  missed: string[]
  /** App-text portions held; a mixed action's operation may still be authorized. */
  heldByStopAll: string[]
  /** Under stop-all, mixed keys authorize only operations, never their notices. */
  authorizedEnqueue: string[]
  authorizedEscalate: string[]
  authorizedSupersede: string[]
  leaseAccepted: boolean
  providerContact: 'none'
  reason: string
}

function leaseCurrent(lease: ScheduleLeaseProof | null, tenantId: string, now: Date): boolean {
  if (!lease || lease.revoked || lease.purpose !== 'messaging.schedule') return false
  if (lease.tenantId !== tenantId || lease.holderId.length === 0) return false
  const until = Date.parse(lease.leaseUntil)
  return Number.isFinite(until) && until > now.getTime()
}

/**
 * Observes the pure ladder, then authorizes worker effects only under a current
 * messaging.schedule lease. Missed rows (due for a full tick or longer) stay
 * visible to the reconciler. Stop-all holds all associated app texts; mixed
 * publication/close keys remain authorized for their operational portions only.
 * This function has no provider parameter and does not send.
 */
export function authorizeLadderTick(
  now: Date,
  ladder: Ladder,
  executed: ReadonlySet<string>,
  publicationExecuted: boolean,
  recapUseful: boolean,
  lease: ScheduleLeaseProof | null,
  tenantId: string,
  stopAll: boolean,
): LadderTickAuthorization {
  const observed = runTick(now, ladder, executed, publicationExecuted, recapUseful)
  const byKey = new Map(ladder.actions.map((action) => [action.key, action]))
  const onTime: string[] = []
  const missed: string[] = []
  for (const key of observed.enqueue) {
    const dueAt = Date.parse(byKey.get(key)?.dueAt ?? '')
    const age = now.getTime() - dueAt
    if (Number.isFinite(age) && age < LADDER_TICK_MS) onTime.push(key)
    else missed.push(key)
  }
  const base = {
    observed,
    onTime,
    missed,
    providerContact: 'none' as const,
  }
  if (!leaseCurrent(lease, tenantId, now)) {
    return {
      ...base,
      heldByStopAll: [],
      authorizedEnqueue: [],
      authorizedEscalate: [],
      authorizedSupersede: [],
      leaseAccepted: false,
      reason: 'messaging schedule lease unavailable',
    }
  }
  const heldByStopAll = stopAll ? observed.enqueue.filter((key) => APP_TEXT_ACTION_KEYS.has(key)) : []
  const held = new Set(heldByStopAll)
  return {
    ...base,
    heldByStopAll,
    authorizedEnqueue: observed.enqueue.filter((key) => !held.has(key) || OPERATIONAL_ACTION_KEYS.has(key)),
    authorizedEscalate: observed.escalate,
    authorizedSupersede: observed.supersede,
    leaseAccepted: true,
    reason: stopAll
      ? 'leased tick; app texts held by stop_all; no provider contact'
      : 'leased tick; no provider contact',
  }
}
