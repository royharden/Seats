/**
 * Duplicate people: a record another adult entered and the person's own account (BL-002 A2, G2;
 * BL-003 A5). Both are asked; nothing merges until the person accepts and the record's holder or a
 * leader confirms. A merge never replaces the account's sign-in or consent and never copies the
 * record's consent. Either party or a leader can undo within 30 days (working default); history rows
 * keep the identity they were written under, so attribution stays per person.
 */
import { randomUUID } from "node:crypto";
import type { Tx } from "@seats/db";
import type { AuthorizedContext, Clock } from "@seats/shared";
import type { IsoDate } from "./dates.ts";
import { CAPABILITY, currentHouseholdId, has, householdAdults, loadProfile } from "./records.ts";
import { ok, refuse, type Result } from "./result.ts";

const TENANT = "NULLIF(current_setting('seats.tenant_id', true), '')::uuid";
/** Source annotation default for BL-002: 30 days, either adult or a leader. Not a Roy decision. */
export const UNDO_DAYS = 30;
const LINK_LEADERS = [CAPABILITY.superLeader, CAPABILITY.enrollmentCoordinator];

function isLinkLeader(actor: AuthorizedContext): boolean {
  return LINK_LEADERS.some((capability) => has(actor, capability));
}

async function notice(tx: Tx, tenantId: string, personId: string, kind: string, linkId: string, now: string): Promise<void> {
  await tx.query(
    `INSERT INTO account_notice (tenant_id, notice_id, person_id, kind, detail, created_at)
     VALUES ($1::uuid, $2::uuid, $3::uuid, $4, jsonb_build_object('link_id', $5::text), $6::timestamptz)`,
    [tenantId, randomUUID(), personId, kind, linkId, now],
  );
}

async function recordHolders(tx: Tx, recordId: string, on: IsoDate): Promise<string[]> {
  const householdId = await currentHouseholdId(tx, recordId);
  const adults = householdId ? await householdAdults(tx, householdId, on) : [];
  const guardians = await tx.query<{ adult_id: string }>(
    `SELECT adult_id::text FROM guardian_link WHERE tenant_id = ${TENANT} AND minor_id = $1::uuid AND state = 'accepted'`,
    [recordId],
  );
  return [...new Set([...adults, ...guardians.map((row) => row.adult_id)])].filter((id) => id !== recordId);
}

async function createLink(tx: Tx, tenantId: string, recordId: string, accountId: string, clock: Clock, on: IsoDate): Promise<string> {
  const existing = await tx.query<{ link_id: string }>(
    `SELECT link_id::text FROM identity_link WHERE tenant_id = ${TENANT} AND record_person_id = $1::uuid AND account_person_id = $2::uuid
       AND state IN ('proposed', 'subject-accepted')`,
    [recordId, accountId],
  );
  if (existing[0]) return existing[0].link_id;
  const linkId = randomUUID();
  const now = clock.now().toISOString();
  await tx.query(
    `INSERT INTO identity_link (tenant_id, link_id, record_person_id, account_person_id, state, proposed_at)
     VALUES ($1::uuid, $2::uuid, $3::uuid, $4::uuid, 'proposed', $5::timestamptz)`,
    [tenantId, linkId, recordId, accountId, now],
  );
  await notice(tx, tenantId, accountId, "link-candidate", linkId, now);
  for (const holder of await recordHolders(tx, recordId, on)) await notice(tx, tenantId, holder, "link-candidate", linkId, now);
  return linkId;
}

/**
 * BL-007 A4. A suspected match found while someone proves who they are becomes a link candidate for
 * both sides; it stays unresolved and merges nobody until the person accepts and a holder confirms.
 */
export async function recordLinkCandidate(tx: Tx, tenantId: string, clock: Clock, recordId: string, accountId: string, on: IsoDate): Promise<string> {
  return createLink(tx, tenantId, recordId, accountId, clock, on);
}

/**
 * BL-003 A5, BL-002 A2. After a person's own sign-up, unclaimed records in the same community with the
 * same first name and birth date become link candidates for both sides. Nothing is merged or texted.
 */
export async function detectDuplicates(tx: Tx, tenantId: string, clock: Clock, accountId: string, on: IsoDate): Promise<string[]> {
  const account = await loadProfile(tx, accountId);
  if (!account?.birthDate) return [];
  const records = await tx.query<{ person_id: string }>(
    `SELECT person_id::text FROM people_profile
     WHERE tenant_id = ${TENANT} AND account_state = 'record' AND person_id <> $1::uuid
       AND lower(given_name) = lower($2) AND birth_date = $3::date`,
    [accountId, account.givenName, account.birthDate],
  );
  const links: string[] = [];
  for (const record of records) links.push(await createLink(tx, tenantId, record.person_id, accountId, clock, on));
  return links;
}

/** BL-002 A2. A holder of the record or a leader flags a duplicate they found. */
export async function proposeIdentityLink(
  tx: Tx,
  actor: AuthorizedContext,
  clock: Clock,
  input: { recordId: string; accountId: string; on: IsoDate },
): Promise<Result<string>> {
  const record = await loadProfile(tx, input.recordId);
  const account = await loadProfile(tx, input.accountId);
  if (record?.accountState !== "record" || account?.accountState !== "claimed") return refuse("invalid", "pair", "Those two cannot be linked.");
  if (!isLinkLeader(actor) && !(await recordHolders(tx, input.recordId, input.on)).includes(actor.actorId)) {
    return refuse("forbidden", "holder", "Only the record's household or a leader can suggest this.");
  }
  return ok(await createLink(tx, actor.tenantId, input.recordId, input.accountId, clock, input.on));
}

interface LinkRow extends Record<string, unknown> {
  link_id: string;
  record_person_id: string;
  account_person_id: string;
  state: string;
  confirmed_by: string | null;
  merged_at: Date | null;
  moved: {
    households?: Array<{ household_id: string; record_left: boolean }>;
    guardian_links?: string[];
    contacts?: Array<{ contact_id: string; state: string }>;
  };
}

async function loadLink(tx: Tx, linkId: string): Promise<LinkRow | null> {
  const rows = await tx.query<LinkRow>(
    `SELECT link_id::text, record_person_id::text, account_person_id::text, state, confirmed_by::text, merged_at, moved
     FROM identity_link WHERE tenant_id = ${TENANT} AND link_id = $1::uuid FOR UPDATE`,
    [linkId],
  );
  return rows[0] ?? null;
}

/** The person themselves accepts or declines. Nobody else can accept for them. */
export async function answerIdentityLink(tx: Tx, actor: AuthorizedContext, clock: Clock, linkId: string, accept: boolean): Promise<Result<string>> {
  const link = await loadLink(tx, linkId);
  if (!link || link.account_person_id !== actor.actorId || link.state !== "proposed") return refuse("not_found", "link", "That request is not available.");
  const state = accept ? "subject-accepted" : "declined";
  await tx.query(
    `UPDATE identity_link SET state = $2, subject_accepted_at = CASE WHEN $2 = 'subject-accepted' THEN $3::timestamptz END
     WHERE tenant_id = ${TENANT} AND link_id = $1::uuid`,
    [linkId, state, clock.now().toISOString()],
  );
  return ok(state);
}

/**
 * The record's holder or a leader confirms after the person accepted; the record merges into the
 * account. The account joins the record's household (if it has none of its own), parent records about
 * the record move to the account, the record's unconfirmed numbers are set aside, and its consent is
 * left behind uncopied.
 */
export async function confirmIdentityLink(
  tx: Tx,
  actor: AuthorizedContext,
  clock: Clock,
  linkId: string,
  on: IsoDate,
): Promise<Result<"merged">> {
  const link = await loadLink(tx, linkId);
  if (!link) return refuse("not_found", "link", "That request is not available.");
  if (!isLinkLeader(actor) && !(await recordHolders(tx, link.record_person_id, on)).includes(actor.actorId)) {
    return refuse("forbidden", "holder", "Only the record's household or a leader can confirm this.");
  }
  if (actor.actorId === link.account_person_id) return refuse("forbidden", "self", "Someone else must confirm.");
  if (link.state !== "subject-accepted") return refuse("invalid", "waiting", "Waiting for the person to accept.");
  const recordHousehold = await currentHouseholdId(tx, link.record_person_id);
  const accountHousehold = await currentHouseholdId(tx, link.account_person_id);
  if (recordHousehold && accountHousehold && recordHousehold !== accountHousehold) {
    return refuse("invalid", "household", "The person is in another household. Link the households first.");
  }
  const moved: LinkRow["moved"] = { households: [], guardian_links: [], contacts: [] };
  if (recordHousehold) {
    await tx.query(`UPDATE household_member SET left_on = $3::date WHERE tenant_id = ${TENANT} AND household_id = $1::uuid AND person_id = $2::uuid`, [
      recordHousehold,
      link.record_person_id,
      on,
    ]);
    const joined = !accountHousehold;
    if (joined) {
      await tx.query(
        `INSERT INTO household_member (tenant_id, household_id, person_id, joined_on, added_by) VALUES ($1::uuid, $2::uuid, $3::uuid, $4::date, $5::uuid)
         ON CONFLICT (tenant_id, household_id, person_id) DO UPDATE SET left_on = NULL, joined_on = EXCLUDED.joined_on`,
        [actor.tenantId, recordHousehold, link.account_person_id, on, actor.actorId],
      );
    }
    moved.households?.push({ household_id: recordHousehold, record_left: joined });
  }
  // A parent record already held for the account by the same adult is kept; the record's copy is not
  // moved onto it (review N1), so the live-record unique index can never be hit here.
  const guardianLinks = await tx.query<{ link_id: string }>(
    `UPDATE guardian_link g SET minor_id = $2::uuid
     WHERE g.tenant_id = ${TENANT} AND g.minor_id = $1::uuid AND g.state IN ('accepted', 'proposed')
       AND NOT EXISTS (SELECT 1 FROM guardian_link other WHERE other.tenant_id = g.tenant_id AND other.adult_id = g.adult_id
                         AND other.minor_id = $2::uuid AND other.state IN ('proposed', 'accepted', 'disputed'))
     RETURNING g.link_id::text`,
    [link.record_person_id, link.account_person_id],
  );
  moved.guardian_links = guardianLinks.map((row) => row.link_id);
  const now = clock.now().toISOString();
  const setAside = await tx.query<{ contact_id: string; state: string }>(
    `SELECT contact_id::text, state FROM contact_point WHERE tenant_id = ${TENANT} AND person_id = $1::uuid AND state IN ('unverified', 'pending') FOR UPDATE`,
    [link.record_person_id],
  );
  moved.contacts = setAside;
  await tx.query(
    `UPDATE contact_point SET state = 'abandoned' WHERE tenant_id = ${TENANT} AND person_id = $1::uuid AND state IN ('unverified', 'pending')`,
    [link.record_person_id],
  );
  await tx.query(`UPDATE people_profile SET account_state = 'merged', revision = revision + 1 WHERE tenant_id = ${TENANT} AND person_id = $1::uuid`, [
    link.record_person_id,
  ]);
  await tx.query(
    `UPDATE identity_link SET state = 'merged', confirmed_by = $2::uuid, merged_at = $3::timestamptz, moved = $4::jsonb
     WHERE tenant_id = ${TENANT} AND link_id = $1::uuid`,
    [linkId, actor.actorId, now, JSON.stringify(moved)],
  );
  return ok("merged");
}

/**
 * BL-002 A2/G2. Undo a mistaken merge: the account person, the record's holder at the time, or a
 * leader, within 30 days. Exactly what moved is moved back; consent is never copied either way, so
 * each person consents again through the ordinary routes. A non-party cannot ask.
 */
export async function undoIdentityLink(tx: Tx, actor: AuthorizedContext, clock: Clock, linkId: string, on: IsoDate): Promise<Result<"undone">> {
  const link = await loadLink(tx, linkId);
  if (!link || link.state !== "merged" || !link.merged_at) return refuse("not_found", "link", "That merge is not available.");
  const party = actor.actorId === link.account_person_id || actor.actorId === link.confirmed_by || isLinkLeader(actor);
  if (!party) return refuse("forbidden", "party", "Only the people involved or a leader can separate this.");
  if (clock.now().getTime() - link.merged_at.getTime() > UNDO_DAYS * 86_400_000) {
    return refuse("known_policy_denial", "window", "The 30-day undo window has passed. Ask a leader.");
  }
  for (const household of link.moved.households ?? []) {
    await tx.query(`UPDATE household_member SET left_on = NULL WHERE tenant_id = ${TENANT} AND household_id = $1::uuid AND person_id = $2::uuid`, [
      household.household_id,
      link.record_person_id,
    ]);
    if (household.record_left) {
      await tx.query(
        `UPDATE household_member SET left_on = $3::date WHERE tenant_id = ${TENANT} AND household_id = $1::uuid AND person_id = $2::uuid AND left_on IS NULL`,
        [household.household_id, link.account_person_id, on],
      );
    }
  }
  if ((link.moved.guardian_links ?? []).length > 0) {
    await tx.query(`UPDATE guardian_link SET minor_id = $2::uuid WHERE tenant_id = ${TENANT} AND link_id = ANY($1::uuid[])`, [
      link.moved.guardian_links,
      link.record_person_id,
    ]);
  }
  // Review N1: the numbers the merge set aside come back exactly as they were.
  for (const contact of link.moved.contacts ?? []) {
    await tx.query(
      `UPDATE contact_point SET state = $2 WHERE tenant_id = ${TENANT} AND contact_id = $1::uuid AND state = 'abandoned'`,
      [contact.contact_id, contact.state],
    );
  }
  await tx.query(`UPDATE people_profile SET account_state = 'record', revision = revision + 1 WHERE tenant_id = ${TENANT} AND person_id = $1::uuid`, [
    link.record_person_id,
  ]);
  await tx.query(
    `UPDATE identity_link SET state = 'undone', undone_by = $2::uuid, undone_at = $3::timestamptz WHERE tenant_id = ${TENANT} AND link_id = $1::uuid`,
    [linkId, actor.actorId, clock.now().toISOString()],
  );
  return ok("undone");
}
