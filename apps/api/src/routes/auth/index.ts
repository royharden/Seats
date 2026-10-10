/**
 * WP-02 account routes on the integrated foundation (rulings decisions.T2-008 and T2-009). Signing in and
 * out are the foundation's own `/v1/auth/*` routes (Better Auth phone codes to the mock-delivery sink,
 * HTTP-only cookies); nothing here issues or checks a code. These routes take that session and:
 * list and claim a record a household member made (BL-002 A1), activate an invited teen (BL-003 A1),
 * join from an invitation or prepared entry (BL-006, BL-007) or an approved join request (BL-006 A3),
 * and make a verified new number the member's sign-in number (BL-004 A1).
 * PLACEHOLDER seats-d02-api-wiring (see ../people/http.ts).
 */
import type { FastifyInstance } from "fastify";
import {
  NOT_CLAIMABLE,
  activate,
  claimRecord,
  claimableRecords,
  confirmNumberChange,
  joinFromApprovedRequest,
  joinFromInvitation,
} from "../../../../../packages/domain/auth/src/index.ts";
import { ok, refuse, type Roles } from "../../../../../packages/domain/people/src/index.ts";
import { asMember, asSignedIn, body, installHttpGuards, invalidId, isUuid, namedWard, text, type RouteDeps } from "../people/http.ts";

function roles(value: unknown): Roles {
  const input = value && typeof value === "object" ? (value as Record<string, unknown>) : {};
  return { rider: input.rider === true, driver: input.driver === true };
}

export function registerAuthRoutes(app: FastifyInstance, deps: RouteDeps): void {
  installHttpGuards(app);

  // BL-002 A1: the records this signed-in phone may claim (ids only), then "this is me" for one of them.
  app.get("/v1/claims", (request, reply) => asSignedIn(deps, request, reply, async (tx, identity) => ok(await claimableRecords(tx, identity, deps.clock))));

  app.post("/v1/claims", (request, reply) =>
    asSignedIn(deps, request, reply, (tx, identity) => {
      const ward = namedWard(request);
      const personId = body(request).personId;
      if (!isUuid(personId)) return Promise.resolve(invalidId());
      if (!ward) return Promise.resolve(refuse("not_found", "claim", NOT_CLAIMABLE));
      return claimRecord(tx, identity, deps.clock, { tenantId: ward, personId });
    }),
  );

  app.post("/v1/activation", (request, reply) =>
    asSignedIn(deps, request, reply, (tx, identity) => activate(tx, identity, deps.clock, { token: text(body(request).token) })),
  );

  // BL-006 G1: the community page the link was opened from is the ward header, never a body field.
  app.post("/v1/join", (request, reply) =>
    asSignedIn(deps, request, reply, (tx, identity) => {
      const input = body(request);
      return joinFromInvitation(tx, identity, deps.clock, {
        token: text(input.token),
        roles: roles(input.roles),
        givenName: text(input.givenName) || undefined,
        birthDate: text(input.birthDate) || undefined,
        messageLanguage: typeof input.messageLanguage === "string" ? input.messageLanguage : undefined,
        expectedTenantId: namedWard(request) ?? undefined,
      });
    }),
  );

  app.post("/v1/join/approved", (request, reply) =>
    asSignedIn(deps, request, reply, (tx, identity) => {
      const input = body(request);
      return joinFromApprovedRequest(tx, identity, deps.clock, { statusToken: text(input.statusToken), roles: roles(input.roles) });
    }),
  );

  // BL-004 A1: the member proved the new number on their own session with the foundation first.
  app.post("/v1/me/number", (request, reply) => asMember(deps, request, reply, (tx, actor, identity) => confirmNumberChange(tx, actor, identity, deps.clock)));
}
