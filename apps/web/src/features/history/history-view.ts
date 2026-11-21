import type { HistoryData, RiderHistoryRow } from "./service.ts";

export function riderHistoryLine(row: RiderHistoryRow): string {
  const address = row.pickupAddress === null ? "address removed" : row.pickupAddress;
  const driver = row.state === "with leaders" ? "" : ` ${row.driverFirstName}, ${row.vehicle}; ${address}`;
  const requestedBy = row.requestedByName ? `; requested by ${row.requestedByName}` : "";
  return `${row.sunday} ${row.direction} ${row.state}; last shown ${row.lastShownAt}${driver}${requestedBy}`;
}

export function historyLines(history: HistoryData): readonly string[] {
  return history.kind === "rider" ? history.rows.map(riderHistoryLine) : history.rows.map((row) => {
    const basis = row.basis === "did-not-count" ? `did not count${row.releasedByDriver ? ": you released it" : ""}` : row.basis;
    const annotations = row.annotations?.length ? `; ${row.annotations.join("; ")}` : "";
    return `${row.sunday} ${basis}; ${row.partyCount} ${row.partyCount === 1 ? "party" : "parties"}${annotations}`;
  });
}
