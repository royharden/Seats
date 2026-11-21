/**
 * Entering a community (BL-006, BL-007, BL-009). Membership, role choice and text consent are three
 * separate facts, each the person's own act. A join code only creates a waiting request that a
 * super-leader approves. A clerk or coordinator prepares an entry the person accepts themselves. A
 * person without a phone is recorded by the enrollment coordinator, never given an invented sign-in
 * or consent. Nothing here sends a text.
 */
import { createHash, randomBytes, randomUUID } from "node:crypto";
import type { Tx } from "@seats/db";
import type { AuthorizedContext, Clock } from "@seats/shared";
import { ageOn, assertIsoDate, type IsoDate } from "./dates.ts";
import { insertPerson, mayManage } from "./household.ts";
import { insertInvitation, openInvitation } from "./invitation.ts";
import { tokenDigest } from "./links.ts";
import { CAPABILITY, has, liveGuardianLink, loadProfile, readsRoster, shareHousehold, wardToday, type Profile } from "./records.ts";
import { ok, refuse, type Result } from "./result.ts";

const TENANT = "NULLIF(current_setting('seats.tenant_id', true), '')::uuid";

/** BL-006 G2. Shown where a person attests as a driver and on a first-time rider's first assignment. */
export const PARTICIPATION_NOTICE =
  "Your attestation is your own statement. Seats only coordinates rides between members. It does not check, approve or vouch for drivers or riders.";

export const WAITING_FOR_APPROVAL = "Waiting for approval";
export const ENTRY_NEEDS_COORDINATOR = "Needs coordinator";
export const ASK_COORDINATOR = "Ask an enrollment coordinator. Your seat cannot create a membership or record consent.";

/** Working defaults (BL-006 G4: rate-limited; contract 04: by contact and origin). Not Roy decisions. */
export const JOIN_CODE_LIMIT_PER_HOUR = 20;
export const JOIN_LIMIT_PER_CONTACT = 3;
export const JOIN_LIMIT_PER_ORIGIN = 5;
export const TRY_LATER = "Too many requests right now. Try again later.";

/** A one-way key for rate limiting; the raw phone number or address is never stored with the attempt. */
function keyOf(kind: "contact" | "origin", value: string): string {
  return createHash("sha256").update(`join-${kind}:${value.trim().toLowerCase()}`).digest("hex");
}

export type Roles = { rider: boolean; driver: boolean };

function hashCode(code: string): string {
  return createHash("sha256").update(`join-code:${code.trim().toUpperCase()}`).digest("hex");
}

// ---------------------------------------------------------------------------------------------
// Join code (BL-006 A3, G4)

/** A super-leader sets the ward's join code. There is no setting that admits anyone automatically. */
export async function setJoinCode(tx: Tx, actor: AuthorizedContext, clock: Clock, code: string): Promise<Result<true>> {
  if (!has(actor, CAPABILITY.superLeader)) return refuse("forbidden", "seat", "Only a super-leader can set the join code.");
  if (code.trim().length < 6) return refuse("invalid", "code", "Use at least six characters.");
  await tx.query(`UPDATE join_code SET active = false WHERE tenant_id = ${TENANT}`, []);
  await tx.query(
    `INSERT INTO join_code (tenant_id, code_hash, active, created_by, created_at) VALUES ($1::uuid, $2, true, $3::uuid, $4::timestamptz)
     ON CONFLICT (tenant_id, code_hash) DO UPDATE SET active = true`,
    [actor.tenantId, hashCode(code), actor.actorId, clock.now().toISOString()],
  );
  return ok(true);
}

/**
 * Someone submits the join code with the details they type. No session, no person, no membership and
 * no text are created: the answer is "Waiting for approval" and an opaque status token. Over the
 * hourly limit the answer is a neutral "try later" and nothing is stored.
 */
export async function submitJoinCode(
  tx: Tx,
  clock: Clock,
  input: { code: string; givenName: string; birthDate: IsoDate; phone: string; origin: string },
  /** Server configuration only (never a request field). Omitted values are the working defaults above. */
  limits: { perContact?: number; perOrigin?: number } = {},
): Promise<Result<{ statusToken: string; message: string }>> {
  if (!input.givenName.trim() || !input.phone.trim()) return refuse("invalid", "details", "Enter your first name, birth date and phone number.");
  assertIsoDate(input.birthDate);
  const now = clock.now();
  // Review F16: every attempt, right or wrong, counts against its contact and its origin, so a code
  // cannot be guessed without bound and one source cannot use up another's allowance.
  const attempt = await tx.query<{ tenant_id: string | null; limited: boolean }>(
    `SELECT tenant_id::text, limited FROM seats_people_join_attempt($1, $2, $3, $4::timestamptz, $5::interval, $6, $7)`,
    [hashCode(input.code), keyOf("contact", input.phone), keyOf("origin", input.origin), now.toISOString(), "1 hour", limits.perContact ?? JOIN_LIMIT_PER_CONTACT, limits.perOrigin ?? JOIN_LIMIT_PER_ORIGIN],
  );
  if (attempt[0]?.limited) return refuse("known_policy_denial", "rate", TRY_LATER);
  const tenantId = attempt[0]?.tenant_id;
  if (!tenantId) return refuse("not_found", "code", "That code is not usable.");
  await tx.query("SELECT set_config('seats.tenant_id', $1, true)", [tenantId]);
  // Joining by code is for adults; someone under 18 enters through a parent or guardian (BL-003, BL-006).
  if (ageOn(input.birthDate, await wardToday(tx, tenantId, now)) < 18) {
    return refuse("known_policy_denial", "adult", "Joining with the code is for adults. Ask a parent or guardian to add you.");
  }
  // The ward-wide cap stays only as a backstop; the count and the insert are serialized per ward.
  await tx.query("SELECT pg_advisory_xact_lock(hashtextextended('join-ward:' || $1, 0))", [tenantId]);
  const recent = await tx.query<{ n: number }>(
    `SELECT count(*)::int AS n FROM join_request WHERE tenant_id = $1::uuid AND created_at > $2::timestamptz`,
    [tenantId, new Date(now.getTime() - 3_600_000).toISOString()],
  );
  if ((recent[0]?.n ?? 0) >= JOIN_CODE_LIMIT_PER_HOUR) return refuse("known_policy_denial", "rate", TRY_LATER);
  const statusToken = randomBytes(24).toString("base64url");
  await tx.query(
    `INSERT INTO join_request (tenant_id, request_id, given_name, birth_date, phone, status_token_hash, state, created_at)
     VALUES ($1::uuid, $2::uuid, $3, $4::date, $5, $6, 'waiting', $7::timestamptz)`,
    [tenantId, randomUUID(), input.givenName.trim(), input.birthDate, input.phone.trim(), tokenDigest(statusToken), now.toISOString()],
  );
  return ok({ statusToken, message: WAITING_FOR_APPROVAL });
}

export type JoinState = "waiting" | "approved" | "declined" | "accepted";

/** The applicant checks their own request with the status token. Unknown tokens look like waiting. */
export async function joinStatus(tx: Tx, statusToken: string): Promise<{ state: JoinState; message: string }> {
  const rows = await tx.query<{ state: JoinState }>(`SELECT state FROM seats_people_join_status($1)`, [tokenDigest(statusToken)]);
  const state = rows[0]?.state ?? "waiting";
  const message = state === "approved" ? "Approved. Sign in with the number you gave to finish joining." : state === "accepted" ? "You have joined." : WAITING_FOR_APPROVAL;
  return { state, message };
}

/** BL-006 A3 / BL-046. Super-leaders see waiting requests (first name only); other seats see none. */
export async function pendingJoinRequests(tx: Tx, actor: AuthorizedContext): Promise<Result<Array<{ requestId: string; givenName: string; createdAt: string }>>> {
  if (!has(actor, CAPABILITY.superLeader)) return refuse("forbidden", "seat", "Only a super-leader approves join requests.");
  const rows = await tx.query<{ request_id: string; given_name: string; created_at: Date }>(
    `SELECT request_id::text, given_name, created_at FROM join_request WHERE tenant_id = ${TENANT} AND state = 'waiting' ORDER BY created_at`,
    [],
  );
  return ok(rows.map((row) => ({ requestId: row.request_id, givenName: row.given_name, createdAt: row.created_at.toISOString() })));
}

/** Annotation default: super-leaders only, not the enrollment coordinator seat; never automatic. */
export async function decideJoinRequest(tx: Tx, actor: AuthorizedContext, clock: Clock, requestId: string, approve: boolean): Promise<Result<JoinState>> {
  if (!has(actor, CAPABILITY.superLeader)) return refuse("forbidden", "seat", "Only a super-leader approves join requests.");
  const state: JoinState = approve ? "approved" : "declined";
  const rows = await tx.query<{ request_id: string }>(
    `UPDATE join_request SET state = $2, decided_by = $3::uuid, decided_at = $4::timestamptz
     WHERE tenant_id = ${TENANT} AND request_id = $1::uuid AND state = 'waiting' RETURNING request_id::text`,
    [requestId, state, actor.actorId, clock.now().toISOString()],
  );
  if (!rows[0]) return refuse("not_found", "request", "That request is not waiting.");
  return ok(state);
}

// ---------------------------------------------------------------------------------------------
// Membership after a verified number (used by @seats/auth join flows)

export type MembershipBasis = { basis: "invitation"; invitationId: string } | { basis: "join-request"; requestId: string };

/**
 * Starts the person's own membership with the roles they chose (BL-006 A1/A2). Called only after the
 * person proved their number, on a basis the database function verifies itself (a consumed
 * invitation, or an approved join request this person accepted). A driver role here is a choice, not
 * a driver ask: asks also need 18+, a license attestation and vehicle details (BL-014, WP-03).
 */
export async function beginMembership(
  tx: Tx,
  tenantId: string,
  personId: string,
  clock: Clock,
  roles: Roles,
  basis: MembershipBasis,
): Promise<Result<true>> {
  if (!roles.rider && !roles.driver) return refuse("invalid", "roles", "Choose rider, driver or both.");
  const ref = basis.basis === "invitation" ? basis.invitationId : basis.requestId;
  const granted = await tx.query<{ granted: boolean }>(`SELECT seats_people_grant_membership($1::uuid, $2, $3::uuid) AS granted`, [personId, basis.basis, ref]);
  if (!granted[0]?.granted) return refuse("forbidden", "basis", "This entry cannot start a membership.");
  await tx.query(
    `INSERT INTO role_choice (tenant_id, person_id, rider, driver, chosen_at) VALUES ($1::uuid, $2::uuid, $3, $4, $5::timestamptz)
     ON CONFLICT (tenant_id, person_id) DO UPDATE SET rider = EXCLUDED.rider, driver = EXCLUDED.driver, chosen_at = EXCLUDED.chosen_at`,
    [tenantId, personId, roles.rider, roles.driver, clock.now().toISOString()],
  );
  return ok(true);
}

/** BL-006 A2. Whether weekly driver asks may start, with every missing condition named. */
export async function driverAskReady(
  tx: Tx,
  personId: string,
  on: IsoDate,
  facts: { licenseAttested: boolean; vehicleDeclared: boolean },
): Promise<{ ready: boolean; missing: Array<"driver-role" | "age-18" | "license-attestation" | "vehicle-details"> }> {
  const missing: Array<"driver-role" | "age-18" | "license-attestation" | "vehicle-details"> = [];
  const role = await tx.query<{ driver: boolean }>(`SELECT driver FROM role_choice WHERE tenant_id = ${TENANT} AND person_id = $1::uuid`, [personId]);
  if (!role[0]?.driver) missing.push("driver-role");
  const profile = await loadProfile(tx, personId);
  if (!profile?.birthDate || ageOn(profile.birthDate, on) < 18) missing.push("age-18");
  if (!facts.licenseAttested) missing.push("license-attestation");
  if (!facts.vehicleDeclared) missing.push("vehicle-details");
  return { ready: missing.length === 0, missing };
}

// ---------------------------------------------------------------------------------------------
// Prepared entries (BL-007)

const PREPARERS = [CAPABILITY.clerk, CAPABILITY.enrollmentCoordinator];

/**
 * BL-007 A1/A3/A4. A clerk or enrollment coordinator prepares one adult's entry: a record, a pending
 * entry naming the preparer, and a link the preparer hands over. No account, consent, request or text.
 * A same-name, same-birth-date record in this community flags a possible duplicate without revealing it.
 */
export async function prepareEntry(
  tx: Tx,
  actor: AuthorizedContext,
  clock: Clock,
  input: { givenName: string; birthDate: IsoDate | null; sex: "female" | "male" | null },
): Promise<Result<{ entryId: string; personId: string; token: string; possibleDuplicate: boolean }>> {
  if (!PREPARERS.some((capability) => has(actor, capability))) return refuse("forbidden", "seat", ASK_COORDINATOR);
  // Review N5: a prepared entry is for an adult, so the birth date is required.
  if (!input.birthDate) return refuse("missing_fact", "birth-date", "Add the person's birth date.");
  assertIsoDate(input.birthDate);
  if (ageOn(input.birthDate, await wardToday(tx, actor.tenantId, clock.now())) < 18) {
    return refuse("known_policy_denial", "minor", "Someone under 18 is added by a parent or guardian.");
  }
  const personId = await insertPerson(tx, actor.tenantId, actor.actorId, clock, {
    givenName: input.givenName.trim(),
    birthDate: input.birthDate,
    sex: input.sex ?? "unspecified",
    carSeatNeed: "unknown",
    accountState: "record",
  });
  const duplicates = await tx.query<{ n: number }>(
    `SELECT count(*)::int AS n FROM people_profile
     WHERE tenant_id = ${TENANT} AND person_id <> $1::uuid AND lower(given_name) = lower($2) AND birth_date IS NOT DISTINCT FROM $3::date
       AND account_state <> 'merged'`,
    [personId, input.givenName.trim(), input.birthDate],
  );
  const possibleDuplicate = (duplicates[0]?.n ?? 0) > 0;
  const invitation = await insertInvitation(tx, actor, clock, "prepared-entry", personId);
  if (!invitation.ok) return invitation;
  const entryId = randomUUID();
  await tx.query(
    `INSERT INTO enrollment_entry (tenant_id, entry_id, subject_person_id, preparer_id, kind, state, possible_duplicate, invitation_id, created_at)
     VALUES ($1::uuid, $2::uuid, $3::uuid, $4::uuid, 'with-phone', 'pending', $5, $6::uuid, $7::timestamptz)`,
    [actor.tenantId, entryId, personId, actor.actorId, possibleDuplicate, invitation.value.invitationId, clock.now().toISOString()],
  );
  return ok({ entryId, personId, token: invitation.value.token, possibleDuplicate });
}

/** BL-007 A1/A2. The preparer's view: the name they typed and the entry state, nothing else. */
export async function entryForPreparer(
  tx: Tx,
  actor: AuthorizedContext,
  entryId: string,
): Promise<Result<{ givenName: string; status: "entry pending" | "entry accepted" | "entry set aside" | "needs coordinator" | "recorded"; possibleDuplicate: boolean }>> {
  const rows = await tx.query<{ preparer_id: string; state: string; possible_duplicate: boolean; given_name: string }>(
    `SELECT e.preparer_id::text, e.state, e.possible_duplicate, p.given_name
     FROM enrollment_entry e JOIN people_profile p ON p.tenant_id = e.tenant_id AND p.person_id = e.subject_person_id
     WHERE e.tenant_id = ${TENANT} AND e.entry_id = $1::uuid`,
    [entryId],
  );
  const row = rows[0];
  if (!row || row.preparer_id !== actor.actorId) return refuse("not_found", "entry", "That entry is not available.");
  const status =
    row.state === "accepted" ? "entry accepted" : row.state === "set-aside" ? "entry set aside" : row.state === "needs-coordinator" ? "needs coordinator" : row.state === "recorded" ? "recorded" : "entry pending";
  return ok({ givenName: row.given_name, status, possibleDuplicate: row.possible_duplicate });
}

// ---------------------------------------------------------------------------------------------
// No phone (BL-009)

async function coordinatorSeat(tx: Tx, tenantId: string): Promise<{ personId: string; givenName: string } | null> {
  const rows = await tx.query<{ person_id: string; given_name: string }>(
    `SELECT m.person_id::text, p.given_name FROM membership m
     JOIN people_profile p ON p.tenant_id = m.tenant_id AND p.person_id = m.person_id
     WHERE m.tenant_id = $1::uuid AND 'enrollment-coordinator' = ANY(m.capabilities)
     ORDER BY p.given_name LIMIT 1`,
    [tenantId],
  );
  const row = rows[0];
  return row ? { personId: row.person_id, givenName: row.given_name } : null;
}

/**
 * BL-009 A1/A4. The help screen after "I can't receive texts", opened from the invitation link the
 * person was handed (no session): the community comes from the link, never from the caller.
 */
export async function noPhoneHelpForLink(tx: Tx, clock: Clock, token: string): Promise<Result<{ signInCode: false; text: string; seatFilled: boolean }>> {
  const opened = await openInvitation(tx, clock, token);
  if (!opened.ok) return opened;
  await tx.query("SELECT set_config('seats.tenant_id', $1, true)", [opened.value.tenantId]);
  return ok(await noPhoneHelp(tx, opened.value.tenantId));
}

/** The help text for a community whose context is already set. */
async function noPhoneHelp(tx: Tx, tenantId: string): Promise<{ signInCode: false; text: string; seatFilled: boolean }> {
  const seat = await coordinatorSeat(tx, tenantId);
  if (!seat) {
    return {
      signInCode: false,
      seatFilled: false,
      text: "An enrollment coordinator can set up a standing ride for you. That seat is not filled yet; your leaders have been asked to act.",
    };
  }
  return {
    signInCode: false,
    seatFilled: true,
    text: `An enrollment coordinator can set up a standing ride for you. Ask ${seat.givenName}, the ward's enrollment coordinator, at church or through the person who gave you this link.`,
  };
}

/**
 * BL-009 A1/A4. From the invitation link, the person asks for entry without a phone. A record and a
 * pending no-phone entry are made; with no coordinator seated the entry reads "Needs coordinator" and
 * leaders get an item. No credential, consent or text is created.
 */
export async function requestNoPhoneEntry(
  tx: Tx,
  clock: Clock,
  input: { token: string; givenName: string },
): Promise<Result<{ status: "pending" | "needs-coordinator"; help: string }>> {
  if (!input.givenName.trim()) return refuse("invalid", "details", "Enter your first name.");
  const opened = await openInvitation(tx, clock, input.token);
  if (!opened.ok || opened.value.purpose !== "membership") return opened.ok ? refuse("not_found", "link", "This link is no longer usable.") : opened;
  const { tenantId, invitationId, inviterId } = opened.value;
  await tx.query("SELECT set_config('seats.tenant_id', $1, true)", [tenantId]);
  // Review N5: one request per link; asking again returns the same entry instead of another record.
  const existing = await tx.query<{ state: "pending" | "needs-coordinator" }>(
    `SELECT state FROM enrollment_entry WHERE tenant_id = $1::uuid AND invitation_id = $2::uuid AND kind = 'no-phone'
       AND state IN ('pending', 'needs-coordinator') LIMIT 1`,
    [tenantId, invitationId],
  );
  if (existing[0]) return ok({ status: existing[0].state, help: (await noPhoneHelp(tx, tenantId)).text });
  const personId = await insertPerson(tx, tenantId, inviterId, clock, {
    givenName: input.givenName.trim(),
    birthDate: null,
    sex: "unspecified",
    carSeatNeed: "unknown",
    accountState: "record",
  });
  const seat = await coordinatorSeat(tx, tenantId);
  const status = seat ? "pending" : "needs-coordinator";
  const now = clock.now().toISOString();
  await tx.query(
    `INSERT INTO enrollment_entry (tenant_id, entry_id, subject_person_id, preparer_id, kind, state, invitation_id, created_at)
     VALUES ($1::uuid, $2::uuid, $3::uuid, $4::uuid, 'no-phone', $5, $6::uuid, $7::timestamptz)`,
    [tenantId, randomUUID(), personId, inviterId, status, invitationId, now],
  );
  if (!seat) {
    await tx.query(
      `INSERT INTO people_leader_item (tenant_id, item_id, kind, subject_person_id, detail, created_at)
       VALUES ($1::uuid, $2::uuid, 'needs-coordinator', $3::uuid, '{}'::jsonb, $4::timestamptz)`,
      [tenantId, randomUUID(), personId, now],
    );
  }
  return ok({ status, help: (await noPhoneHelp(tx, tenantId)).text });
}

/**
 * BL-009 A2/A3. The seated enrollment coordinator records the person's standing arrangement, the legs,
 * the named contact and how the person will hear of it, under the coordinator's own name. The person
 * becomes a member without any sign-in, credential or text consent. Anyone else is refused.
 */
export async function recordNoPhoneArrangement(
  tx: Tx,
  actor: AuthorizedContext,
  clock: Clock,
  input: { personId: string; legs: "both" | "outbound" | "return"; namedContact: string; contactMethod: string; startsOn: IsoDate },
): Promise<Result<{ arrangementId: string }>> {
  if (!has(actor, CAPABILITY.enrollmentCoordinator)) {
    return refuse("forbidden", "seat", "Only the enrollment coordinator can record this. A shared phone or helping someone does not grant it.");
  }
  const subject = await loadProfile(tx, input.personId);
  if (subject?.accountState !== "record") return refuse("not_found", "person", "That person is not available.");
  if (!input.namedContact.trim() || !input.contactMethod.trim()) return refuse("invalid", "contact", "Name the contact and how the person will hear of it.");
  assertIsoDate(input.startsOn);
  // Review F17: only for a person who asked for entry without a phone (BL-009 A1), who has no phone
  // that could accept for itself (BL-007 default), and who is not known to be under 18 (BL-003).
  const asked = await tx.query<{ n: number }>(
    `SELECT count(*)::int AS n FROM enrollment_entry
     WHERE tenant_id = ${TENANT} AND subject_person_id = $1::uuid AND kind = 'no-phone' AND state IN ('pending', 'needs-coordinator')`,
    [input.personId],
  );
  if ((asked[0]?.n ?? 0) === 0) return refuse("forbidden", "no-request", "This person has not asked to join without a phone.");
  const phones = await tx.query<{ n: number }>(
    `SELECT count(*)::int AS n FROM contact_point
     WHERE tenant_id = ${TENANT} AND person_id = $1::uuid AND kind = 'phone' AND state IN ('unverified', 'pending', 'verified')`,
    [input.personId],
  );
  if ((phones[0]?.n ?? 0) > 0) return refuse("forbidden", "has-phone", "A person with a phone accepts membership for themselves.");
  if (subject.birthDate && ageOn(subject.birthDate, await wardToday(tx, actor.tenantId, clock.now())) < 18) {
    return refuse("known_policy_denial", "minor", "Someone under 18 is added by a parent or guardian.");
  }
  const arrangementId = randomUUID();
  const now = clock.now().toISOString();
  await tx.query(
    `INSERT INTO no_phone_arrangement (tenant_id, arrangement_id, person_id, recorded_by, legs, named_contact, contact_method, agreement, starts_on, created_at)
     VALUES ($1::uuid, $2::uuid, $3::uuid, $4::uuid, $5, $6, $7, 'spoken-recorded', $8::date, $9::timestamptz)`,
    [actor.tenantId, arrangementId, input.personId, actor.actorId, input.legs, input.namedContact.trim(), input.contactMethod.trim(), input.startsOn, now],
  );
  await tx.query(
    `UPDATE enrollment_entry SET state = 'recorded', decided_at = $2::timestamptz
     WHERE tenant_id = ${TENANT} AND subject_person_id = $1::uuid AND kind = 'no-phone' AND state IN ('pending', 'needs-coordinator')`,
    [input.personId, now],
  );
  await tx.query(`UPDATE people_leader_item SET resolved_at = $2::timestamptz WHERE tenant_id = ${TENANT} AND subject_person_id = $1::uuid AND kind = 'needs-coordinator' AND resolved_at IS NULL`, [
    input.personId,
    now,
  ]);
  const granted = await tx.query<{ granted: boolean }>(`SELECT seats_people_grant_membership($1::uuid, 'no-phone', $2::uuid) AS granted`, [
    input.personId,
    arrangementId,
  ]);
  if (!granted[0]?.granted) throw new Error("no-phone membership basis was not accepted");
  return ok({ arrangementId });
}

/** BL-009 A2/A4. A standing arrangement shows active only once a coordinator recorded it. */
export async function arrangementActive(tx: Tx, personId: string): Promise<boolean> {
  const rows = await tx.query<{ n: number }>(`SELECT count(*)::int AS n FROM no_phone_arrangement WHERE tenant_id = ${TENANT} AND person_id = $1::uuid`, [personId]);
  return (rows[0]?.n ?? 0) > 0;
}

// ---------------------------------------------------------------------------------------------
// Reading another person's details (BL-009 A3; BL-007 A2)

/**
 * Who may read a person's details: the person, a current household member, a live parent-or-guardian,
 * a roster-reading leader, or the coordinator who recorded their arrangement. Anyone else gets general
 * guidance only. Addresses are not part of this record (pickup places are WP-04's).
 */
export async function viewPerson(tx: Tx, actor: AuthorizedContext, personId: string): Promise<Result<Pick<Profile, "personId" | "givenName" | "accountState">>> {
  const target = await loadProfile(tx, personId);
  const guidance = refuse("forbidden", "scope", "For help with someone else's rides, ask an enrollment coordinator.");
  if (!target) return guidance;
  let allowed = personId === actor.actorId || readsRoster(actor) || (await shareHousehold(tx, actor.actorId, personId)) || Boolean(await liveGuardianLink(tx, actor.actorId, personId));
  if (!allowed) {
    const recorded = await tx.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM no_phone_arrangement WHERE tenant_id = ${TENANT} AND person_id = $1::uuid AND recorded_by = $2::uuid`,
      [personId, actor.actorId],
    );
    allowed = (recorded[0]?.n ?? 0) > 0;
  }
  if (!allowed) return guidance;
  return ok({ personId: target.personId, givenName: target.givenName, accountState: target.accountState });
}

/** Re-exported for the API layer: managing a person still follows mayManage. */
export { mayManage };
