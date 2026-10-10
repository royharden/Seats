/**
 * WP-02 people routes: household people and facts, languages, parent-or-guardian records, household
 * links, invitations, prepared entries and no-phone arrangements. Replaces the T1 view functions that
 * called the in-memory Directory. Authority is checked in the domain on every request.
 * PLACEHOLDER seats-d02-api-wiring (see ./http.ts).
 */
import type { FastifyInstance } from "fastify";
import {
  acceptHouseholdLink,
  addHouseholdPerson,
  answerGuardianProposal,
  createInvitation,
  driverEligibility,
  endGuardianLink,
  entryForPreparer,
  leaveHousehold,
  loadProfile,
  mayManage,
  offerHouseholdLink,
  ok,
  parentRecord,
  prepareEntry,
  proposeGuardian,
  readLanguages,
  recordNoPhoneArrangement,
  refuse,
  revokeInvitation,
  saveLanguages,
  updateFacts,
  viewPerson,
  wardToday,
  NOT_AVAILABLE,
  type FactPatch,
  type TravelerInput,
} from "../../../../../packages/domain/people/src/index.ts";
import { asMember, body, installHttpGuards, invalidId, isUuid, text, type RouteDeps } from "./http.ts";

export { PLACEHOLDER_API_WIRING } from "./http.ts";

const PRIVATE = NOT_AVAILABLE;

export function registerPeopleRoutes(app: FastifyInstance, deps: RouteDeps): void {
  installHttpGuards(app);
  // BL-004 G2: whose pages these are is decided by the session on each request, never by the device.
  app.get("/v1/me", (request, reply) =>
    asMember(deps, request, reply, async (tx, actor) => {
      const self = await loadProfile(tx, actor.actorId);
      return self ? ok({ personId: self.personId, givenName: self.givenName }) : refuse("not_found", "person", PRIVATE);
    }),
  );

  app.get<{ Params: { personId: string } }>("/v1/people/:personId", (request, reply) =>
    asMember(deps, request, reply, (tx, actor) => viewPerson(tx, actor, request.params.personId)),
  );

  app.post("/v1/household/people", (request, reply) =>
    asMember(deps, request, reply, async (tx, actor) => {
      // Review F19: the date that decides authority is the ward's own date on the server, never the client's.
      const { on: _ignored, ...input } = body(request) as unknown as TravelerInput & { on?: unknown };
      return addHouseholdPerson(tx, actor, deps.clock, input as TravelerInput, await wardToday(tx, actor.tenantId, deps.clock.now()));
    }),
  );

  app.patch<{ Params: { personId: string } }>("/v1/people/:personId/facts", (request, reply) =>
    asMember(deps, request, reply, (tx, actor) => {
      const input = body(request) as { expectedRevision?: number; patch?: FactPatch };
      return updateFacts(tx, actor, deps.clock, request.params.personId, input.expectedRevision ?? -1, input.patch ?? {});
    }),
  );

  app.get<{ Params: { personId: string } }>("/v1/people/:personId/languages", (request, reply) =>
    asMember(deps, request, reply, async (tx, actor) => {
      const target = await loadProfile(tx, request.params.personId);
      if (!target || !(await mayManage(tx, actor, target, await wardToday(tx, actor.tenantId, deps.clock.now())))) return refuse("not_found", "person", PRIVATE);
      const languages = await readLanguages(tx, target.personId);
      return languages ? ok(languages) : refuse("not_found", "person", PRIVATE);
    }),
  );

  app.put<{ Params: { personId: string } }>("/v1/people/:personId/languages", (request, reply) =>
    asMember(deps, request, reply, (tx, actor) => {
      const input = body(request) as { messageLanguage?: string | null; spoken?: Array<{ language: string; level: string }> };
      return saveLanguages(tx, actor, deps.clock, request.params.personId, { messageLanguage: input.messageLanguage ?? null, spoken: input.spoken ?? [] });
    }),
  );

  app.get<{ Params: { minorId: string } }>("/v1/people/:minorId/parent-record", (request, reply) =>
    asMember(deps, request, reply, async (tx, actor) =>
      ok(await parentRecord(tx, actor.actorId, request.params.minorId, await wardToday(tx, actor.tenantId, deps.clock.now()))),
    ),
  );

  app.post<{ Params: { minorId: string } }>("/v1/people/:minorId/guardians", (request, reply) =>
    asMember(deps, request, reply, async (tx, actor) => {
      const adultId = body(request).adultId;
      if (!isUuid(adultId)) return invalidId();
      return proposeGuardian(tx, actor, deps.clock, { minorId: request.params.minorId, adultId, on: await wardToday(tx, actor.tenantId, deps.clock.now()) });
    }),
  );

  app.post<{ Params: { linkId: string } }>("/v1/guardian-links/:linkId/answer", (request, reply) =>
    asMember(deps, request, reply, (tx, actor) => answerGuardianProposal(tx, actor, deps.clock, request.params.linkId, body(request).accept === true)),
  );

  app.delete<{ Params: { linkId: string } }>("/v1/guardian-links/:linkId", (request, reply) =>
    asMember(deps, request, reply, async (tx, actor) =>
      endGuardianLink(tx, actor, deps.clock, request.params.linkId, await wardToday(tx, actor.tenantId, deps.clock.now())),
    ),
  );

  app.post("/v1/household/offers", (request, reply) =>
    asMember(deps, request, reply, (tx, actor) => offerHouseholdLink(tx, actor, deps.clock, { startsOn: text(body(request).startsOn) })),
  );

  app.post("/v1/household/offers/accept", (request, reply) =>
    asMember(deps, request, reply, (tx, actor) => acceptHouseholdLink(tx, actor, deps.clock, { token: text(body(request).token) })),
  );

  app.post("/v1/household/leave", (request, reply) =>
    asMember(deps, request, reply, async (tx, actor) => leaveHousehold(tx, actor, deps.clock, await wardToday(tx, actor.tenantId, deps.clock.now()))),
  );

  app.get<{ Params: { personId: string } }>("/v1/people/:personId/driver-eligibility", (request, reply) =>
    asMember(deps, request, reply, async (tx, actor) => {
      if (request.params.personId !== actor.actorId) return refuse("not_found", "person", PRIVATE);
      return driverEligibility(tx, actor.actorId, await wardToday(tx, actor.tenantId, deps.clock.now()));
    }),
  );

  app.post("/v1/invitations", (request, reply) =>
    asMember(deps, request, reply, (tx, actor) => createInvitation(tx, actor, deps.clock, "membership", null)),
  );

  app.delete<{ Params: { invitationId: string } }>("/v1/invitations/:invitationId", (request, reply) =>
    asMember(deps, request, reply, (tx, actor) => revokeInvitation(tx, actor, deps.clock, request.params.invitationId)),
  );

  app.post("/v1/entries", (request, reply) =>
    asMember(deps, request, reply, (tx, actor) => {
      const input = body(request) as { givenName?: string; birthDate?: string | null; sex?: "female" | "male" | null };
      return prepareEntry(tx, actor, deps.clock, { givenName: input.givenName ?? "", birthDate: input.birthDate ?? null, sex: input.sex ?? null });
    }),
  );

  app.get<{ Params: { entryId: string } }>("/v1/entries/:entryId", (request, reply) =>
    asMember(deps, request, reply, (tx, actor) => entryForPreparer(tx, actor, request.params.entryId)),
  );

  app.post("/v1/no-phone/arrangements", (request, reply) =>
    asMember(deps, request, reply, (tx, actor) => {
      const input = body(request) as {
        personId?: string;
        legs?: "both" | "outbound" | "return";
        namedContact?: string;
        contactMethod?: string;
        startsOn?: string;
      };
      if (!isUuid(input.personId)) return Promise.resolve(invalidId());
      return recordNoPhoneArrangement(tx, actor, deps.clock, {
        personId: input.personId,
        legs: input.legs ?? "both",
        namedContact: input.namedContact ?? "",
        contactMethod: input.contactMethod ?? "",
        startsOn: input.startsOn ?? "",
      });
    }),
  );
}
