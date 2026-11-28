/**
 * Text consent and notice recipients (BL-005 A1–A6, G1; BL-004 A1/A4; BL-010 A3/G2).
 * Consent is a fact per person and per number, with route and recorder. A notice is planned for each
 * recipient on their own consent and language; nobody without consent for their current number is
 * texted, and the plan says why. Delivery itself belongs to messaging (WP-06): this module writes
 * outbox intents only, never contacts a provider.
 */
import { randomUUID } from "node:crypto";
import type { Tx } from "@seats/db";
import {
  CAPABILITY,
  ageOn,
  assertIsoDate,
  currentHouseholdId,
  has,
  loadProfile,
  loadProfiles,
  mayManage,
  ok,
  readsRoster,
  refuse,
  type IsoDate,
  type MessageLanguage,
  type Profile,
  type Result,
  NOT_AVAILABLE,
  wardToday,
} from "@seats/people";
import type { AuthorizedContext, Clock } from "@seats/shared";

const TENANT = "NULLIF(current_setting('seats.tenant_id', true), '')::uuid";

export interface TextPhone {
  phone: string;
  verified: boolean;
}

/** The number texts for this person go to: a verified number, else the one number entered on their record. */
export async function textPhone(tx: Tx, personId: string): Promise<TextPhone | null> {
  const rows = await tx.query<{ value: string; state: string }>(
    `SELECT value, state FROM contact_point
     WHERE tenant_id = ${TENANT} AND person_id = $1::uuid AND kind = 'phone' AND state IN ('verified', 'unverified')
     ORDER BY (state = 'verified') DESC, sign_in DESC, created_at DESC
     LIMIT 1`,
    [personId],
  );
  const row = rows[0];
  return row ? { phone: row.value, verified: row.state === "verified" } : null;
}

type ConsentState = "given" | "stopped" | "disputed";

async function consentFor(tx: Tx, personId: string, phone: string): Promise<{ state: ConsentState; route: string; recordedBy: string } | null> {
  const rows = await tx.query<{ state: ConsentState; route: string; recorded_by: string }>(
    `SELECT state, route, recorded_by::text FROM text_consent WHERE tenant_id = ${TENANT} AND person_id = $1::uuid AND phone = $2`,
    [personId, phone],
  );
  const row = rows[0];
  return row ? { state: row.state, route: row.route, recordedBy: row.recorded_by } : null;
}

async function everStopped(tx: Tx, personId: string): Promise<boolean> {
  const rows = await tx.query<{ n: number }>(
    `SELECT count(*)::int AS n FROM consent_event WHERE tenant_id = ${TENANT} AND person_id = $1::uuid AND kind IN ('stop', 'dispute')`,
    [personId],
  );
  return (rows[0]?.n ?? 0) > 0;
}

async function writeConsent(
  tx: Tx,
  tenantId: string,
  clock: Clock,
  input: { personId: string; phone: string; state: ConsentState; route: string; recordedBy: string; event: string; detail?: object },
): Promise<void> {
  const now = clock.now().toISOString();
  await tx.query(
    `INSERT INTO text_consent (tenant_id, person_id, phone, state, route, recorded_by, recorded_at)
     VALUES ($1::uuid, $2::uuid, $3, $4, $5, $6::uuid, $7::timestamptz)
     ON CONFLICT (tenant_id, person_id, phone) DO UPDATE
       SET state = EXCLUDED.state, route = EXCLUDED.route, recorded_by = EXCLUDED.recorded_by, recorded_at = EXCLUDED.recorded_at`,
    [tenantId, input.personId, input.phone, input.state, input.route, input.recordedBy, now],
  );
  await tx.query(
    `INSERT INTO consent_event (tenant_id, event_id, person_id, phone, kind, recorded_by, recorded_at, detail)
     VALUES ($1::uuid, $2::uuid, $3::uuid, $4, $5, $6::uuid, $7::timestamptz, $8::jsonb)`,
    [tenantId, randomUUID(), input.personId, input.phone, input.event, input.recordedBy, now, JSON.stringify(input.detail ?? {})],
  );
}

async function outbox(tx: Tx, tenantId: string, clock: Clock, intent: string, payload: object): Promise<string> {
  const outboxId = randomUUID();
  await tx.query(
    `INSERT INTO domain_outbox (tenant_id, outbox_id, command_id, intent, payload, created_at)
     VALUES ($1::uuid, $2::uuid, $3::uuid, $4, $5::jsonb, $6::timestamptz)`,
    [tenantId, outboxId, randomUUID(), intent, JSON.stringify(payload), clock.now().toISOString()],
  );
  return outboxId;
}

/** BL-005 A2. The person's own web agreement, for their own verified number. */
export async function giveWebConsent(tx: Tx, actor: AuthorizedContext, clock: Clock): Promise<Result<{ phone: string }>> {
  const phone = await textPhone(tx, actor.actorId);
  if (!phone?.verified) return refuse("missing_fact", "phone", "Add and verify a phone number first.");
  await writeConsent(tx, actor.tenantId, clock, {
    personId: actor.actorId,
    phone: phone.phone,
    state: "given",
    route: "web",
    recordedBy: actor.actorId,
    event: "consent-web",
  });
  return ok({ phone: phone.phone });
}

export type PromptTrigger = "inbound-text" | "opened-link" | "weekly-send" | "leader-request";

/**
 * BL-005 A3 (audit X19), R2#18. A consent prompt goes only in reply to the person's own text or link.
 * A weekly run or a leader can never cause a cold consent text.
 */
export async function requestConsentPrompt(
  tx: Tx,
  tenantId: string,
  clock: Clock,
  input: { personId: string; phone: string; trigger: PromptTrigger },
): Promise<Result<{ outboxId: string }>> {
  if (input.trigger !== "inbound-text" && input.trigger !== "opened-link") {
    return refuse("known_policy_denial", "cold-consent", "A consent text is sent only in reply to the person's own text or link.");
  }
  const current = await consentFor(tx, input.personId, input.phone);
  if (current?.state === "stopped") return refuse("known_policy_denial", "stopped", "This number has opted out.");
  const outboxId = await outbox(tx, tenantId, clock, "consent.prompt", {
    person_id: input.personId,
    phone: input.phone,
    trigger: input.trigger,
  });
  return ok({ outboxId });
}

/** BL-005 A3. A YES to that person's own prompt records their consent for that number, and nobody else's. */
export async function recordReplyYes(
  tx: Tx,
  tenantId: string,
  clock: Clock,
  input: { personId: string; phone: string },
): Promise<Result<"given">> {
  const prompts = await tx.query<{ n: number }>(
    `SELECT count(*)::int AS n FROM domain_outbox
     WHERE tenant_id = ${TENANT} AND intent = 'consent.prompt'
       AND payload->>'person_id' = $1 AND payload->>'phone' = $2`,
    [input.personId, input.phone],
  );
  if ((prompts[0]?.n ?? 0) === 0) return refuse("known_policy_denial", "no-prompt", "There is no consent question for this person on this number.");
  await writeConsent(tx, tenantId, clock, {
    personId: input.personId,
    phone: input.phone,
    state: "given",
    route: "reply-yes",
    recordedBy: input.personId,
    event: "consent-reply-yes",
  });
  return ok("given");
}

const VERBAL_RECORDERS = [CAPABILITY.superLeader, CAPABILITY.bishop, CAPABILITY.enrollmentCoordinator];

/**
 * BL-005 G1 (proposed guard, working default). A leader records a verbal OK against a number. The first
 * text is the opt-out notice alone, naming who recorded it. Refused for anyone who has texted STOP or
 * disputed. An assignment-edit seat cannot record consent (BL-007 A3).
 */
export async function recordVerbalOk(
  tx: Tx,
  actor: AuthorizedContext,
  clock: Clock,
  input: { personId: string; phone: string },
): Promise<Result<{ outboxId: string }>> {
  if (!VERBAL_RECORDERS.some((capability) => has(actor, capability))) {
    return refuse("forbidden", "seat", "Your seat cannot record consent. Ask an enrollment coordinator.");
  }
  const subject = await loadProfile(tx, input.personId);
  if (!subject) return refuse("not_found", "person", "That person is not available.");
  // Review F4: the OK is recorded against a number already on this person's record, never a typed one.
  const onRecord = await tx.query<{ n: number }>(
    `SELECT count(*)::int AS n FROM contact_point
     WHERE tenant_id = ${TENANT} AND person_id = $1::uuid AND kind = 'phone' AND value = $2 AND state IN ('verified', 'unverified')`,
    [input.personId, input.phone],
  );
  if ((onRecord[0]?.n ?? 0) === 0) {
    return refuse("invalid", "number", `That number is not on ${subject.givenName}'s record. Correct the record first.`);
  }
  // Working default: nobody under 14 is texted (BL-003 A6 gives them no account); a teen's own consent
  // is enough (BL-005 annotation default). An unknown age is not refused here.
  const age = subject.birthDate ? ageOn(subject.birthDate, clock.now().toISOString().slice(0, 10)) : null;
  if (age !== null && age < 14) return refuse("known_policy_denial", "under-14", "Seats does not text anyone under 14.");
  if (await everStopped(tx, input.personId)) {
    return refuse("known_policy_denial", "stopped", `${subject.givenName} has opted out. A verbal OK cannot be recorded.`);
  }
  await writeConsent(tx, actor.tenantId, clock, {
    personId: input.personId,
    phone: input.phone,
    state: "given",
    route: "verbal",
    recordedBy: actor.actorId,
    event: "consent-verbal",
  });
  const outboxId = await outbox(tx, actor.tenantId, clock, "consent.opt-out-notice", {
    person_id: input.personId,
    phone: input.phone,
    recorded_by: actor.actorId,
  });
  return ok({ outboxId });
}

/** BL-005 G1. The person sees who recorded a verbal OK. */
export async function consentRecordFor(tx: Tx, actor: AuthorizedContext): Promise<Array<{ phone: string; state: ConsentState; route: string; recordedBy: string }>> {
  const rows = await tx.query<{ phone: string; state: ConsentState; route: string; recorded_by: string }>(
    `SELECT phone, state, route, recorded_by::text FROM text_consent WHERE tenant_id = ${TENANT} AND person_id = $1::uuid ORDER BY phone`,
    [actor.actorId],
  );
  return rows.map((row) => ({ phone: row.phone, state: row.state, route: row.route, recordedBy: row.recorded_by }));
}

/** BL-005 G1. Disputing a recorded verbal OK stops texts to every number it covered. */
export async function disputeVerbalOk(tx: Tx, actor: AuthorizedContext, clock: Clock): Promise<Result<number>> {
  const rows = await tx.query<{ phone: string }>(
    `SELECT phone FROM text_consent WHERE tenant_id = ${TENANT} AND person_id = $1::uuid AND route = 'verbal' AND state = 'given'`,
    [actor.actorId],
  );
  for (const row of rows) {
    await writeConsent(tx, actor.tenantId, clock, {
      personId: actor.actorId,
      phone: row.phone,
      state: "disputed",
      route: "dispute",
      recordedBy: actor.actorId,
      event: "dispute",
    });
  }
  return ok(rows.length);
}

/** BL-005 A4. STOP silences this person on this number and nobody else. Assignments are untouched. */
export async function recordStop(tx: Tx, tenantId: string, clock: Clock, input: { personId: string; phone: string }): Promise<Result<"stopped">> {
  await writeConsent(tx, tenantId, clock, {
    personId: input.personId,
    phone: input.phone,
    state: "stopped",
    route: "stop",
    recordedBy: input.personId,
    event: "stop",
  });
  return ok("stopped");
}

/** BL-005 A1. Either adult may mute household notices without muting their own. */
export async function setHouseholdNotices(tx: Tx, actor: AuthorizedContext, clock: Clock, on: boolean): Promise<Result<boolean>> {
  await tx.query(`UPDATE people_profile SET household_notices = $2 WHERE tenant_id = ${TENANT} AND person_id = $1::uuid`, [actor.actorId, on]);
  await tx.query(
    `INSERT INTO consent_event (tenant_id, event_id, person_id, kind, recorded_by, recorded_at)
     VALUES ($1::uuid, $2::uuid, $3::uuid, $4, $3::uuid, $5::timestamptz)`,
    [actor.tenantId, randomUUID(), actor.actorId, on ? "household-notices-on" : "household-notices-off", clock.now().toISOString()],
  );
  return ok(on);
}

/**
 * BL-005 A5. Correcting a record's wrongly entered number. The old number is set aside, the misdelivery
 * is logged and never re-sent; texts to the new number wait for consent confirmed for it.
 */
export async function correctRecordNumber(
  tx: Tx,
  actor: AuthorizedContext,
  clock: Clock,
  input: { personId: string; phone: string; misdelivered: boolean },
): Promise<Result<{ previous: string | null }>> {
  const target = await loadProfile(tx, input.personId, true);
  if (!target || target.accountState === "claimed" || !(await mayManage(tx, actor, target, await wardToday(tx, actor.tenantId, clock.now())))) {
    return refuse("not_found", "person", NOT_AVAILABLE);
  }
  const previous = await textPhone(tx, input.personId);
  const now = clock.now().toISOString();
  await tx.query(
    `UPDATE contact_point SET state = 'abandoned'
     WHERE tenant_id = ${TENANT} AND person_id = $1::uuid AND kind = 'phone' AND state = 'unverified'`,
    [input.personId],
  );
  // Same rule as adding a person: only an adult's record number may later be claimed (decisions.T2-005).
  const claimable = target.birthDate !== null && ageOn(target.birthDate, now.slice(0, 10)) >= 18;
  await tx.query(
    `INSERT INTO contact_point (tenant_id, contact_id, person_id, kind, value, state, sign_in, added_by, created_at)
     VALUES ($1::uuid, $2::uuid, $3::uuid, 'phone', $4, 'unverified', $7, $5::uuid, $6::timestamptz)`,
    [actor.tenantId, randomUUID(), input.personId, input.phone, actor.actorId, now, claimable],
  );
  if (previous && input.misdelivered) {
    await tx.query(
      `INSERT INTO consent_event (tenant_id, event_id, person_id, phone, kind, recorded_by, recorded_at, detail)
       VALUES ($1::uuid, $2::uuid, $3::uuid, $4, 'misdelivery-logged', $5::uuid, $6::timestamptz, '{"resend": false}'::jsonb)`,
      [actor.tenantId, randomUUID(), input.personId, previous.phone, actor.actorId, now],
    );
  }
  return ok({ previous: previous?.phone ?? null });
}

export type RecipientStatus =
  | "receiving"
  | "consent absent"
  | "opted out"
  | "consent disputed"
  | "language needed"
  | "household notices muted"
  | "guardian notice off"
  | "missing fact";

export interface PlannedRecipient {
  personId: string;
  name: string;
  channel: "own" | "household" | "guardian";
  about: string;
  status: RecipientStatus;
  phone: string | null;
  language: MessageLanguage | null;
}

async function textStatus(tx: Tx, profile: Profile): Promise<{ status: RecipientStatus; phone: string | null }> {
  const phone = await textPhone(tx, profile.personId);
  const consent = phone ? await consentFor(tx, profile.personId, phone.phone) : null;
  return noticeTextStatus(profile, {phone: phone?.phone ?? null, consent: consent?.state ?? "absent"});
}

export type NoticeProfileFacts = Readonly<Pick<Profile,
 "personId" | "givenName" | "birthDate" | "accountState" | "messageLanguage" | "householdNotices">>;
export interface NoticeTextFacts {readonly personId: string; readonly phone: string | null; readonly consent: TextConsentState}
export interface NoticeSubjectFacts {
 readonly personId: string;
 readonly guardians: readonly {readonly adultId: string; readonly noticesOn: boolean}[];
 readonly householdMembers: readonly {readonly personId: string;
  /** Null is allowed only when the age/channel rule does not need this fact. */
  readonly guardianHistory: {readonly accepted: boolean; readonly pastAcceptance: boolean} | null}[];
}
export type NoticeRecipientScope = {readonly kind: "all"} | {readonly kind: "selected-recipient"; readonly personId: string};
/** DATA only, never a lease, current-purpose grant or complete directory by implication.
 * A selected-recipient projection must contain every requested subject profile
 * and its scoped relationships; missing required facts return null, not []. */
export interface NoticePlanningFacts {
 readonly on: IsoDate; readonly riderIds: readonly string[]; readonly scope: NoticeRecipientScope;
 readonly profiles: readonly NoticeProfileFacts[]; readonly subjects: readonly NoticeSubjectFacts[];
 readonly texts: readonly NoticeTextFacts[];
}
function noticeTextStatus(profile: Pick<NoticeProfileFacts, "messageLanguage">,
 text: Pick<NoticeTextFacts, "phone" | "consent">): {status: RecipientStatus; phone: string | null} {
 if (text.phone === null || text.consent === "absent") return {status: "consent absent", phone: text.phone};
 if (text.consent === "stopped") return {status: "opted out", phone: text.phone};
 if (text.consent === "disputed") return {status: "consent disputed", phone: text.phone};
 if (!profile.messageLanguage) return {status: "language needed", phone: text.phone};
 return {status: "receiving", phone: text.phone};
}
interface NoticeCandidate {profile: NoticeProfileFacts; channel: PlannedRecipient["channel"]; about: string; gate: RecipientStatus | null}
/** One canonical own/guardian/household algorithm, shared by both data and SQL entrypoints. */
function noticeCandidates(facts: NoticePlanningFacts): NoticeCandidate[] | null {
 if (!facts || !Array.isArray(facts.riderIds) || !Array.isArray(facts.profiles) || !Array.isArray(facts.subjects)
  || !facts.scope || !["all", "selected-recipient"].includes(facts.scope.kind)) return null;
 try { assertIsoDate(facts.on); } catch { return null; }
 const selected = facts.scope.kind === "selected-recipient" ? facts.scope.personId : null;
 if (selected !== null && (typeof selected !== "string" || !selected)) return null;
 const profiles = new Map<string, NoticeProfileFacts>(), subjects = new Map<string, NoticeSubjectFacts>();
 for (const p of facts.profiles) {
  if (!p || typeof p.personId !== "string" || !p.personId || profiles.has(p.personId) || typeof p.givenName !== "string"
   || !["record", "claimed", "merged"].includes(p.accountState) || typeof p.householdNotices !== "boolean"
   || (p.messageLanguage !== null && !["en", "es", "pt-BR"].includes(p.messageLanguage))) return null;
  try { if (p.birthDate !== null) assertIsoDate(p.birthDate); } catch { return null; }
  profiles.set(p.personId, p);
 }
 if (selected !== null && !profiles.has(selected)) return null;
 for (const s of facts.subjects) {
  if (!s || typeof s.personId !== "string" || subjects.has(s.personId) || !Array.isArray(s.guardians)
   || !Array.isArray(s.householdMembers)
   || s.guardians.some((g: NoticeSubjectFacts["guardians"][number]) => !g || typeof g.adultId !== "string" || typeof g.noticesOn !== "boolean")
   || s.householdMembers.some((m: NoticeSubjectFacts["householdMembers"][number]) => !m || typeof m.personId !== "string" || (m.guardianHistory !== null
    && (!m.guardianHistory || typeof m.guardianHistory.accepted !== "boolean" || typeof m.guardianHistory.pastAcceptance !== "boolean")))
   || new Set(s.guardians.map((g: NoticeSubjectFacts["guardians"][number]) => g.adultId)).size !== s.guardians.length
   || new Set(s.householdMembers.map((m: NoticeSubjectFacts["householdMembers"][number]) => m.personId)).size !== s.householdMembers.length) return null;
  subjects.set(s.personId, s);
 }
 const planned = new Map<string, NoticeCandidate>();
 const add = (profile: NoticeProfileFacts, channel: PlannedRecipient["channel"], about: string, gate: RecipientStatus | null) => {
  if (selected !== null && profile.personId !== selected) return;
  const key = `${profile.personId}:${about}`;
  if (!planned.has(key)) planned.set(key, {profile, channel, about, gate});
 };
 for (const riderId of facts.riderIds) {
  if (typeof riderId !== "string" || !riderId) return null;
  const rider = profiles.get(riderId);
  if (selected !== null && (!rider || !subjects.has(riderId))) return null;
  if (!rider) continue;
  const age = rider.birthDate ? ageOn(rider.birthDate, facts.on) : null;
  if (rider.accountState === "claimed" && (age === null || age >= 14)) add(rider, "own", riderId, null);
 }
 for (const riderId of facts.riderIds) {
  const rider = profiles.get(riderId); if (!rider) continue;
  const subject = subjects.get(riderId); if (!subject) return null;
  const age = rider.birthDate ? ageOn(rider.birthDate, facts.on) : null, minor = age !== null && age < 18;
  if (minor) for (const guardian of subject.guardians) {
   if (selected !== null && guardian.adultId !== selected) continue;
   const profile = profiles.get(guardian.adultId);
   if (!profile) { if (selected !== null) return null; continue; }
   // An accepted link does not preserve adult status after the current DOB is corrected.
   const guardianAge = profile.birthDate ? ageOn(profile.birthDate, facts.on) : null;
   if (guardianAge === null || guardianAge < 18) continue;
   add(profile, "guardian", riderId, guardian.noticesOn ? null : "guardian notice off");
  }
  for (const member of subject.householdMembers) {
   if (selected !== null && member.personId !== selected) continue;
   const profile = profiles.get(member.personId);
   if (!profile || member.personId === riderId) continue;
   const memberAge = profile.birthDate ? ageOn(profile.birthDate, facts.on) : null;
   if (memberAge === null || memberAge < 18) continue;
   if (!minor) {
    if (!member.guardianHistory) return null;
    if (member.guardianHistory.accepted || (age !== null && age >= 18 && member.guardianHistory.pastAcceptance)) continue;
   }
   add(profile, "household", riderId, profile.householdNotices ? null : "household notices muted");
  }
 }
 return [...planned.values()];
}
/** Pure synchronous calculation. It has no Tx, SQL, auth or provider callback.
 * The caller owns actual lease/source/recipient scope and final reauthorization. */
export function planNoticesFromFacts(facts: NoticePlanningFacts): PlannedRecipient[] | null {
 const candidates = noticeCandidates(facts); if (!candidates || !Array.isArray(facts.texts)) return null;
 const texts = new Map<string, NoticeTextFacts>();
 for (const text of facts.texts) {
  if (!text || typeof text.personId !== "string" || texts.has(text.personId)
   || (text.phone !== null && typeof text.phone !== "string") || !["given", "stopped", "disputed", "absent"].includes(text.consent)) return null;
  texts.set(text.personId, text);
 }
 const result: PlannedRecipient[] = [];
 for (const c of candidates) {
  const text = texts.get(c.profile.personId); if (!text) return null;
  const status = noticeTextStatus(c.profile, text);
  result.push({personId: c.profile.personId, name: c.profile.givenName, channel: c.channel, about: c.about,
   status: c.gate ?? status.status, phone: status.phone, language: c.profile.messageLanguage});
 }
 return result;
}

// ---------------------------------------------------------------------------------------------
// Read interface for other packages (added on request during integration). Each runs in the caller's
// transaction with the foundation context set to the ward; another ward's people are invisible (RLS),
// so they read as absent. No table is exposed: other packages call these instead of querying WP-02.

export type TextConsentState = ConsentState | "absent";

/** (c) The text consent fact for one person on one number in the context ward. */
export async function textConsentFor(tx: Tx, personId: string, phone: string): Promise<TextConsentState> {
  return (await consentFor(tx, personId, phone))?.state ?? "absent";
}

/**
 * (c) Whether a text to this person would go out now, and to which number: the same status the
 * assignment notice plan and the leader roster use ("receiving" only with consent on that number and a
 * message language). An unknown or other-ward person reads as "consent absent" with no phone.
 */
export async function recipientStatus(tx: Tx, personId: string): Promise<{ status: RecipientStatus; phone: string | null }> {
  const profile = (await loadProfiles(tx, [personId])).get(personId);
  if (!profile) return { status: "consent absent", phone: null };
  return textStatus(tx, profile);
}

export interface UsableContact {
  phone: string;
  /** Proven by the person (a sign-in or a reply), not only entered by someone else. */
  verified: boolean;
  /** The person signs in with it. False for a texting-only number. */
  signIn: boolean;
  /** Another person in this ward has the same live number (a shared phone, BL-004 A4); texts must name whom they are for. */
  shared: boolean;
}

/**
 * (d) The person's live phone in the context ward, or null. Retired (old or recycled), abandoned and
 * pending numbers never count. A number that is someone else's verified sign-in number is that other
 * person's, so it is reported as shared and not as this person's sign-in.
 */
export async function usableContact(tx: Tx, personId: string): Promise<UsableContact | null> {
  const found = await textPhone(tx, personId);
  if (!found) return null;
  const rows = await tx.query<{ sign_in: boolean; shared: boolean }>(
    `SELECT c.sign_in,
            EXISTS (SELECT 1 FROM contact_point o WHERE o.tenant_id = c.tenant_id AND o.kind = 'phone' AND o.value = c.value
                      AND o.person_id <> c.person_id AND o.state IN ('verified', 'unverified')) AS shared
     FROM contact_point c
     WHERE c.tenant_id = ${TENANT} AND c.person_id = $1::uuid AND c.kind = 'phone' AND c.value = $2 AND c.state IN ('verified', 'unverified')
     ORDER BY (c.state = 'verified') DESC, c.sign_in DESC LIMIT 1`,
    [personId, found.phone],
  );
  const row = rows[0];
  return { phone: found.phone, verified: found.verified, signIn: row?.sign_in === true && found.verified, shared: row?.shared === true };
}

/**
 * Who would receive an assignment notice about these riders on `on`, and why anyone would not.
 * Riders 14 or older get their own; adults in a rider's household get the household notice unless they
 * muted it; a linked guardian of a minor gets it unless they turned that child's notices off.
 * Each (recipient, rider) pair appears once, decided by its first channel: own, then guardian, then
 * household, so a guardian who turned off one child's notices is not reached through the household.
 */
export async function planNotices(tx: Tx, riderIds: readonly string[], on: IsoDate): Promise<PlannedRecipient[]> {
  const riders = await loadProfiles(tx, riderIds), profiles = new Map<string, NoticeProfileFacts>();
  const remember = (loaded: ReadonlyMap<string, Profile>) => {
    for (const [id, p] of loaded) if (!profiles.has(id)) profiles.set(id, {
      personId: p.personId, givenName: p.givenName, birthDate: p.birthDate, accountState: p.accountState,
      messageLanguage: p.messageLanguage, householdNotices: p.householdNotices,
    });
  };
  remember(riders);
  const subjects: NoticeSubjectFacts[] = [];
  for (const riderId of [...new Set(riderIds)]) {
    const rider = riders.get(riderId); if (!rider) continue;
    const riderAge = rider.birthDate ? ageOn(rider.birthDate, on) : null;
    const minor = riderAge !== null && riderAge < 18;
    const guardians = minor ? await tx.query<{adult_id: string; notices_on: boolean}>(
      `SELECT adult_id::text, notices_on FROM guardian_link WHERE tenant_id = ${TENANT} AND minor_id = $1::uuid AND state = 'accepted'`, [riderId]) : [];
    remember(await loadProfiles(tx, guardians.map(g => g.adult_id)));
    const householdId = await currentHouseholdId(tx, riderId);
    const members = householdId ? await tx.query<{person_id: string}>(
      `SELECT person_id::text FROM household_member WHERE tenant_id = ${TENANT} AND household_id = $1::uuid AND left_on IS NULL`, [householdId]) : [];
    remember(await loadProfiles(tx, members.map(m => m.person_id)));
    const householdMembers: NoticeSubjectFacts["householdMembers"][number][] = [];
    for (const member of members) {
      const profile = profiles.get(member.person_id);
      const age = profile?.birthDate ? ageOn(profile.birthDate, on) : null;
      const guardianHistory = !minor && member.person_id !== riderId && age !== null && age >= 18
        ? await noticeGuardianHistory(tx, member.person_id, riderId) : null;
      householdMembers.push({personId: member.person_id, guardianHistory});
    }
    subjects.push({personId: riderId, guardians: guardians.map(g => ({adultId: g.adult_id, noticesOn: g.notices_on})), householdMembers});
  }
  const facts: NoticePlanningFacts = {on, riderIds, scope: {kind: "all"}, profiles: [...profiles.values()], subjects, texts: []};
  const candidates = noticeCandidates(facts);
  if (!candidates) throw new Error("Current notice facts unavailable.");
  const texts: NoticeTextFacts[] = [];
  // Collect the canonical selected number and its exact consent once per person;
  // the same pure planner decides every recipient/about channel and status.
  for (const personId of new Set(candidates.map(c => c.profile.personId))) {
    const phone = await textPhone(tx, personId), consent = phone ? await consentFor(tx, personId, phone.phone) : null;
    texts.push({personId, phone: phone?.phone ?? null, consent: consent?.state ?? "absent"});
  }
  const plan = planNoticesFromFacts({...facts, texts});
  if (!plan) throw new Error("Current notice facts unavailable.");
  return plan;
}

// Raw current/history facts, not a second consent/age/channel algorithm.
async function noticeGuardianHistory(tx: Tx, adultId: string, riderId: string): Promise<{accepted: boolean; pastAcceptance: boolean}> {
  const rows = await tx.query<{state: string; accepted_once: boolean}>(
    `SELECT state, (accepted_at IS NOT NULL) AS accepted_once FROM guardian_link
     WHERE tenant_id = ${TENANT} AND adult_id = $1::uuid AND minor_id = $2::uuid
       AND state IN ('accepted', 'removed', 'disputed')`, [adultId, riderId]);
  if (rows.some(r => !["accepted", "removed", "disputed"].includes(r.state) || typeof r.accepted_once !== "boolean"))
    throw new Error("Current guardian history unavailable.");
  return {accepted: rows.some(r => r.state === "accepted"),
    pastAcceptance: rows.some(r => (r.state === "removed" || r.state === "disputed") && r.accepted_once)};
}

/** BL-005 A2/A4. What the requesting adult reads for the others in the plan. */
export function householdLine(recipient: PlannedRecipient): string | null {
  switch (recipient.status) {
    case "receiving":
      return null;
    case "consent absent":
      return `${recipient.name} will not get texts until they agree.`;
    case "opted out":
      return `${recipient.name} opted out of texts.`;
    case "consent disputed":
      return `${recipient.name} disputed a recorded agreement; texts are stopped.`;
    case "language needed":
      return `${recipient.name} has not picked a message language yet.`;
    case "household notices muted":
      return `${recipient.name} muted household notices.`;
    case "guardian notice off":
      return `${recipient.name} turned off notices about this child.`;
    case "missing fact":
      return `${recipient.name}: missing fact.`;
  }
}

/**
 * One intent per receiving recipient for one commitment, naming its recipient and the riders it may
 * mention (BL-004 A4, BL-010 G2). Nothing is written for anyone who is not receiving. The language is
 * deliberately not frozen here: the sender reads the recipient's message language when it renders the
 * text, so a change before sending keeps one commitment (BL-010 G1).
 */
export async function enqueueAssignmentNotices(
  tx: Tx,
  tenantId: string,
  clock: Clock,
  commitmentId: string,
  plan: readonly PlannedRecipient[],
): Promise<string[]> {
  const byRecipient = new Map<string, { recipient: PlannedRecipient; about: string[] }>();
  for (const entry of plan) {
    if (entry.status !== "receiving" || !entry.phone || !entry.language) continue;
    const found = byRecipient.get(entry.personId);
    if (found) found.about.push(entry.about);
    else byRecipient.set(entry.personId, { recipient: entry, about: [entry.about] });
  }
  const ids: string[] = [];
  for (const { recipient, about } of byRecipient.values()) {
    ids.push(
      await outbox(tx, tenantId, clock, "notice.assignment", {
        commitment_id: commitmentId,
        recipient_person_id: recipient.personId,
        recipient_name: recipient.name,
        phone: recipient.phone,
        about,
      }),
    );
  }
  return ids;
}

/** BL-005 A2/A4. A leader's roster column: consent facts, never "delivered". */
export async function consentRoster(
  tx: Tx,
  actor: AuthorizedContext,
  personIds: readonly string[],
): Promise<Result<Array<{ personId: string; name: string; status: RecipientStatus }>>> {
  if (!readsRoster(actor)) return refuse("forbidden", "roster", "Your seat does not include the roster.");
  const profiles = await loadProfiles(tx, personIds);
  const rows: Array<{ personId: string; name: string; status: RecipientStatus }> = [];
  for (const personId of personIds) {
    const profile = profiles.get(personId);
    if (!profile) continue;
    rows.push({ personId, name: profile.givenName, status: (await textStatus(tx, profile)).status });
  }
  return ok(rows);
}

/** BL-010 G1/G2. The language a text is rendered in, read when it is rendered. Null: texts stay off. */
export async function renderLanguage(tx: Tx, personId: string): Promise<MessageLanguage | null> {
  return (await loadProfile(tx, personId))?.messageLanguage ?? null;
}

/** BL-005 A6. The roster line for a guardian who turned notices off about one child. */
export async function guardianNoticeLine(tx: Tx, adultId: string, minorId: string): Promise<"guardian notice off" | "guardian notice on" | null> {
  const rows = await tx.query<{ notices_on: boolean }>(
    `SELECT notices_on FROM guardian_link WHERE tenant_id = ${TENANT} AND adult_id = $1::uuid AND minor_id = $2::uuid AND state = 'accepted'`,
    [adultId, minorId],
  );
  const row = rows[0];
  if (!row) return null;
  return row.notices_on ? "guardian notice on" : "guardian notice off";
}
