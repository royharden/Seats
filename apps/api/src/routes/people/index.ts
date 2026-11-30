/**
 * WP-02 people routes: household people and facts, languages, parent-or-guardian records, household
 * links, invitations, prepared entries and no-phone arrangements. Replaces the T1 view functions that
 * called the in-memory Directory. Authority is checked in the domain on every request.
 */
import type { FastifyInstance } from "fastify";
import {
  acceptHouseholdLink,
  addHouseholdPerson,
  answerGuardianProposal,
  createInvitation,
  decideJoinRequest,
  driverEligibility,
  endGuardianLink,
  entryForPreparer,
  joinStatus,
  leaveHousehold,
  loadProfile,
  mayManage,
  noPhoneHelpForLink,
  offerHouseholdLink,
  ok,
  parentRecord,
  pendingJoinRequests,
  prepareEntry,
  proposeGuardian,
  readLanguages,
  recordNoPhoneArrangement,
  refuse,
  requestNoPhoneEntry,
  revokeInvitation,
  saveLanguages,
  setJoinCode,
  submitJoinCode,
  updateFacts,
  viewPerson,
  wardToday,
  NOT_AVAILABLE,
  type FactPatch,
  type TravelerInput,
} from "@seats/people";
import { asMember, asPublic, body, scoped, invalidId, isUuid, observedOrigin, text, type RouteDeps } from "./http.ts";

import { canonicalDigest } from "@seats/shared";
import { POLICY_V2 } from "../../../../../packages/policy/src/version.ts";

const ridePolicies = [
  { label: "Ride matching policy", rules: POLICY_V2.rules, digest: canonicalDigest(POLICY_V2) },
  { label: "Assignment contact policy", rules: "Assignment contact access ends three hours after the last promised leg.",
    digest: canonicalDigest({ policy_id: "seats.assignment-contact", version: 1, post_last_promised_leg_ms: 10800000 }) },
];

const PRIVATE = NOT_AVAILABLE;

/**
 * Per-origin join limit from configuration. A local or test stack runs every browser from one
 * address (127.0.0.1, or the web container), so the default of five join requests an hour per origin
 * refuses the sixth sign-up of a journey. Those two environments may raise it with
 * LOCAL_JOIN_LIMIT_PER_ORIGIN (a whole number from 1 to 1000). Production ignores the variable and
 * always uses the domain default; so does a missing or malformed value.
 */
export function joinLimitsFromEnvironment(env: Readonly<Record<string, string | undefined>> = process.env): { perOrigin?: number } {
  if (env.SEATS_ENV !== "local" && env.SEATS_ENV !== "test") return {};
  const raw = env.LOCAL_JOIN_LIMIT_PER_ORIGIN;
  if (raw === undefined || !/^[1-9][0-9]{0,3}$/.test(raw) || Number(raw) > 1000) return {};
  return { perOrigin: Number(raw) };
}

export type OwnProfile = { personId: string; givenName: string } | { personId: string; state: "profile-needed" };

export function registerPeopleRoutes(app: FastifyInstance, deps: RouteDeps): void {
  scoped(app, (app) => routes(app, deps));
}

function routes(app: FastifyInstance, deps: RouteDeps): void {
  const joinLimits = joinLimitsFromEnvironment();
  // BL-004 G2: whose pages these are is decided by the session on each request, never by the device.
  app.get("/v1/me", (request, reply) =>
    asMember<OwnProfile>(deps, request, reply, async (tx, actor) => {
      const self = await loadProfile(tx, actor.actorId);
      // An authorized foundation member can predate the WP-02 profile migration. Missing setup
      // is a recoverable account state, not a missing member.
      return self ? ok({ personId: self.personId, givenName: self.givenName }) : ok({ personId: actor.actorId, state: "profile-needed" as const });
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

  // ---- Join code (BL-006 A3, G4). A super-leader sets the code; anyone with it asks to join and waits.
  if (["local", "test"].includes(process.env.SEATS_ENV ?? "") && process.env.LOCAL_PUBLICATION_PROFILE === "local-compose") {
    app.get("/v1/ride-policies", (request, reply) => asMember(deps, request, reply, async (tx, actor) => {
      if (!actor.capabilities.includes("super-leader")) return refuse("forbidden", "seat", PRIVATE);
      const rows = await tx.query<{policy_digest: string}>(`SELECT policy_digest FROM dispatch_policy_acceptance
        WHERE tenant_id=$1 AND acceptance_authority_ref='leader-web-policy-v1'`, [actor.tenantId]);
      return ok(ridePolicies.map(policy => ({ ...policy, accepted: rows.some(row => row.policy_digest === policy.digest) })));
    }));
    app.post("/v1/ride-policies", (request, reply) => asMember(deps, request, reply, async (tx, actor, identity) => {
      const digest = body(request).digest;
      if (!actor.capabilities.includes("super-leader")) return refuse("forbidden", "seat", PRIVATE);
      if (!ridePolicies.some(policy => policy.digest === digest)) return refuse("invalid", "policy", "Reload the current policy.");
      const rows = await tx.query<{accepted: boolean}>("SELECT public.seats_local_accept_ride_policy($1,$2) AS accepted",
        [identity.authUserId, digest]);
      return rows[0]?.accepted ? ok(true) : refuse("forbidden", "seat", PRIVATE);
    }));
  }
  app.put("/v1/join-code", (request, reply) => asMember(deps, request, reply, (tx, actor) => setJoinCode(tx, actor, deps.clock, text(body(request).code))));

  // Public. Rate-limited by contact and by the server-observed origin (review N8), never a client header.
  app.post("/v1/join-requests", (request, reply) =>
    asPublic(deps, request, reply, (tx) => {
      const input = body(request);
      return submitJoinCode(tx, deps.clock, {
        code: text(input.code),
        givenName: text(input.givenName),
        birthDate: text(input.birthDate),
        phone: text(input.phone),
        origin: observedOrigin(request),
      }, joinLimits);
    }),
  );

  // The status token is a secret, so it travels in a body, never in a URL that could be logged.
  app.post("/v1/join-requests/status", (request, reply) =>
    asPublic(deps, request, reply, async (tx) => ok(await joinStatus(tx, text(body(request).statusToken)))),
  );

  app.get("/v1/join-requests", (request, reply) => asMember(deps, request, reply, (tx, actor) => pendingJoinRequests(tx, actor)));

  app.post<{ Params: { requestId: string } }>("/v1/join-requests/:requestId/decision", (request, reply) =>
    asMember(deps, request, reply, (tx, actor) => {
      const approve = body(request).approve;
      if (typeof approve !== "boolean") return Promise.resolve(refuse("invalid", "decision", "Choose approve or decline."));
      return decideJoinRequest(tx, actor, deps.clock, request.params.requestId, approve);
    }),
  );

  // ---- No-phone entry from an invitation link (BL-009 A1). Public: the person has no sign-in.
  app.post("/v1/no-phone/help", (request, reply) => asPublic(deps, request, reply, (tx) => noPhoneHelpForLink(tx, deps.clock, text(body(request).token))));

  app.post("/v1/no-phone/requests", (request, reply) =>
    asPublic(deps, request, reply, (tx) => {
      const input = body(request);
      return requestNoPhoneEntry(tx, deps.clock, { token: text(input.token), givenName: text(input.givenName) });
    }),
  );
}
