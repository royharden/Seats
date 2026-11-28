/** Self-driver facts only. D30 owns license/vehicle/equipment/rest and dated YES.
 * Full-time missionary is never inferred from age/name/ward; NULL holds eligibility.
 * Requires the integration step's reviewed additive people_profile columns before saving that fact.
 */
import type { Tx } from "@seats/db";
import type { AuthorizedContext } from "@seats/shared";
import { readCurrentMemberFacts } from "./current-member-facts.ts";
import { loadProfile } from "./records.ts";
import { ok, refuse, type Result } from "./result.ts";

export async function readSelfDriverFacts(tx: Tx, actor: AuthorizedContext, occurrenceDate: string, authorityDate: string) {
  const current = await readCurrentMemberFacts(tx, actor, [actor.actorId], occurrenceDate, authorityDate);
  if (!current.ok) return current;
  const profile = await loadProfile(tx, actor.actorId);
  if (!profile) return refuse("not_found", "person", "That person is not available.");
  const rows = await tx.query<{ full_time_missionary: boolean | null; recorded_at: string | null; recorded_by: string | null }>(
    `SELECT (to_jsonb(p)->>'full_time_missionary')::boolean AS full_time_missionary,
       to_jsonb(p)->>'missionary_recorded_at' AS recorded_at,
       to_jsonb(p)->>'missionary_recorded_by' AS recorded_by FROM people_profile p
     WHERE p.tenant_id = NULLIF(current_setting('seats.tenant_id', true), '')::uuid AND p.person_id = $1::uuid`, [actor.actorId],
  );
  const row = rows[0];
  const attested = typeof row?.full_time_missionary === "boolean" && row.recorded_by === actor.actorId
    && row.recorded_at !== null && Number.isFinite(Date.parse(row.recorded_at));
  return ok({ ...current.value.people[0]!, birthDate: profile.birthDate,
    fullTimeMissionary: attested ? row!.full_time_missionary : null, missionaryRecordedAt: attested ? row!.recorded_at : null,
    eligibleFactsComplete: current.value.held === false && attested });
}

export async function saveSelfMissionaryFact(tx: Tx, actor: AuthorizedContext, expectedRevision: number,
  fullTimeMissionary: boolean): Promise<Result<{ revision: number }>> {
  if (typeof fullTimeMissionary !== "boolean" || !Number.isSafeInteger(expectedRevision) || expectedRevision < 1) {
    return refuse("invalid", "facts", "Choose your current status.");
  }
  const rows = await tx.query<{ revision: number }>(
    `UPDATE people_profile SET full_time_missionary = $3::boolean, missionary_recorded_at = clock_timestamp(),
      missionary_recorded_by = $1::uuid, revision = revision + 1
     WHERE tenant_id = NULLIF(current_setting('seats.tenant_id', true), '')::uuid AND person_id = $1::uuid
       AND person_id = NULLIF(current_setting('seats.actor_id', true), '')::uuid AND account_state = 'claimed'
       AND revision = $2 AND EXISTS (SELECT 1 FROM membership m WHERE m.tenant_id = people_profile.tenant_id
         AND m.person_id = $1::uuid AND 'member' = ANY(m.capabilities)) RETURNING revision`,
    [actor.actorId, expectedRevision, fullTimeMissionary],
  );
  return rows[0] ? ok({ revision: rows[0].revision }) : refuse("version_conflict", "facts", "These details are not available. Reload and try again.");
}
