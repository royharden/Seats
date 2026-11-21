import type { FastifyRequest } from "fastify";
import type { Tx } from "@seats/db";
import type { AuthorizedContext } from "@seats/shared";
import { authorizeCurrentPurpose, recheckCurrentPurpose, type ServerSessionIdentity } from "../../../../../packages/domain/auth/src/current-purpose.ts";
import { grantOccurrenceAudience, revokeOccurrenceAudience } from "../../../../../packages/domain/auth/src/occurrence-audience.ts";
import { canonicalEventStorage, type EventStoragePorts } from "../../../../../packages/domain/calendar/src/one-off-event-store.ts";
import { createEventAudienceSelection } from "../../dispatch/event-audience-selection.ts";
import { currentAuthorizedOccurrences } from "../people/readiness.ts";
import { listCoordinatedEvents } from "../../../../../packages/domain/calendar/src/coordinated-occurrence.ts";
import type { OneOffEventRouteOptions } from "./events.ts";

type Identity = (request: FastifyRequest, tx: Tx, actor: AuthorizedContext) => Promise<ServerSessionIdentity | null>;

/** Install with the server's authenticated original-request identity and revision invalidation. */
export function eventRouteBindings(identity: Identity, invalidate: EventStoragePorts["invalidate"]):
  Pick<OneOffEventRouteOptions, "leader" | "audience" | "reader"> {
  return {
    async leader(request, tx, actor) {
      const current = await identity(request, tx, actor);
      return current && canonicalEventStorage(current, { authorizeCurrentPurpose, grantOccurrenceAudience, revokeOccurrenceAudience }, invalidate);
    },
    async audience(request, tx, actor, ids) {
      const current = await identity(request, tx, actor);
      if (!current) return { status: "denied" };
      return createEventAudienceSelection(current, async (connection, session, scope) => {
        const result = await authorizeCurrentPurpose(connection, session, scope);
        return result.ok && result.actor.actorId === actor.actorId ? result : { ok: false };
      })(tx, actor.tenantId, ids);
    },
    reader: {
      async current(tx, actor, from, to, request) {
        const session = await identity(request, tx, actor);
        if (!session) return null;
        const scope = { tenantId: actor.tenantId, purpose: "calendar-read" as const };
        const authority = await authorizeCurrentPurpose(tx, session, scope);
        if (!authority.ok || authority.actor.actorId !== actor.actorId) return null;
        const ids = await currentAuthorizedOccurrences(tx, authority.actor, from, to);
        if (ids === null) return null;
        const rows = await listCoordinatedEvents(tx, actor.tenantId, actor.actorId, from, to, ids, "one_off");
        return await recheckCurrentPurpose(tx, authority.grant, scope) ? rows : null;
      },
    },
  };
}
