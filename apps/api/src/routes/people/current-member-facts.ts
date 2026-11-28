/** Server-only same-Tx seam compatible with the integration step's current platform AuthContext.
 * Wire the actual shared auth object; never deserialize it, actor or authorityDate from a client.
 * Does not mount a route, create a transaction or imply publication locking/worker authority.
 */
import { setTransactionContext, type Tx } from "@seats/db";
import type { AuthorizedContext, Clock } from "@seats/shared";
import type { FastifyRequest } from "fastify";
import type { AuthContext } from "../../platform/session.ts";
import { readCurrentMemberFacts, wardToday, refuse, type CurrentMemberFacts, type Result } from "@seats/people";

/** Required canonical subset, not the former cached-ID-only auth port. ROOT
 * supplies the SAME canonical object used by the reviewed entry facade. Its
 * currentSession must run first in a protected Tx; ward owns that fence for facts.
 * The canonical resolver remains a separately reviewed/mounted dependency.
 */
export type CurrentMemberAuth = Pick<AuthContext, "session" | "currentSession" | "csrfAllows" | "ward">;

export async function readAuthenticatedCurrentMemberFacts(
  tx: Tx,
  request: FastifyRequest,
  deps: { auth: CurrentMemberAuth; clock: Clock },
  input: { personIds: readonly string[]; occurrenceDate: string; tenantContext?: string },
): Promise<Result<CurrentMemberFacts>> {
  // Snapshot trusted command/occurrence selections before async authorization.
  const ids = [...input.personIds];
  const date = input.occurrenceDate;
  const ward = input.tenantContext;
  const session = await deps.auth.session(request);
  if (!session || !deps.auth.csrfAllows(request, session)) return refuse("forbidden", "authority", "That is not available.");
  const authorized = await deps.auth.ward(tx, request, ward);
  if (!authorized.ok) return refuse("forbidden", "authority", "That is not available.");
  await setTransactionContext(tx, authorized.actor);
  const today = await wardToday(tx, authorized.actor.tenantId, deps.clock.now());
  return readCurrentMemberFacts(tx, authorized.actor, ids, date, today);
}
