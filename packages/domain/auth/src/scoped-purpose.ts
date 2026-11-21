/** Closed DATA seam for recognized assisted/standing authority. These rows are
 * witnesses, never bearer grants: current-purpose owns session/Tx provenance.
 * Source owners must implement live original-session and effective scoped joins;
 * absent source functions must never be replaced with member-wide permissions. */
import { types as nodeTypes } from "node:util";
const IS_PROXY = nodeTypes.isProxy;
import type { Tx } from "@seats/db";
import { databaseTimestampISO, databaseTimestampMicros, observeDatabaseClockBatch } from "../../../shared/src/database-clock.ts";
const APPLY = Reflect.apply;
function queryIsCurrent(tx: Tx, query: Tx["query"]): boolean {
  if (!tx || IS_PROXY(tx)) return false;
  const descriptor = Object.getOwnPropertyDescriptor(tx, "query");
  return !!descriptor && Object.hasOwn(descriptor, "value") && descriptor.value === query;
}

export type ScopedMemberPurpose = "assisted-authenticate" | "assisted-read" | "assisted-command" | "standing-read" | "standing-contact" | "standing-enroll" | "standing-phoned-answer" | "standing-list" | "request-person-control" | "assisted-factor-command" | "companionship-own-request" | "governance-work" | "governance-seat" | "ride-outcome-command";
interface ScopedBase { tenantId: string; occurrenceId?: never }
interface AssistedBase extends ScopedBase { subjectId: string | null; companionshipIds: readonly string[] }
export type AssistedLegacyCommandScope = AssistedBase & { purpose: "assisted-command"; action?: never };
export type AssistedFullCommandScope =
  | (ScopedBase & { purpose: "assisted-command"; action: "create-household"; subjectId: null; commandId: string; companionshipIds?: never })
  | (ScopedBase & { purpose: "assisted-command"; subjectId: string; commandId: string; expectedVersion: number; companionshipIds?: never }
    & ({ action: "transfer"; toCompanionshipId: string } | { action: "pull-transfer"; fromCompanionshipId: string }
      | { action: "undo-transfer"; transferId: string } | { action: "claim"; confirmationId: string } | { action: "confirm-claim"; linkId: string }));
export type ScopedPurposeScope =
  | (ScopedBase & { purpose: "governance-work"; operation: "read" | "close" | "route"; seatId: string | null; workId: string | null; expectedRevision: number | null })
  | (ScopedBase & { purpose: "governance-seat"; operation: "read" | "seat-person" | "remove-holder" | "propose-handover" | "confirm-handover" | "decline-handover";
      seatId: string | null; handoverId: string | null; targetPersonId: string | null; expectedRevision: number | null })
  | (ScopedBase & { purpose: "ride-outcome-command"; operation: "record" | "correct" | "resolve-no-show"; assignmentId: string; sourceEventId: string | null; expectedRevision: number })
  | (ScopedBase & { purpose: "assisted-authenticate"; companionshipIds: readonly string[] })
  | (AssistedBase & { purpose: "assisted-read"; projection: "caseload" | "placement" | "pull-preview" })
  | AssistedLegacyCommandScope | AssistedFullCommandScope
  | (ScopedBase & { purpose: "assisted-factor-command"; companionshipId: string; enrollmentId: string }
    & ({ operation: "review" } | { operation: "receipt"; commandId: string } | { operation: "approve"; expectedRevision: number; pendingRosterDigest: string; commandId: string; commandDigest: string }))
  | ({ tenantId: string; purpose: "companionship-own-request"; companionshipId: string; occurrenceId: string; rosterGeneration: string; rosterDigest: string })
  | (ScopedBase & { purpose: "request-person-control"; requestId: string; personId: string; direction: "outbound" | "return" })
  | (ScopedBase & { purpose: "standing-list" })
  | (ScopedBase & { purpose: "standing-read" | "standing-contact"; standingId: string })
  | (ScopedBase & { purpose: "standing-enroll"; seriesId: string; participantId: string; namedContactId: string; contactPointId: string })
  | (ScopedBase & { purpose: "standing-phoned-answer"; standingId: string; namedContactId: string });

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const PURPOSES: readonly string[] = ["assisted-authenticate", "assisted-read", "assisted-command", "standing-read", "standing-contact", "standing-enroll", "standing-phoned-answer", "standing-list", "request-person-control", "assisted-factor-command", "companionship-own-request", "governance-work", "governance-seat", "ride-outcome-command"];
const record = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const uuid = (v: unknown): v is string => typeof v === "string" && UUID.test(v);
const text = (v: unknown): v is string => typeof v === "string" && v.trim().length > 0 && v === v.trim();
const exact = (v: Record<string, unknown>, keys: readonly string[]): boolean =>
  Reflect.ownKeys(v).length === keys.length && keys.every(k => {
    const d = Object.getOwnPropertyDescriptor(v, k); return !!d && d.enumerable && Object.hasOwn(d, "value");
  });
/** Capture own DATA once before an await. Accessors, symbols and inherited scope
 * fields are not serialized source facts and never run as authority callbacks. */
function dataRecord(value: unknown): Record<string, unknown> | null {
  if (!record(value)||IS_PROXY(value)) return null;
  const out: Record<string, unknown> = {};
  for (const key of Reflect.ownKeys(value)) {
    if (typeof key !== "string") return null;
    const d = Object.getOwnPropertyDescriptor(value, key);
    if (!d || !d.enumerable || !Object.hasOwn(d, "value")) return null;
    Object.defineProperty(out, key, { value: d.value, enumerable: true });
  }
  return out;
}
const positiveVersion = (v: unknown): v is string => typeof v === "string" && /^[1-9][0-9]{0,9}$/.test(v) && BigInt(v) <= 2147483647n;
const opaque = (v: unknown): v is string => text(v) && v.length <= 200;
const revision = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= 0;
const digest = (v: unknown): v is string => typeof v === "string" && /^[0-9a-f]{64}$/i.test(v);
export function isScopedPurpose(value: unknown): value is ScopedMemberPurpose {
  return typeof value === "string" && PURPOSES.includes(value);
}

/** Strict new-purpose scope; no permission/role/seat DTO and no inferred scope.
 * Legacy purposes deliberately keep their separate optional-field semantics. */
export function normalizeScopedPurposeScope(input: unknown): Readonly<ScopedPurposeScope> | null {
  const value = dataRecord(input);
  if (!value || !uuid(value.tenantId) || !isScopedPurpose(value.purpose)) return null;
  const base = { tenantId: value.tenantId.toLowerCase(), purpose: value.purpose };
  if (value.purpose === "assisted-command" && value.action !== undefined) {
    const keys = ["tenantId", "purpose", "subjectId", "commandId", "action"];
    if (!uuid(value.commandId)) return null;
    if (value.action === "create-household") {
      if (!exact(value, keys) || value.subjectId !== null) return null;
      return Object.freeze({ ...base, purpose: value.purpose, action: "create-household", subjectId: null, commandId: value.commandId.toLowerCase() });
    }
    if (!uuid(value.subjectId) || !revision(value.expectedVersion) || value.expectedVersion < 1) return null;
    const common = { ...base, purpose: value.purpose, subjectId: value.subjectId.toLowerCase(), commandId: value.commandId.toLowerCase(), expectedVersion: value.expectedVersion } as const;
    if (value.action === "transfer") {
      if (!exact(value, [...keys, "expectedVersion", "toCompanionshipId"]) || !uuid(value.toCompanionshipId)) return null;
      return Object.freeze({ ...common, action: "transfer", toCompanionshipId: value.toCompanionshipId.toLowerCase() });
    }
    if (value.action === "pull-transfer") {
      if (!exact(value, [...keys, "expectedVersion", "fromCompanionshipId"]) || !uuid(value.fromCompanionshipId)) return null;
      return Object.freeze({ ...common, action: "pull-transfer", fromCompanionshipId: value.fromCompanionshipId.toLowerCase() });
    }
    if (value.action === "undo-transfer") {
      if (!exact(value, [...keys, "expectedVersion", "transferId"]) || typeof value.transferId !== "string"
        || !/^[A-Za-z0-9-]{1,100}$/.test(value.transferId)) return null;
      return Object.freeze({ ...common, action: "undo-transfer", transferId: value.transferId });
    }
    if (value.action === "claim") {
      if (!exact(value, [...keys, "expectedVersion", "confirmationId"]) || !uuid(value.confirmationId)) return null;
      return Object.freeze({ ...common, action: "claim", confirmationId: value.confirmationId.toLowerCase() });
    }
    if (value.action === "confirm-claim") {
      if (!exact(value, [...keys, "expectedVersion", "linkId"]) || !uuid(value.linkId)) return null;
      return Object.freeze({ ...common, action: "confirm-claim", linkId: value.linkId.toLowerCase() });
    }
    return null;
  }
  if (value.purpose === "governance-work") {
    if (!exact(value, ["tenantId", "purpose", "operation", "seatId", "workId", "expectedRevision"])
      || (value.seatId !== null && !opaque(value.seatId))) return null;
    if (value.operation === "read") {
      if (value.workId !== null || value.expectedRevision !== null) return null;
    } else if ((value.operation !== "close" && value.operation !== "route") || !uuid(value.workId)
      || !revision(value.expectedRevision) || value.expectedRevision < 1) return null;
    return Object.freeze({ ...base, purpose: value.purpose, operation: value.operation, seatId: value.seatId,
      workId: value.workId === null ? null : (value.workId as string).toLowerCase(), expectedRevision: value.expectedRevision as number | null });
  }
  if (value.purpose === "governance-seat") {
    if (!exact(value, ["tenantId", "purpose", "operation", "seatId", "handoverId", "targetPersonId", "expectedRevision"])) return null;
    const seat = value.seatId, handover = value.handoverId, target = value.targetPersonId, rev = value.expectedRevision;
    if (value.operation === "read") {
      if (seat !== null || handover !== null || target !== null || rev !== null) return null;
    } else if (value.operation === "seat-person" || value.operation === "propose-handover") {
      if (!opaque(seat) || handover !== null || !uuid(target) || !revision(rev)) return null;
    } else if (value.operation === "remove-holder") {
      if (!opaque(seat) || handover !== null || target !== null || !revision(rev)) return null;
    } else if (value.operation === "confirm-handover" || value.operation === "decline-handover") {
      if (seat !== null || !opaque(handover) || target !== null || !revision(rev)) return null;
    } else return null;
    return Object.freeze({ ...base, purpose: value.purpose, operation: value.operation, seatId: seat as string | null,
      handoverId: handover as string | null, targetPersonId: target === null ? null : (target as string).toLowerCase(), expectedRevision: rev as number | null });
  }
  if (value.purpose === "ride-outcome-command") {
    if (!exact(value, ["tenantId", "purpose", "operation", "assignmentId", "sourceEventId", "expectedRevision"])
      || !uuid(value.assignmentId) || !revision(value.expectedRevision)) return null;
    if (value.operation === "record") { if (value.sourceEventId !== null) return null; }
    else if ((value.operation !== "correct" && value.operation !== "resolve-no-show") || !uuid(value.sourceEventId)) return null;
    return Object.freeze({ ...base, purpose: value.purpose, operation: value.operation, assignmentId: value.assignmentId.toLowerCase(),
      sourceEventId: value.sourceEventId === null ? null : (value.sourceEventId as string).toLowerCase(), expectedRevision: value.expectedRevision });
  }
  if (value.purpose === "assisted-factor-command") {
    const keys = ["tenantId", "purpose", "operation", "companionshipId", "enrollmentId"];
    if (!uuid(value.companionshipId) || !uuid(value.enrollmentId)) return null;
    const enrollment = { ...base, purpose: value.purpose, companionshipId: value.companionshipId.toLowerCase(),
      enrollmentId: value.enrollmentId.toLowerCase() } as const;
    if (value.operation === "review") return exact(value, keys) ? Object.freeze({ ...enrollment, operation: "review" }) : null;
    if (value.operation === "receipt") {
      if (!exact(value, [...keys, "commandId"]) || !uuid(value.commandId)) return null;
      return Object.freeze({ ...enrollment, operation: "receipt", commandId: value.commandId.toLowerCase() });
    }
    if (value.operation !== "approve"
      || !exact(value, [...keys, "expectedRevision", "pendingRosterDigest", "commandId", "commandDigest"])
      || typeof value.expectedRevision !== "number" || !Number.isSafeInteger(value.expectedRevision)
      || value.expectedRevision < 1 || value.expectedRevision > 2147483647 || !digest(value.pendingRosterDigest)
      || !uuid(value.commandId) || !digest(value.commandDigest)) return null;
    return Object.freeze({ ...enrollment, operation: value.operation, expectedRevision: value.expectedRevision,
      pendingRosterDigest: value.pendingRosterDigest.toLowerCase(), commandId: value.commandId.toLowerCase(), commandDigest: value.commandDigest.toLowerCase() });
  }
  if (value.purpose === "companionship-own-request") {
    if (!exact(value, ["tenantId", "purpose", "companionshipId", "occurrenceId", "rosterGeneration", "rosterDigest"])
      || !uuid(value.companionshipId) || !uuid(value.occurrenceId) || !positiveVersion(value.rosterGeneration) || !digest(value.rosterDigest)) return null;
    return Object.freeze({ ...base, purpose: value.purpose, companionshipId: value.companionshipId.toLowerCase(),
      occurrenceId: value.occurrenceId.toLowerCase(), rosterGeneration: value.rosterGeneration, rosterDigest: value.rosterDigest.toLowerCase() });
  }
  if (value.purpose === "request-person-control") {
    if (!exact(value, ["tenantId", "purpose", "requestId", "personId", "direction"])
      || !uuid(value.requestId) || !uuid(value.personId) || (value.direction !== "outbound" && value.direction !== "return")) return null;
    return Object.freeze({ ...base, purpose: value.purpose, requestId: value.requestId.toLowerCase(),
      personId: value.personId.toLowerCase(), direction: value.direction });
  }
  if (value.purpose === "standing-list") {
    if (!exact(value, ["tenantId", "purpose"])) return null;
    return Object.freeze({ ...base, purpose: value.purpose });
  }
  if (value.purpose === "assisted-authenticate") {
    if (!exact(value,["tenantId","purpose","companionshipIds"]) || !Array.isArray(value.companionshipIds)
      || IS_PROXY(value.companionshipIds)||value.companionshipIds.length!==1||Reflect.ownKeys(value.companionshipIds).length!==2)return null;
    const d=Object.getOwnPropertyDescriptor(value.companionshipIds,"0");if(!d||!Object.hasOwn(d,"value")||!uuid(d.value))return null;
    return Object.freeze({...base,purpose:value.purpose,companionshipIds:Object.freeze([d.value.toLowerCase()])});
  }
  if (value.purpose === "assisted-read" || value.purpose === "assisted-command") {
    const keys = ["tenantId", "purpose", "subjectId", "companionshipIds", ...(value.purpose === "assisted-read" ? ["projection"] : [])];
    if (!exact(value, keys) || (value.subjectId !== null && !uuid(value.subjectId)) || !Array.isArray(value.companionshipIds)||IS_PROXY(value.companionshipIds)
      ||Reflect.ownKeys(value.companionshipIds).length!==value.companionshipIds.length+1) return null;
    const ids: string[] = [];
    for (let i = 0; i < value.companionshipIds.length; i++) {
      const d=Object.getOwnPropertyDescriptor(value.companionshipIds,String(i));
      if(!d||!Object.hasOwn(d,"value")||!uuid(d.value))return null;ids.push(d.value.toLowerCase());
    }
    if (new Set(ids).size !== ids.length) return null;
    const assisted = { ...base, subjectId: value.subjectId === null ? null : value.subjectId.toLowerCase(), companionshipIds: Object.freeze(ids.sort()) };
    if (value.purpose === "assisted-command") return Object.freeze({ ...assisted, purpose: value.purpose });
    if (value.projection !== "caseload" && value.projection !== "placement" && value.projection !== "pull-preview") return null;
    if (value.projection === "placement" && value.subjectId === null) return null;
    if (value.projection === "pull-preview" && ids.length!==1) return null;
    return Object.freeze({ ...assisted, purpose: value.purpose, projection: value.projection });
  }
  if (value.purpose === "standing-read" || value.purpose === "standing-contact") {
    if (!exact(value, ["tenantId", "purpose", "standingId"]) || !uuid(value.standingId)) return null;
    return Object.freeze({ ...base, purpose: value.purpose, standingId: value.standingId.toLowerCase() });
  }
  if (value.purpose === "standing-phoned-answer") {
    if (!exact(value, ["tenantId", "purpose", "standingId", "namedContactId"]) || !uuid(value.standingId) || !uuid(value.namedContactId)) return null;
    return Object.freeze({ ...base, purpose: value.purpose, standingId: value.standingId.toLowerCase(), namedContactId: value.namedContactId.toLowerCase() });
  }
  if (!exact(value, ["tenantId", "purpose", "seriesId", "participantId", "namedContactId", "contactPointId"])
    || !uuid(value.seriesId) || !uuid(value.participantId) || !uuid(value.namedContactId) || !uuid(value.contactPointId)) return null;
  return Object.freeze({ ...base, purpose: "standing-enroll", seriesId: value.seriesId.toLowerCase(), participantId: value.participantId.toLowerCase(),
    namedContactId: value.namedContactId.toLowerCase(), contactPointId: value.contactPointId.toLowerCase() });
}

const COLUMNS = "session_id::text,user_id::text,principal_id::text,tenant_id::text,purpose,scope,source_ref,source_revision,authority_epoch,observed_at::text,valid_until::text,authority_kind,acting_occupant_id::text,second_factor_generation";
/** Fixed source reads: the current-purpose caller has already acquired the
 * canonical all-writer authority lock before these protected source reads. */
export const ASSISTED_PURPOSE_AUTHORITY_SQL = `SELECT ${COLUMNS},clock_timestamp()::text AS checked_at FROM public.seats_read_assisted_purpose_authority($1::uuid,$2::uuid,$3::uuid,$4::text,$5::jsonb)`;
export const STANDING_PURPOSE_AUTHORITY_SQL = `SELECT ${COLUMNS},clock_timestamp()::text AS checked_at FROM public.seats_read_standing_purpose_authority($1::uuid,$2::uuid,$3::uuid,$4::text,$5::jsonb)`;
export const REQUEST_PERSON_CONTROL_AUTHORITY_SQL = `SELECT ${COLUMNS},clock_timestamp()::text AS checked_at FROM public.seats_read_request_person_control_authority($1::uuid,$2::uuid,$3::uuid,$4::text,$5::jsonb)`;
export const GOVERNANCE_WORK_AUTHORITY_SQL = `SELECT ${COLUMNS},clock_timestamp()::text AS checked_at FROM public.seats_read_governance_work_authority($1::uuid,$2::uuid,$3::uuid,$4::text,$5::jsonb)`;
export const GOVERNANCE_SEAT_AUTHORITY_SQL = `SELECT ${COLUMNS},clock_timestamp()::text AS checked_at FROM public.seats_read_governance_seat_authority($1::uuid,$2::uuid,$3::uuid,$4::text,$5::jsonb)`;
export const RIDE_OUTCOME_AUTHORITY_SQL = `SELECT ${COLUMNS},clock_timestamp()::text AS checked_at FROM public.seats_read_ride_outcome_authority($1::uuid,$2::uuid,$3::uuid,$4::text,$5::jsonb)`;
export const SCOPED_PURPOSE_CLOCK_SQL = "SELECT clock_timestamp()::text AS observed_at /* scoped-purpose:source-start */";
const ROW_KEYS = ["session_id", "user_id", "principal_id", "tenant_id", "purpose", "scope", "source_ref", "source_revision", "authority_epoch", "observed_at", "valid_until", "authority_kind", "acting_occupant_id", "second_factor_generation", "checked_at"];
export interface ScopedAuthorityWitness {
  sourceRef: string; sourceRevision: string; authorityEpoch: string; validUntil: string;
  authorityKind: string; actingOccupantId: string | null; secondFactorGeneration: string | null;
}

/** The observed/check clock is freshness evidence, not a stable revision input.
 * validUntil is the actual minimum source expiry (including original session),
 * never a sliding synthetic now+TTL; source revision/epoch covers all live facts. */
export async function readScopedPurposeAuthority(tx: Tx, identity: { sessionId: string; userId: string }, principalId: string,
  scope: Readonly<ScopedPurposeScope>, sessionExpiresAt: string): Promise<Readonly<ScopedAuthorityWitness> | null> {
  if (!tx || IS_PROXY(tx)) return null;
  const descriptor = Object.getOwnPropertyDescriptor(tx, "query");
  if (!descriptor || !Object.hasOwn(descriptor, "value") || typeof descriptor.value !== "function" || IS_PROXY(descriptor.value)) return null;
  const query = descriptor.value as Tx["query"];
  // An independent current DB sample bounds even the first source observation;
  // an old but unexpired copied witness cannot bootstrap a new Tx's history.
  const starts = await APPLY(query, tx, [SCOPED_PURPOSE_CLOCK_SQL]) as Record<string, unknown>[];
  if (!queryIsCurrent(tx, query) || starts.length !== 1 || !exact(starts[0]!, ["observed_at"])
    || !observeDatabaseClockBatch(tx, [starts[0]!.observed_at])) return null;
  const sql = scope.purpose === "governance-work" ? GOVERNANCE_WORK_AUTHORITY_SQL
    : scope.purpose === "governance-seat" ? GOVERNANCE_SEAT_AUTHORITY_SQL
    : scope.purpose === "ride-outcome-command" ? RIDE_OUTCOME_AUTHORITY_SQL
    : scope.purpose === "request-person-control" ? REQUEST_PERSON_CONTROL_AUTHORITY_SQL
    : (scope.purpose.startsWith("assisted-") || scope.purpose === "companionship-own-request") ? ASSISTED_PURPOSE_AUTHORITY_SQL : STANDING_PURPOSE_AUTHORITY_SQL;
  const rows = await APPLY(query, tx, [sql, [identity.sessionId, identity.userId, scope.tenantId, scope.purpose, JSON.stringify(scope)]]) as Record<string, unknown>[];
  // Clocks belong to the original transaction even when a later DATA check
  // rejects the witness. A malformed row cannot conceal time moving backward.
  if (!observeDatabaseClockBatch(tx, rows.flatMap(row => [Object.getOwnPropertyDescriptor(row, "observed_at")?.value,
    Object.getOwnPropertyDescriptor(row, "checked_at")?.value])) || !queryIsCurrent(tx, query) || rows.length !== 1) return null;
  const row = dataRecord(rows[0]);
  if (!row || !exact(row, ROW_KEYS) || row.session_id !== identity.sessionId || row.user_id !== identity.userId
    || row.principal_id !== principalId || row.tenant_id !== scope.tenantId || row.purpose !== scope.purpose) return null;
  const rawScope = row.scope;
  const returned = normalizeScopedPurposeScope(rawScope);
  if (!returned || JSON.stringify(returned) !== JSON.stringify(scope)) return null;
  // Even semantically equivalent returned DATA must already be canonical.
  if (!record(rawScope) || Object.keys(rawScope).some(k => JSON.stringify(rawScope[k]) !== JSON.stringify((returned as unknown as Record<string, unknown>)[k]))) return null;
  if (!text(row.source_ref) || !text(row.source_revision) || !text(row.authority_epoch) || !text(row.authority_kind)) return null;
  const observed = databaseTimestampMicros(row.observed_at), checked = databaseTimestampMicros(row.checked_at);
  const expiry = databaseTimestampMicros(row.valid_until), sessionExpiry = databaseTimestampMicros(sessionExpiresAt);
  if (observed === null || checked === null || expiry === null || sessionExpiry === null || observed > checked
    || expiry <= checked || expiry > sessionExpiry) return null;
  const kind = row.authority_kind;
  if (scope.purpose === "assisted-authenticate") {
    // Pre-factor account/companionship binding is solely for the actual factor
    // endpoint. It never grants occupant, caseload, placement or preview access.
    if (kind!=="companionship-authentication" || row.acting_occupant_id!==null || row.second_factor_generation!==null) return null;
  } else if (scope.purpose === "assisted-command" && scope.action !== undefined) {
    if (!["acting-companionship", "ward-mission-leader", "super-leader"].includes(kind)) return null;
    if (kind === "acting-companionship") {
      const prefix = "assisted24:command-factor:";
      if (!row.source_ref.startsWith(prefix) || !uuid(row.source_ref.slice(prefix.length))
        || !uuid(row.acting_occupant_id) || !positiveVersion(row.second_factor_generation)) return null;
    } else if (!row.source_ref.startsWith("governance25:assignment:") || !row.source_ref.slice(24).trim()
      || !((row.acting_occupant_id === null && row.second_factor_generation === null)
        || (uuid(row.acting_occupant_id) && positiveVersion(row.second_factor_generation)))) return null;
  } else if (scope.purpose === "assisted-read" || scope.purpose === "assisted-command") {
    if (!["owning-companionship", "ward-mission-leader", "super-leader", "assigned-placement", "pull-preview"].includes(kind)) return null;
    if (kind === "assigned-placement" && (scope.purpose !== "assisted-read" || scope.projection !== "placement" || scope.subjectId === null)) return null;
    const preview=scope.purpose==="assisted-read"&&scope.projection==="pull-preview";
    if ((kind==="pull-preview")!==preview) return null;
    if (kind === "owning-companionship" || kind === "pull-preview") {
      if (!uuid(row.acting_occupant_id) || !text(row.second_factor_generation) || scope.companionshipIds.length === 0) return null;
    } else if (row.acting_occupant_id !== null || row.second_factor_generation !== null) return null;
  } else if (scope.purpose === "governance-work" || scope.purpose === "governance-seat" || scope.purpose === "ride-outcome-command") {
    if (row.acting_occupant_id !== null || row.second_factor_generation !== null) return null;
    if (scope.purpose === "ride-outcome-command" ? kind !== "configured-seat" : (kind !== "seat-holder" && kind !== "super-leader")) return null;
    if (scope.purpose === "governance-work" && (scope.seatId === null || scope.operation === "route") && kind !== "super-leader") return null;
    if (scope.purpose === "governance-work" || scope.purpose === "governance-seat") {
      const prefix = scope.purpose === "governance-work" ? "governance37:work:" : "governance37:seat:";
      if (!row.source_ref.startsWith(prefix) || !/^[0-9a-f]{64}$/.test(row.source_ref.slice(prefix.length))
        || !/^[0-9a-f]{64}$/.test(row.source_revision) || !/^(0|[1-9][0-9]*)$/.test(row.authority_epoch)) return null;
    }
    if (scope.purpose === "governance-seat" && ["seat-person", "remove-holder", "confirm-handover"].includes(scope.operation)
      && kind !== "super-leader") return null;
  } else if (scope.purpose === "assisted-factor-command") {
    // WML is an actual effective25 ward role, not a flat super-leader alias.
    if (kind !== "ward-mission-leader" || !row.source_ref.startsWith("governance25:assignment:")
      || !row.source_ref.slice("governance25:assignment:".length).trim()
      || !((row.acting_occupant_id === null && row.second_factor_generation === null)
        || (uuid(row.acting_occupant_id) && positiveVersion(row.second_factor_generation)))) return null;
  } else if (scope.purpose === "companionship-own-request") {
    if (kind !== "owning-companionship" || row.source_ref !== "assisted24:own-party:" + scope.companionshipId
      || !uuid(row.acting_occupant_id) || !positiveVersion(row.second_factor_generation)
      || row.second_factor_generation !== scope.rosterGeneration) return null;
  } else if (scope.purpose === "request-person-control") {
    const prefix = `request35:person-control:${scope.requestId}:${scope.personId}:${scope.direction}:`;
    if (kind !== "claimed-person-controller" || !row.source_ref.startsWith(prefix) || !uuid(row.source_ref.slice(prefix.length))
      || !((row.acting_occupant_id === null && row.second_factor_generation === null)
        || (uuid(row.acting_occupant_id) && positiveVersion(row.second_factor_generation)))) return null;
  } else {
    if (row.acting_occupant_id !== null || row.second_factor_generation !== null) return null;
    // This grants only the actual principal's fixed own-relationship directory,
    // including a genuine empty result. It is never authority for another row:
    // fixed26 own-only RPC and every standing-read record grant remain required.
    if (scope.purpose === "standing-list" && (kind !== "self-list" || row.source_ref !== "standing26:self-list:" + principalId)) return null;
    if (scope.purpose === "standing-read" && kind !== "participant" && kind !== "named-contact") return null;
    if (scope.purpose === "standing-contact" && kind !== "named-contact") return null;
    if (scope.purpose === "standing-enroll" && kind !== "enrollment-coordinator") return null;
    if (scope.purpose === "standing-phoned-answer" && kind !== "enrollment-coordinator" && kind !== "chase-coordinator") return null;
  }
  return Object.freeze({ sourceRef: row.source_ref, sourceRevision: row.source_revision, authorityEpoch: row.authority_epoch,
    validUntil: databaseTimestampISO(row.valid_until)!, authorityKind: kind,
    actingOccupantId: row.acting_occupant_id === null ? null : (row.acting_occupant_id as string).toLowerCase(),
    secondFactorGeneration: row.second_factor_generation as string | null });
}
