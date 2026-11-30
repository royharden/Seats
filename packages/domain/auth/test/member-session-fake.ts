/**
 * Test-only answer to the member-session classification that every purpose-guarded route reads
 * (packages/domain/auth/src/member-session-factor.ts). A fake transaction calls this first and
 * returns its rows when they are not undefined. It describes one ordinary individual session:
 * no companionship and no shared factor.
 *
 * `now` must be the clock the fake reports elsewhere (the read refuses a clock that goes backwards
 * inside one transaction), and `sessionExpiresAt` the `expires_at` the fake returns for the session.
 */
import { MEMBER_SESSION_FACTOR_SQL, MEMBER_SESSION_START_SQL } from "../src/member-session-factor.ts";

export interface MemberSessionFake {
  /** The person the session acts for; it must be the actor `seats_authorize` returns. */
  principalId: string;
  now: string;
  sessionExpiresAt: string;
  /** False answers as if the session has no classification (the read then denies). */
  live?: boolean;
}

export function memberSessionRows(sql: string, params: readonly unknown[] | undefined, fake: MemberSessionFake): Record<string, unknown>[] | undefined {
  if (sql === MEMBER_SESSION_START_SQL) return [{ observed_at: fake.now }];
  if (sql !== MEMBER_SESSION_FACTOR_SQL) return undefined;
  if (fake.live === false) return [];
  const [sessionId, userId, tenantId] = (params ?? []) as string[];
  return [{
    session_id: sessionId, user_id: userId, tenant_id: tenantId, principal_id: fake.principalId,
    session_kind: "individual", companionship_id: null, factor_generation: null, verification_id: null,
    acting_occupant_id: null, credential_version: null, authority_revision: "a".repeat(64),
    source_ref: `assisted24:member-session:individual:${fake.principalId}`,
    observed_at: fake.now, checked_at: fake.now, valid_until: fake.sessionExpiresAt,
    actor_role: "seats_app", login_role: "seats_app", isolation: "read committed",
  }];
}
