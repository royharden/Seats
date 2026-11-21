import type { AuditEvent, Decision } from "../governance/access.ts";
import { INITIAL_RETENTION, type RetentionConfig } from "../privacy/retention.ts";
import { historyWindow, recentSundaySet, retainedSunday, retainedPickup } from "./window.ts";

export type HistoryLeg = {
  id: string;
  subjectId: string;
  householdId: string;
  sunday: string;
  direction: "to the meeting" | "home";
  lastShownAt: string;
  driverFirstName: string;
  vehicle: string;
  pickupAddress: string | null;
  annotation: "assigned" | "driver no-show reported" | "with leaders";
  requestedById: string | null;
  requestedByFirstName?: string | null;
  otherRiderNames?: readonly string[];
  phone?: string;
  note?: string;
};

export type HistoryReader = {
  id: string;
  kind: "subject" | "household-adult" | "guardian" | "driver" | "leader" | "site-admin" | "other" | "companionship" | "named-contact";
  householdId: string | null;
  subjectAgeYears: number | null;
};

/**
 * PROVISIONAL(WP-02 current history authority): the adapter must resolve the
 * authenticated reader's current, tenant-scoped subject relationship on each
 * read, including removal/separation. A role or matching household label alone
 * is not authority. Missing adapters deny delegated reads.
 */
export type CurrentHistoryAuthority = {
  mayReadFor(input: { readerId: string; subjectId: string; householdId: string; kind: "guardian" | "household-adult" | "named-contact" | "companionship" }): boolean;
};

export type HistoryRow = {
  id: string;
  sunday: string;
  direction: "to the meeting" | "home";
  state: "assigned" | "driver no-show reported" | "with leaders";
  lastShownAt: string;
  driverFirstName: string;
  vehicle: string;
  pickupAddress: string | null;
  requestedById: string | null;
  requestedByName: string | null;
};

function refusal(reader: HistoryReader, at: string): Decision<never> {
  const audit: AuditEvent = { actorId: reader.id, action: "read-ride-history", at, outcome: "refused" };
  return { outcome: "refused", audit };
}

export function canReadSubjectHistory(
  reader: HistoryReader,
  subjectId: string,
  householdId: string,
  authority?: CurrentHistoryAuthority,
): boolean {
  if (reader.kind === "site-admin" || reader.kind === "leader" || reader.kind === "driver" || reader.kind === "other") {
    return false;
  }
  if (reader.kind === "subject") return reader.id === subjectId;
  if (reader.kind === "household-adult" || reader.kind === "guardian" || reader.kind === "named-contact" || reader.kind === "companionship") {
    if (reader.kind === "household-adult" && reader.householdId !== householdId) return false;
    if (reader.kind === "guardian" &&
        (reader.subjectAgeYears === null || !Number.isFinite(reader.subjectAgeYears) ||
         reader.subjectAgeYears < 0 || reader.subjectAgeYears >= 18)) return false;
    return authority?.mayReadFor({ readerId: reader.id, subjectId, householdId, kind: reader.kind }) === true;
  }
  return false;
}

export function projectHistory(input: {
  reader: HistoryReader;
  subjectId: string;
  householdId: string;
  legs: readonly HistoryLeg[];
  viewedOn: string;
  showEarlier?: boolean;
  config?: RetentionConfig;
  authority?: CurrentHistoryAuthority;
}): Decision<readonly HistoryRow[]> {
  const config = input.config ?? INITIAL_RETENTION;
  if (!canReadSubjectHistory(input.reader, input.subjectId, input.householdId, input.authority)) {
    return refusal(input.reader, input.viewedOn);
  }
  const window = historyWindow(input.viewedOn, config);
  if (!window) return refusal(input.reader, input.viewedOn);
  const rows: HistoryRow[] = [];
  // Old household snapshots are provenance, never current delegated authority.
  const ordered = input.legs.filter((leg) => leg.subjectId === input.subjectId && retainedSunday(leg.sunday, window))
    .sort((a, b) => b.sunday.localeCompare(a.sunday) || a.direction.localeCompare(b.direction) || a.id.localeCompare(b.id));
  const visible = recentSundaySet(ordered, input.showEarlier);
  const seen = new Set<string>();
  for (const leg of ordered) {
    if (!visible.has(leg.sunday) || seen.has(leg.id)) continue;
    seen.add(leg.id);
    rows.push({
      id: leg.id,
      sunday: leg.sunday,
      direction: leg.direction,
      state: leg.annotation,
      lastShownAt: leg.lastShownAt,
      driverFirstName: leg.annotation === "with leaders" ? "" : leg.driverFirstName,
      vehicle: leg.annotation === "with leaders" ? "" : leg.vehicle,
      pickupAddress: leg.annotation !== "with leaders" && retainedPickup(leg.sunday, window) ? leg.pickupAddress : null,
      requestedById: leg.requestedById,
      requestedByName: leg.requestedById === null ? null : leg.requestedByFirstName ?? null,
    });
  }
  const audit: AuditEvent = { actorId: input.reader.id, action: "read-ride-history", at: input.viewedOn, outcome: "allowed" };
  return { outcome: "allowed", value: rows, audit };
}

export type DriverSunday = {
  sunday: string;
  basis: "counted" | "did-not-count";
  partyCount: number;
  declined: boolean;
  releasedByDriver?: boolean;
  annotations?: readonly ("unreported" | "driver no-show reported" | "annotated")[];
  riderNames?: readonly string[];
  riderAddress?: string;
};

export type DriverHistoryRow = {
  sunday: string;
  basis: DriverSunday["basis"];
  partyCount: number;
  releasedByDriver?: boolean;
  annotations?: DriverSunday["annotations"];
};

/** Internal only: the service resolves the authenticated stable person ID. */
export function projectDriverHistory(input: {
  readerId: string;
  driverId: string;
  sundays: readonly DriverSunday[];
  viewedOn: string;
  showEarlier?: boolean;
  config?: RetentionConfig;
}): Decision<readonly DriverHistoryRow[]> {
  const audit: AuditEvent = { actorId: input.readerId, action: "read-driver-history", at: input.viewedOn, outcome: "refused" };
  const window = historyWindow(input.viewedOn, input.config);
  if (input.readerId !== input.driverId || !window) return { outcome: "refused", audit };
  const ordered = input.sundays
    .filter((item) => !item.declined && retainedSunday(item.sunday, window))
    .sort((a, b) => b.sunday.localeCompare(a.sunday));
  const visible = recentSundaySet(ordered, input.showEarlier);
  const seen = new Set<string>();
  const rows = ordered.filter((item) => {
    if (!visible.has(item.sunday) || seen.has(item.sunday)) return false;
    seen.add(item.sunday); return true;
  }).map((item) => ({
    sunday: item.sunday,
    basis: item.basis,
    partyCount: item.partyCount,
    releasedByDriver: item.basis === "did-not-count" && item.releasedByDriver === true,
    annotations: item.annotations?.filter((value) => value === "unreported" || value === "driver no-show reported" || value === "annotated") ?? [],
  }));
  return { outcome: "allowed", value: rows, audit: { ...audit, outcome: "allowed" } };
}
