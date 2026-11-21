import type { TickResult } from '../../../../packages/sms/src/ladder.ts'

/**
 * STUB. A durable tick journal belongs to the WP-01 outbox.
 * This record keeps action ids only. It does not store a message body or a database row.
 * A later hardening pass replaces it.
 */
export const PLACEHOLDER_TICK_JOURNAL = 'placeholder:wp-01-tick-journal'

export function placeholderTickJournal(result: TickResult, _body: string | null = null): {
  interfaceName: typeof PLACEHOLDER_TICK_JOURNAL
  durable: false
  stored: false
  bodyStored: false
  enqueue: string[]
  supersede: string[]
  escalate: string[]
} {
  return {
    interfaceName: PLACEHOLDER_TICK_JOURNAL,
    durable: false,
    stored: false,
    bodyStored: false,
    enqueue: [...result.enqueue],
    supersede: [...result.supersede],
    escalate: [...result.escalate],
  }
}
