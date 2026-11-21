/** Invoked by the worker/reconciler once bootstrap owners wire the real source/ports/queue.
 * This is executable job code, not an installed scheduler. No provider work occurs under a lock.
 */
import { setTransactionContext, withTransaction } from "@seats/db";
import type { AuthorizedContext, Clock } from "@seats/shared";
import type { Pool } from "pg";
import { tickSunday, type SundaySource, type SundayActionPort } from "../../../../packages/domain/messaging/src/sunday.ts";
import { dispatchDue, type MessageRevisionSource, type DeliverySafety } from "../../../../packages/domain/messaging/src/outbound.ts";
import type { RecipientSource, SmsProvider } from "../../../../packages/domain/messaging/src/support.ts";

export async function runSundayJob(
  pool: Pool, authorized: AuthorizedContext, occurrenceId: string, clock: Clock,
  ports: { source: SundaySource; actions: SundayActionPort; recipients: RecipientSource; revisions: MessageRevisionSource; provider: SmsProvider; safety: DeliverySafety },
) {
  const actions = await withTransaction(pool, async (tx) => {
    await setTransactionContext(tx, authorized);
    return tickSunday(tx, authorized, occurrenceId, ports.source, ports.actions, clock);
  });
  const delivery = await dispatchDue(pool, authorized, clock, ports.provider, ports.safety, ports.recipients, ports.revisions);
  return { actions, delivery };
}
