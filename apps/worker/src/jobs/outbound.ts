import { decideSend, type OutboundIntent, type SendDecision } from '../../../../packages/sms/src/dispatch.ts'
import type { MockMode } from '../../../../packages/sms/src/mock-provider.ts'

export function runOutbound(intent: OutboundIntent, now: Date, timeZone: string, mockMode: MockMode = 'accept'): SendDecision {
  const decision = decideSend(intent, now, timeZone, mockMode)
  if (decision.mock && decision.mock.label !== 'mock delivery') {
    throw new Error('mock delivery must stay labelled mock')
  }
  return decision
}
