import type { RetentionConfig } from "../privacy/retention.ts";
import { historyWindow, retainedSunday } from "./window.ts";

export const ASK_LEADERS = "Not on this list? Ask the ward's leaders to set up an unpairing";
export const NOBODY_YET = "nobody is available yet";

/** Internal source facts for one pairing, not browser-supplied authority. */
export type AnnouncedPairing = {
  pairingId: string;
  subjectId: string;
  personId: string;
  firstName: string;
  role: "driver" | "rider";
  sunday: string;
  householdId: string;
  published: boolean;
  noticeSent: boolean;
};

export type PickerReader = {
  id: string;
  subjectId: string;
  kind: "rider" | "teen" | "driver" | "companionship";
};

/** Must resolve current tenant scope, confirmed identity/claim and assisted ownership. */
export type CurrentPickerAuthority = { mayPickFor(input: PickerReader): boolean };
export type PickerPerson = { pairingId: string; label: string; sunday: string; role: "driver" | "rider" };
export type Picker =
  | { state: "refused" }
  | { state: "empty"; text: typeof NOBODY_YET; search: false; directory: false; leaderRoute: typeof ASK_LEADERS }
  | { state: "list"; people: readonly PickerPerson[]; search: false; directory: false; absentPersonDisclosed: false; leaderRoute: typeof ASK_LEADERS };

export type PickerInput = {
  reader: PickerReader;
  announced: readonly AnnouncedPairing[];
  viewedOn: string;
  config?: RetentionConfig;
};

function eligible(input: PickerInput, authority?: CurrentPickerAuthority): readonly AnnouncedPairing[] | null {
  if (!["rider", "teen", "driver", "companionship"].includes(input.reader.kind)) return null;
  if (authority?.mayPickFor({ ...input.reader }) !== true) return null;
  const window = historyWindow(input.viewedOn, input.config);
  if (!window) return null;
  const role = input.reader.kind === "driver" ? "rider" : "driver";
  const rows = input.announced.filter((row) =>
    row.subjectId === input.reader.subjectId && row.personId !== input.reader.subjectId &&
    row.role === role && row.published === true && row.noticeSent === true && retainedSunday(row.sunday, window),
  ).sort((a, b) => b.sunday.localeCompare(a.sunday) || a.pairingId.localeCompare(b.pairingId));
  const targets = new Map<string, string>();
  const ambiguous = new Set<string>();
  for (const row of rows) {
    const target = JSON.stringify([row.subjectId, row.personId, row.householdId, row.role, row.sunday]);
    const existing = targets.get(row.pairingId);
    if (existing !== undefined && existing !== target) ambiguous.add(row.pairingId);
    targets.set(row.pairingId, target);
  }
  return rows.filter((row) => !ambiguous.has(row.pairingId));
}

export function blockPicker(input: PickerInput, authority?: CurrentPickerAuthority): Picker {
  const rows = eligible(input, authority);
  if (rows === null) return { state: "refused" };
  const seen = new Set<string>();
  const people: PickerPerson[] = [];
  for (const row of rows) {
    if (seen.has(row.personId)) continue;
    seen.add(row.personId);
    people.push({ pairingId: row.pairingId, label: `${row.firstName}, ${row.role}`, sunday: row.sunday, role: row.role });
  }
  if (!people.length) return { state: "empty", text: NOBODY_YET, search: false, directory: false, leaderRoute: ASK_LEADERS };
  return { state: "list", people, search: false, directory: false, absentPersonDisclosed: false, leaderRoute: ASK_LEADERS };
}

/**
 * Parent block command calls this against freshly read facts/current authority
 * within its command boundary. No block graph or mutation is maintained here.
 * An unlisted token has one neutral result regardless of the person's existence.
 */
export function resolveListedPairing(input: PickerInput, pairingId: string, authority?: CurrentPickerAuthority) {
  const rows = eligible(input, authority);
  if (!rows) return null;
  const seen = new Set<string>();
  for (const row of rows) {
    if (seen.has(row.personId)) continue;
    seen.add(row.personId);
    if (row.pairingId === pairingId) return {
      pairingId: row.pairingId, subjectId: row.subjectId, personId: row.personId,
      householdId: row.householdId, role: row.role, sunday: row.sunday,
    };
  }
  return null;
}
