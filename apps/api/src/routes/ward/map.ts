/**
 * P6 ward map read: the meetinghouse point and the imported ward outline, for a super-leader only.
 * DISPLAY ONLY. This route and the operator's import command (infra/local/src/import-boundary.ts)
 * are the only code that touches ward_boundary; the outline never decides membership, eligibility
 * or placement (BL-030 G6). The response carries no member, address or pickup data.
 */
import type { FastifyInstance } from "fastify";
import { CAPABILITY, has, ok, refuse } from "@seats/people";
import { asMember, scoped, type RouteDeps } from "../people/http.ts";

interface WardMapRow extends Record<string, unknown> {
  meetinghouse_lat: string | null;
  meetinghouse_lon: string | null;
  outline: unknown;
}

export function registerWardMapRoute(app: FastifyInstance, deps: RouteDeps): void {
  scoped(app, (scope) => {
    scope.get("/v1/ward/map", (request, reply) =>
      asMember(deps, request, reply, async (tx, actor) => {
        if (!has(actor, CAPABILITY.superLeader)) return refuse("forbidden", "ward_map", "That is not available.");
        // P5 owns tenant.meetinghouse_lat/lon (provisional migration 0075). They are read through
        // to_jsonb so this route also works on a database where 0075 has not been applied yet
        // (the point is then simply absent). Seats-INT may replace this with plain column reads.
        const rows = await tx.query<WardMapRow>(
          `SELECT to_jsonb(t)->>'meetinghouse_lat' AS meetinghouse_lat, to_jsonb(t)->>'meetinghouse_lon' AS meetinghouse_lon, b.outline
             FROM public.tenant t LEFT JOIN public.ward_boundary b ON b.tenant_id = t.tenant_id
            WHERE t.tenant_id = $1::uuid`,
          [actor.tenantId],
        );
        const row = rows[0];
        const lat = row?.meetinghouse_lat == null ? NaN : Number(row.meetinghouse_lat);
        const lon = row?.meetinghouse_lon == null ? NaN : Number(row.meetinghouse_lon);
        return ok({
          meetinghouse: Number.isFinite(lat) && Number.isFinite(lon) ? { lat, lon } : null,
          outline: row?.outline ?? null,
        });
      }),
    );
  });
}
