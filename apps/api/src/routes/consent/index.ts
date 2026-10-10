/**
 * WP-02 consent routes: the person's own web consent and record, a leader's recorded verbal OK, and
 * the leader roster column. Replaces the T1 view functions over the in-memory sink.
 */
import type { FastifyInstance } from "fastify";
import { consentRecordFor, consentRoster, disputeVerbalOk, giveWebConsent, recordVerbalOk } from "@seats/consent";
import { ok } from "@seats/people";
import { asMember, body, scoped, invalidId, isUuid, text, type RouteDeps } from "../people/http.ts";

export function registerConsentRoutes(app: FastifyInstance, deps: RouteDeps): void {
  scoped(app, (app) => routes(app, deps));
}

function routes(app: FastifyInstance, deps: RouteDeps): void {
  app.post("/v1/consent/web", (request, reply) => asMember(deps, request, reply, (tx, actor) => giveWebConsent(tx, actor, deps.clock)));

  app.get("/v1/consent/mine", (request, reply) => asMember(deps, request, reply, async (tx, actor) => ok(await consentRecordFor(tx, actor))));

  app.post("/v1/consent/dispute", (request, reply) => asMember(deps, request, reply, (tx, actor) => disputeVerbalOk(tx, actor, deps.clock)));

  app.post("/v1/consent/verbal", (request, reply) =>
    asMember(deps, request, reply, (tx, actor) => {
      const input = body(request);
      if (!isUuid(input.personId)) return Promise.resolve(invalidId());
      return recordVerbalOk(tx, actor, deps.clock, { personId: input.personId, phone: text(input.phone) });
    }),
  );

  app.get<{ Querystring: { ids?: string } }>("/v1/consent/roster", (request, reply) =>
    asMember(deps, request, reply, (tx, actor) => {
      const ids = (request.query.ids ?? "").split(",").filter(Boolean);
      if (!ids.every(isUuid)) return Promise.resolve(invalidId());
      return consentRoster(tx, actor, ids);
    }),
  );
}
