import { createHash } from "node:crypto";
import type { AcceptedPolicy, PolicyContent } from "./types.ts";

function canonical(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map(canonical).join(",")}]`;
  }
  const entries = Object.entries(value as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([key, entry]) => `${JSON.stringify(key)}:${canonical(entry)}`).join(",")}}`;
}

export function policyDigest(content: PolicyContent): string {
  return createHash("sha256").update(canonical(content)).digest("hex");
}

// Version 1 is preserved as history only: the thirteen original rows before Roy's R2 refinements.
export const POLICY_V1: PolicyContent = {
  policy_id: "seats.ride-together",
  version: 1,
  predecessor_digest: null,
  minimum_driver_age: 18,
  license_attestation_required: true,
  missionary_driving: false,
  rules: "thirteen original rows; superseded",
  source_refs: ["product/stories/BL-028.v1.md (original rows 1-13)"],
  source_decision_dates: [],
};

// Successor 2: thirteen rows plus R2#1-3 and the D13 own-child definition, evaluated per person on
// every actual segment. Minimum driver age and missionary driving are version content inherited
// from the platform template, not ward toggles.
export const POLICY_V2: PolicyContent = {
  policy_id: "seats.ride-together",
  version: 2,
  predecessor_digest: policyDigest(POLICY_V1),
  minimum_driver_age: 18,
  license_attestation_required: true,
  missionary_driving: false,
  rules:
    "per person, every segment: own recorded child or explicit adult spouse accompanied; same-sex adult passes; " +
    "opposite-sex adult needs another occupant 13+; unrelated minor passes with another actual adult, " +
    "else under 9 denied, 9-12 needs a non-driver occupant 13+, then composition (mixed, 2+ same sex as driver, " +
    "3+ opposite) or the recorded-own-child exception; no leader override",
  source_refs: [
    "product/stories/BL-028.v1.md",
    "Seats-Bts/docs/specs/build-contract/02-policy-matching.md#policy-successor-2",
    "docs/decisions/ADR-0004-policy-and-matching-order.md",
  ],
  source_decision_dates: ["2026-10-01", "2026-10-05", "2026-10-09"],
};

// Package an accepted version. The acceptance actor/time is supplied by the caller from the actual
// acceptance record; it is never derived from source dates or a planning freeze time.
export function acceptedPolicy(content: PolicyContent, acceptance: { actor: string; acceptedAt: string } | null): AcceptedPolicy {
  return { content, digest: policyDigest(content), acceptance };
}
