// Job queues the worker consumes. Each domain_outbox intent maps to exactly one queue of the same
// name; an intent with no queue stays unhanded and is reported, never silently dropped.
export const PGBOSS_SCHEMA = "pgboss";
export const OUTBOX_QUEUES = ["foundation.marker", "messaging.dispatch"] as const;
export type OutboxQueue = (typeof OUTBOX_QUEUES)[number];

export function isOutboxQueue(intent: string): intent is OutboxQueue {
  return (OUTBOX_QUEUES as readonly string[]).includes(intent);
}
