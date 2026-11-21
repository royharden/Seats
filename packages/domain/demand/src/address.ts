/**
 * Changing home address without moving a promised pickup silently (BL-022 A1-A4) over Postgres.
 *
 * Decided facts applied: `people.address_change` (saving an address never moves an existing pickup;
 * the rider chooses which Sundays change), `rule.late_after_cutoff` (a changed published pickup needs
 * a driver's YES to that offer; nobody else's driver or pickup time moves), `clock.late_close`
 * (automatic late handling ends then; later it is with leaders), `access.leaders_edit_only` (only the
 * member edits their own address: no command here takes another person's id).
 * The driver's YES that accepts a pending change is WP-08's late-offer path; this module records the
 * request, keeps or suspends the old pickup, and lapses an unanswered change at the late close.
 */
import { randomUUID } from "node:crypto";
import { advanceInputVersion, clockInstant, localDateKey, lockOccurrence, occurrenceClocks, utcToZoned, zonedToUtc } from "@seats/calendar";
import type { Tx } from "@seats/db";
import { canonicalDigest, type AuthorizedContext, type Clock, type CommandEnvelope } from "@seats/shared";
import { z } from "zod";
import { CAPABILITY } from "./member-facts-placeholder.ts";
import { appendOutbox, beginCommand, lockKey, storeReceipt } from "./receipts.ts";
import { DemandPayloadError } from "./results.ts";
import { advanceRequestVersion } from "./request-version.ts";

function parse<T>(schema: z.ZodType<T>, value: unknown): T {
  const parsed = schema.safeParse(value);
  if (!parsed.success) {
    throw new DemandPayloadError(parsed.error.issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`));
  }
  return parsed.data;
}

async function localToday(tx: Tx, tenantId: string, at: Date): Promise<string> {
  const rows = await tx.query<{ timezone: string }>("SELECT timezone FROM tenant WHERE tenant_id = $1::uuid", [tenantId]);
  return localDateKey(utcToZoned(at.toISOString(), rows[0]?.timezone ?? "America/New_York"));
}

export interface PickupOnSunday {
  requestId: string;
  occurrenceId: string;
  localDate: string;
  current: string;
  proposed: string;
  /** A plan is published for it (an assigned leg): it changes only through the late path. */
  published: boolean;
}

/** The actor's own upcoming requests and their pickups, against the saved address. */
async function upcomingPickups(tx: Tx, authorized: AuthorizedContext, today: string, proposed: string): Promise<PickupOnSunday[]> {
  const rows = await tx.query<{ request_id: string; occurrence_id: string; local_date: string; address_line: string; published: boolean }>(
    `SELECT r.request_id::text, r.occurrence_id::text, o.local_date::text, p.address_line,
            EXISTS (SELECT 1 FROM request_leg l WHERE l.tenant_id = r.tenant_id AND l.request_id = r.request_id
                    AND l.state = 'assigned') AS published
     FROM ride_request r
     JOIN occurrence o ON o.tenant_id = r.tenant_id AND o.occurrence_id = r.occurrence_id
     JOIN pickup_snapshot p ON p.tenant_id = r.tenant_id AND p.snapshot_id = r.pickup_snapshot_id
     WHERE r.tenant_id = $1::uuid AND r.requested_by = $2::uuid AND o.local_date >= $3::date AND o.status = 'scheduled'
       AND EXISTS (SELECT 1 FROM request_leg l WHERE l.tenant_id = r.tenant_id AND l.request_id = r.request_id
                   AND l.intent = 'required' AND l.state <> 'cancelled')
     ORDER BY o.local_date, r.request_id`,
    [authorized.tenantId, authorized.actorId, today],
  );
  return rows.map((row) => ({
    requestId: row.request_id,
    occurrenceId: row.occurrence_id,
    localDate: row.local_date,
    current: row.address_line,
    proposed,
    published: row.published,
  }));
}

export type AddressResult =
  | { family: "committed"; commandId: string; committedVersion: number; warnings: PickupOnSunday[]; changed: string[]; refused: string[] }
  | { family: "already_applied"; commandId: string; committedVersion: number }
  | { family: "idempotency_conflict" }
  | { family: "forbidden" }
  | { family: "missing_fact"; fact: "home_address" }
  | { family: "known_policy_denial"; reason: "not_published" | "change_already_pending" };

const savePayload = z.object({ address_line: z.string().trim().min(1) }).strict();

/**
 * BL-022 A1: the member saves their own new home address. Nothing else moves: every existing pickup
 * keeps its snapshot and the result warns which upcoming Sundays still use the old one. No notice is
 * queued for any driver.
 */
export async function saveHomeAddress(
  tx: Tx,
  authorized: AuthorizedContext,
  envelope: CommandEnvelope,
  clock: Clock,
  receivedAt: Date,
): Promise<AddressResult> {
  const kind = "save_home_address";
  const payload = parse(savePayload, envelope.payload);
  const frame = await beginCommand<AddressResult>(tx, authorized, envelope, kind, canonicalDigest, () => clock.now().toISOString());
  if (frame.done) {
    return frame.done;
  }
  const tenantId = authorized.tenantId;
  if (envelope.tenant_context !== tenantId || !authorized.capabilities.includes(CAPABILITY.member)) {
    return frame.refuse({ family: "forbidden" });
  }
  const saved = await tx.query<{ revision: number }>(
    `INSERT INTO home_address (tenant_id, person_id, address_line, revision)
     VALUES ($1::uuid, $2::uuid, $3, 1)
     ON CONFLICT (tenant_id, person_id) DO UPDATE SET address_line = EXCLUDED.address_line, revision = home_address.revision + 1
     RETURNING revision`,
    [tenantId, authorized.actorId, payload.address_line],
  );
  const revision = saved[0]?.revision ?? 1;
  const warnings = (await upcomingPickups(tx, authorized, await localToday(tx, tenantId, receivedAt), payload.address_line)).filter(
    (pickup) => pickup.current !== payload.address_line,
  );
  const result: AddressResult = { family: "committed", commandId: envelope.command_id, committedVersion: revision, warnings, changed: [], refused: [] };
  await storeReceipt(tx, authorized, envelope.command_id, frame.digest, kind, result, revision, clock.now().toISOString());
  return result;
}

/** BL-022 A2: each upcoming Sunday's present pickup beside the saved address. Read-only. */
export async function previewAddressChange(tx: Tx, authorized: AuthorizedContext, at: Date): Promise<PickupOnSunday[] | { family: "missing_fact"; fact: "home_address" }> {
  const saved = await tx.query<{ address_line: string }>(
    "SELECT address_line FROM home_address WHERE tenant_id = $1::uuid AND person_id = $2::uuid",
    [authorized.tenantId, authorized.actorId],
  );
  const proposed = saved[0]?.address_line;
  if (!proposed) {
    return { family: "missing_fact", fact: "home_address" };
  }
  return upcomingPickups(tx, authorized, await localToday(tx, authorized.tenantId, at), proposed);
}

const applyPayload = z.object({ request_ids: z.array(z.string().uuid()).min(1) }).strict();

/**
 * BL-022 A2: apply the saved address to the Sundays the requester chose. Each unpublished one gets a
 * new pickup snapshot and is revalidated (request version and occurrence input_version advance). A
 * published one is left exactly as it was and listed in `refused`: it changes only by the late path.
 */
export async function applyAddressToSundays(
  tx: Tx,
  authorized: AuthorizedContext,
  envelope: CommandEnvelope,
  clock: Clock,
): Promise<AddressResult> {
  const kind = "apply_address";
  const payload = parse(applyPayload, envelope.payload);
  if (new Set(payload.request_ids).size !== payload.request_ids.length) {
    throw new DemandPayloadError(["request_ids: each Sunday once"]);
  }
  const frame = await beginCommand<AddressResult>(tx, authorized, envelope, kind, canonicalDigest, () => clock.now().toISOString());
  if (frame.done) {
    return frame.done;
  }
  const tenantId = authorized.tenantId;
  if (envelope.tenant_context !== tenantId || !authorized.capabilities.includes(CAPABILITY.member)) {
    return frame.refuse({ family: "forbidden" });
  }
  const owned = await tx.query<{ request_id: string; occurrence_id: string }>(
    `SELECT request_id::text, occurrence_id::text FROM ride_request
     WHERE tenant_id = $1::uuid AND requested_by = $2::uuid AND request_id = ANY($3::uuid[])
     ORDER BY occurrence_id, request_id`,
    [tenantId, authorized.actorId, payload.request_ids],
  );
  // Not yours and not found answer alike.
  if (owned.length !== payload.request_ids.length) {
    return frame.refuse({ family: "forbidden" });
  }
  const saved = await tx.query<{ address_line: string; revision: number }>(
    "SELECT address_line, revision FROM home_address WHERE tenant_id = $1::uuid AND person_id = $2::uuid",
    [tenantId, authorized.actorId],
  );
  const address = saved[0];
  if (!address) {
    return frame.refuse({ family: "missing_fact", fact: "home_address" });
  }
  const now = clock.now().toISOString();
  const changed: string[] = [];
  const refused: string[] = [];
  for (const row of owned) {
    const occurrence = await lockOccurrence(tx, tenantId, row.occurrence_id);
    await lockKey(tx, `demand:request:${tenantId}:${row.request_id}`);
    const published = await tx.query(
      "SELECT 1 FROM request_leg WHERE tenant_id = $1::uuid AND request_id = $2::uuid AND state = 'assigned' LIMIT 1",
      [tenantId, row.request_id],
    );
    const active = await tx.query(
      "SELECT 1 FROM request_leg WHERE tenant_id = $1::uuid AND request_id = $2::uuid AND intent = 'required' AND state <> 'cancelled' LIMIT 1",
      [tenantId, row.request_id],
    );
    const afterLocks = clock.now();
    const startsAt = occurrence ? Date.parse(zonedToUtc({ ...occurrence.localDate, ...occurrence.start }, occurrence.timeZone)) : 0;
    if (!occurrence || occurrence.status !== "scheduled" || afterLocks.getTime() >= startsAt || active.length === 0 || published.length > 0) {
      refused.push(row.request_id);
      continue;
    }
    const snapshotId = randomUUID();
    await tx.query(
      `INSERT INTO pickup_snapshot (tenant_id, snapshot_id, person_id, address_line, source, source_revision, created_at)
       VALUES ($1::uuid, $2::uuid, $3::uuid, $4, 'profile', $5, $6::timestamptz)`,
      [tenantId, snapshotId, authorized.actorId, address.address_line, address.revision, now],
    );
    await tx.query(
      "UPDATE ride_request SET pickup_snapshot_id = $3::uuid WHERE tenant_id = $1::uuid AND request_id = $2::uuid",
      [tenantId, row.request_id, snapshotId],
    );
    await advanceRequestVersion(tx, tenantId, row.request_id);
    // A request pickup change is feasibility-affecting (contract 01): revalidate the Sunday.
    if (await advanceInputVersion(tx, tenantId, occurrence) === null) throw new Error("occurrence moved under its row lock");
    changed.push(row.request_id);
  }
  const result: AddressResult = { family: "committed", commandId: envelope.command_id, committedVersion: address.revision, warnings: [], changed, refused };
  await storeReceipt(tx, authorized, envelope.command_id, frame.digest, kind, result, address.revision, now);
  return result;
}

const latePayload = z.object({ request_id: z.string().uuid(), old_usable: z.boolean() }).strict();

/**
 * BL-022 A3/A4: ask to change a published pickup to the saved address. The change shows as
 * "requested", never "assigned". If the old pickup is still usable the assigned legs keep it until a
 * driver says YES to the new one (WP-08), and no corrected notice goes out before then. If it is not
 * usable the legs wait ("requested") and lapse to leaders at the late close without a YES.
 */
export async function requestPublishedPickupChange(
  tx: Tx,
  authorized: AuthorizedContext,
  envelope: CommandEnvelope,
  clock: Clock,
  receivedAt: Date,
): Promise<AddressResult> {
  const kind = "request_published_pickup_change";
  const payload = parse(latePayload, envelope.payload);
  const frame = await beginCommand<AddressResult>(tx, authorized, envelope, kind, canonicalDigest, () => clock.now().toISOString());
  if (frame.done) {
    return frame.done;
  }
  const tenantId = authorized.tenantId;
  if (envelope.tenant_context !== tenantId || !authorized.capabilities.includes(CAPABILITY.member)) {
    return frame.refuse({ family: "forbidden" });
  }
  const located = await tx.query<{ occurrence_id: string }>(
    "SELECT occurrence_id::text FROM ride_request WHERE tenant_id = $1::uuid AND request_id = $2::uuid AND requested_by = $3::uuid",
    [tenantId, payload.request_id, authorized.actorId],
  );
  const occurrenceId = located[0]?.occurrence_id;
  const occurrence = occurrenceId ? await lockOccurrence(tx, tenantId, occurrenceId) : null;
  if (!occurrence) {
    return frame.refuse({ family: "forbidden" });
  }
  await lockKey(tx, `demand:request:${tenantId}:${payload.request_id}`);
  const assigned = await tx.query<{ leg: string }>(
    "SELECT leg FROM request_leg WHERE tenant_id = $1::uuid AND request_id = $2::uuid AND state = 'assigned'",
    [tenantId, payload.request_id],
  );
  if (assigned.length === 0) {
    return frame.refuse({ family: "known_policy_denial", reason: "not_published" });
  }
  const pending = await tx.query("SELECT 1 FROM pickup_change WHERE tenant_id = $1::uuid AND request_id = $2::uuid AND status = 'pending'", [
    tenantId,
    payload.request_id,
  ]);
  if (pending.length > 0) {
    return frame.refuse({ family: "known_policy_denial", reason: "change_already_pending" });
  }
  const saved = await tx.query<{ address_line: string; revision: number }>(
    "SELECT address_line, revision FROM home_address WHERE tenant_id = $1::uuid AND person_id = $2::uuid",
    [tenantId, authorized.actorId],
  );
  const address = saved[0];
  if (!address) {
    return frame.refuse({ family: "missing_fact", fact: "home_address" });
  }
  const now = clock.now().toISOString();
  const snapshotId = randomUUID();
  await tx.query(
    `INSERT INTO pickup_snapshot (tenant_id, snapshot_id, person_id, address_line, source, source_revision, created_at)
     VALUES ($1::uuid, $2::uuid, $3::uuid, $4, 'profile', $5, $6::timestamptz)`,
    [tenantId, snapshotId, authorized.actorId, address.address_line, address.revision, now],
  );
  await tx.query(
    `INSERT INTO pickup_change (tenant_id, change_id, request_id, new_snapshot_id, old_usable, status, requested_by, received_at)
     VALUES ($1::uuid, $2::uuid, $3::uuid, $4::uuid, $5, 'pending', $6::uuid, $7::timestamptz)`,
    [tenantId, randomUUID(), payload.request_id, snapshotId, payload.old_usable, authorized.actorId, receivedAt.toISOString()],
  );
  if (!payload.old_usable) {
    // The old pickup cannot be used, so the assignment cannot stand on it; the legs wait for a YES.
    await tx.query(
      "UPDATE request_leg SET state = 'late_pending' WHERE tenant_id = $1::uuid AND request_id = $2::uuid AND state = 'assigned'",
      [tenantId, payload.request_id],
    );
  }
  await advanceRequestVersion(tx, tenantId, payload.request_id);
  if (await advanceInputVersion(tx, tenantId, occurrence) === null) throw new Error("occurrence moved under its row lock");
  // For the late-offer starter (WP-08); deliberately no notice to the driver or rider yet.
  await appendOutbox(tx, tenantId, randomUUID(), envelope.command_id, "demand.pickup_change_requested", {
    request_id: payload.request_id,
    occurrence_id: occurrence.occurrenceId,
    old_usable: payload.old_usable,
    legs: assigned.map((row) => row.leg),
  }, now);
  const result: AddressResult = { family: "committed", commandId: envelope.command_id, committedVersion: address.revision, warnings: [], changed: [], refused: [] };
  await storeReceipt(tx, authorized, envelope.command_id, frame.digest, kind, result, address.revision, now);
  return result;
}

/**
 * At the late close (worker): a pickup change with no driver YES lapses. With the old pickup usable
 * nothing changes for the ride; with it unusable the legs are not arranged and go to leaders (a leader
 * item), and nothing is promised.
 */
export async function lapsePickupChanges(
  tx: Tx,
  authorized: AuthorizedContext,
  occurrenceId: string,
  clock: Clock,
): Promise<{ family: "committed"; lapsed: string[] } | { family: "forbidden" }> {
  if (!authorized.capabilities.includes(CAPABILITY.weeklyClose)) {
    return { family: "forbidden" };
  }
  const tenantId = authorized.tenantId;
  const occurrence = await lockOccurrence(tx, tenantId, occurrenceId);
  if (!occurrence) {
    return { family: "forbidden" };
  }
  const now = clock.now();
  const lateClose = clockInstant(occurrenceClocks(occurrence, now), "late_close");
  if (now.getTime() < lateClose.getTime()) {
    return { family: "committed", lapsed: [] };
  }
  const pending = await tx.query<{ change_id: string; request_id: string; old_usable: boolean; requested_by: string }>(
    `UPDATE pickup_change c SET status = 'lapsed', decided_at = $3::timestamptz
     FROM ride_request r
     WHERE r.tenant_id = c.tenant_id AND r.request_id = c.request_id
       AND c.tenant_id = $1::uuid AND r.occurrence_id = $2::uuid AND c.status = 'pending'
     RETURNING c.change_id::text, c.request_id::text, c.old_usable, c.requested_by::text`,
    [tenantId, occurrenceId, now.toISOString()],
  );
  for (const change of pending) {
    if (!change.old_usable) {
      await tx.query(
        "UPDATE request_leg SET state = 'unmet' WHERE tenant_id = $1::uuid AND request_id = $2::uuid AND state = 'late_pending'",
        [tenantId, change.request_id],
      );
      await tx.query(
        `INSERT INTO leader_call_item (tenant_id, item_id, occurrence_id, person_id, reason, created_at)
         VALUES ($1::uuid, $2::uuid, $3::uuid, $4::uuid, 'pickup_change_unmet', $5::timestamptz)
         ON CONFLICT (tenant_id, occurrence_id, person_id, reason) DO NOTHING`,
        [tenantId, randomUUID(), occurrenceId, change.requested_by, now.toISOString()],
      );
      await advanceRequestVersion(tx, tenantId, change.request_id);
    }
  }
  if (pending.some((change) => !change.old_usable) && await advanceInputVersion(tx, tenantId, occurrence) === null) {
    throw new Error("occurrence moved under its row lock");
  }
  return { family: "committed", lapsed: pending.map((change) => change.request_id) };
}

/** The pending change on a request, for its view: "requested", and whether the old pickup still holds. */
export async function pendingPickupChange(
  tx: Tx,
  tenantId: string,
  requestId: string,
): Promise<{ words: "requested"; oldPickupKept: boolean; proposed: string } | null> {
  const rows = await tx.query<{ old_usable: boolean; address_line: string }>(
    `SELECT c.old_usable, p.address_line FROM pickup_change c
     JOIN pickup_snapshot p ON p.tenant_id = c.tenant_id AND p.snapshot_id = c.new_snapshot_id
     WHERE c.tenant_id = $1::uuid AND c.request_id = $2::uuid AND c.status = 'pending'`,
    [tenantId, requestId],
  );
  const row = rows[0];
  return row ? { words: "requested", oldPickupKept: row.old_usable, proposed: row.address_line } : null;
}


/** Payload checks for routes: each throws DemandPayloadError before any database work (card addition 012). */
export const checkAddressPayload = {
  save(value: unknown): void {
    parse(savePayload, value);
  },
  apply(value: unknown): void {
    const payload = parse(applyPayload, value);
    if (new Set(payload.request_ids).size !== payload.request_ids.length) {
      throw new DemandPayloadError(["request_ids: each Sunday once"]);
    }
  },
  publishedChange(value: unknown): void {
    parse(latePayload, value);
  },
};
