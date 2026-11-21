/**
 * Parent-or-guardian records (BL-011 A3–A6, G2; BL-003 G1; BL-002 A4).
 * A record exists per adult and child, by the adult's own attestation or a holder's addition the
 * other adult accepts. Marriage, a shared household, surname or address create none. It ends at 18,
 * judged on the date asked. Authority is evaluated on every call, so a change ends access at once.
 */
import { randomUUID } from "node:crypto";
import type { Tx } from "@seats/db";
import type { AuthorizedContext, Clock } from "@seats/shared";
import { ageOn, type IsoDate } from "./dates.ts";
import { liveGuardianLink, loadProfile } from "./records.ts";
import { ok, refuse, type Result } from "./result.ts";

export type ParentRecord = "recorded" | "missing fact" | "ended at 18";

/** What a driver or leader sees for an adult and a child on a given date (BL-002 A4, BL-011 A4). */
export async function parentRecord(tx: Tx, adultId: string, minorId: string, on: IsoDate): Promise<ParentRecord> {
  const minor = await loadProfile(tx, minorId);
  if (!minor?.birthDate) return "missing fact";
  if (!(await liveGuardianLink(tx, adultId, minorId))) return "missing fact";
  return ageOn(minor.birthDate, on) >= 18 ? "ended at 18" : "recorded";
}

/** True only while a live record exists and the child is under 18 on `on`. */
export async function isOwnChild(tx: Tx, adultId: string, minorId: string, on: IsoDate): Promise<boolean> {
  return (await parentRecord(tx, adultId, minorId, on)) === "recorded";
}

/**
 * Command-path guardian authority. An accepted link ends for commands on the date
 * the subject turns 18. A household link is not an input and cannot extend it.
 */
export async function guardianAuthorityOn(tx: Tx, adultId: string, minorId: string, on: IsoDate): Promise<boolean> {
  if (!(await liveGuardianLink(tx, adultId, minorId))) return false;
  const minor = await loadProfile(tx, minorId);
  return Boolean(minor?.birthDate && ageOn(minor.birthDate, on) < 18);
}

async function minorOn(tx: Tx, minorId: string, on: IsoDate): Promise<Result<true>> {
  const minor = await loadProfile(tx, minorId);
  if (!minor) return refuse("not_found", "minor", "That person is not in this household.");
  if (!minor.birthDate) return refuse("missing_fact", "birth-date", "Add the child's birth date first.");
  if (ageOn(minor.birthDate, on) >= 18) return refuse("known_policy_denial", "adult", "A parent or guardian record is only for someone under 18.");
  return ok(true);
}

async function adultOn(tx: Tx, adultId: string, on: IsoDate): Promise<Result<true>> {
  const adult = await loadProfile(tx, adultId);
  if (!adult) return refuse("not_found", "adult", "That person is not in this household.");
  if (!adult.birthDate || ageOn(adult.birthDate, on) < 18) {
    return refuse("known_policy_denial", "not-adult", "A parent or guardian must be 18 or older.");
  }
  return ok(true);
}

/** BL-011 A3. The adult adding a child ticks "I am this child's parent or guardian". */
export async function attestParent(tx: Tx, actor: AuthorizedContext, clock: Clock, minorId: string, on: IsoDate): Promise<Result<string>> {
  const minor = await minorOn(tx, minorId, on);
  if (!minor.ok) return minor;
  const adult = await adultOn(tx, actor.actorId, on);
  if (!adult.ok) return adult;
  if (await liveGuardianLink(tx, actor.actorId, minorId)) return refuse("invalid", "exists", "That record already exists.");
  const linkId = randomUUID();
  await tx.query(
    `INSERT INTO guardian_link
       (tenant_id, link_id, adult_id, minor_id, basis, state, proposed_by, created_at, accepted_at)
     VALUES ($1::uuid, $2::uuid, $3::uuid, $4::uuid, 'attested', 'accepted', $3::uuid, $5::timestamptz, $5::timestamptz)`,
    [actor.tenantId, linkId, actor.actorId, minorId, clock.now().toISOString()],
  );
  return ok(linkId);
}

/** BL-011 A5. Only an adult who holds the child's record may add another adult; that adult must accept. */
export async function proposeGuardian(
  tx: Tx,
  actor: AuthorizedContext,
  clock: Clock,
  input: { minorId: string; adultId: string; on: IsoDate },
): Promise<Result<string>> {
  if (!(await isOwnChild(tx, actor.actorId, input.minorId, input.on))) {
    return refuse("forbidden", "not-holder", "Only an adult who holds this child's record can add another adult.");
  }
  const adult = await adultOn(tx, input.adultId, input.on);
  if (!adult.ok) return adult;
  const existing = await tx.query<{ n: number }>(
    `SELECT count(*)::int AS n FROM guardian_link
     WHERE tenant_id = $1::uuid AND adult_id = $2::uuid AND minor_id = $3::uuid AND state IN ('proposed', 'accepted', 'disputed')`,
    [actor.tenantId, input.adultId, input.minorId],
  );
  if ((existing[0]?.n ?? 0) > 0) return refuse("invalid", "exists", "That record already exists or is waiting.");
  const linkId = randomUUID();
  await tx.query(
    `INSERT INTO guardian_link (tenant_id, link_id, adult_id, minor_id, basis, state, proposed_by, created_at)
     VALUES ($1::uuid, $2::uuid, $3::uuid, $4::uuid, 'holder-added', 'proposed', $5::uuid, $6::timestamptz)`,
    [actor.tenantId, linkId, input.adultId, input.minorId, actor.actorId, clock.now().toISOString()],
  );
  return ok(linkId);
}

interface LinkRow extends Record<string, unknown> {
  link_id: string;
  adult_id: string;
  minor_id: string;
  state: string;
}

async function loadLink(tx: Tx, linkId: string): Promise<LinkRow | null> {
  const rows = await tx.query<LinkRow>(
    `SELECT link_id::text, adult_id::text, minor_id::text, state FROM guardian_link
     WHERE tenant_id = NULLIF(current_setting('seats.tenant_id', true), '')::uuid AND link_id = $1::uuid FOR UPDATE`,
    [linkId],
  );
  return rows[0] ?? null;
}

/** The named adult accepts (or declines) a holder's addition. Nobody else can accept for them. */
export async function answerGuardianProposal(
  tx: Tx,
  actor: AuthorizedContext,
  clock: Clock,
  linkId: string,
  accept: boolean,
): Promise<Result<"accepted" | "declined">> {
  const link = await loadLink(tx, linkId);
  if (!link || link.adult_id !== actor.actorId) return refuse("not_found", "link", "That request is not available.");
  if (link.state !== "proposed") return refuse("invalid", "state", "That request is no longer open.");
  const state = accept ? "accepted" : "declined";
  await tx.query(
    `UPDATE guardian_link SET state = $2, accepted_at = CASE WHEN $2 = 'accepted' THEN $3::timestamptz ELSE NULL END
     WHERE tenant_id = NULLIF(current_setting('seats.tenant_id', true), '')::uuid AND link_id = $1::uuid`,
    [linkId, state, clock.now().toISOString()],
  );
  return ok(state);
}

/**
 * BL-011 G2. An adult may end their own record at once. Another holder of the same child disputes it
 * instead: authority stops at once and the dispute goes to the bishop seat or two super-leaders
 * (`people.guardian_links`). Past requests keep their requester because nothing else is rewritten.
 */
export async function endGuardianLink(
  tx: Tx,
  actor: AuthorizedContext,
  clock: Clock,
  linkId: string,
  on: IsoDate,
): Promise<Result<"removed" | "disputed">> {
  const link = await loadLink(tx, linkId);
  if (!link || !["accepted", "proposed"].includes(link.state)) return refuse("not_found", "link", "That record is not available.");
  const now = clock.now().toISOString();
  if (link.adult_id === actor.actorId) {
    await tx.query(
      `UPDATE guardian_link SET state = 'removed', ended_at = $2::timestamptz, ended_by = $3::uuid
       WHERE tenant_id = NULLIF(current_setting('seats.tenant_id', true), '')::uuid AND link_id = $1::uuid`,
      [linkId, now, actor.actorId],
    );
    return ok("removed");
  }
  if (await isOwnChild(tx, actor.actorId, link.minor_id, on)) {
    await tx.query(
      `UPDATE guardian_link SET state = 'disputed', ended_at = $2::timestamptz, ended_by = $3::uuid
       WHERE tenant_id = NULLIF(current_setting('seats.tenant_id', true), '')::uuid AND link_id = $1::uuid`,
      [linkId, now, actor.actorId],
    );
    await tx.query(
      `INSERT INTO people_leader_item (tenant_id, item_id, kind, subject_person_id, detail, created_at)
       VALUES ($1::uuid, $2::uuid, 'guardian-dispute', $3::uuid, jsonb_build_object('link_id', $4::text), $5::timestamptz)`,
      [actor.tenantId, randomUUID(), link.minor_id, linkId, now],
    );
    return ok("disputed");
  }
  return refuse("forbidden", "not-party", "Only the adult on this record or another holder of the child's record can change it.");
}

/** BL-005 A6. A linked guardian may turn off notices about one child without touching anything else. */
export async function setGuardianNotices(
  tx: Tx,
  actor: AuthorizedContext,
  clock: Clock,
  minorId: string,
  on: boolean,
): Promise<Result<boolean>> {
  const link = await liveGuardianLink(tx, actor.actorId, minorId);
  if (!link) return refuse("not_found", "link", "There is no record for that child.");
  await tx.query(
    `UPDATE guardian_link SET notices_on = $2
     WHERE tenant_id = NULLIF(current_setting('seats.tenant_id', true), '')::uuid AND link_id = $1::uuid`,
    [link.linkId, on],
  );
  await tx.query(
    `INSERT INTO consent_event (tenant_id, event_id, person_id, kind, recorded_by, recorded_at, detail)
     VALUES ($1::uuid, $2::uuid, $3::uuid, $4, $3::uuid, $5::timestamptz, jsonb_build_object('minor_id', $6::text))`,
    [actor.tenantId, randomUUID(), actor.actorId, on ? "guardian-notices-on" : "guardian-notices-off", clock.now().toISOString(), minorId],
  );
  return ok(on);
}
