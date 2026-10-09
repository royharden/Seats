import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  D1_ASSIGNED,
  INTEGRATOR_ASSIGNED,
  ReservationError,
  assertExactAssignment,
  assertLeadReservation,
  assertNoOverlap,
  assertResetTarget,
  parseEnv,
  reservationFromEnv,
} from "./reservation.ts";

const here = path.dirname(fileURLToPath(import.meta.url));

test("seats-d01 env matches the assigned reservation", async () => {
  const text = await readFile(path.join(here, "..", "environments", "seats-d01.env"), "utf8");
  const reservation = reservationFromEnv(parseEnv(text));
  assertExactAssignment(reservation, D1_ASSIGNED);
});

test("a lead reservation on an integrator port is rejected before startup", () => {
  const conflicting = {
    ...D1_ASSIGNED,
    ports: { ...D1_ASSIGNED.ports, postgres: 5433 },
  };
  assert.throws(() => assertLeadReservation(conflicting), ReservationError);
});

test("overlapping lead ports are rejected and the integrator definition stays disjoint", () => {
  const copy = {
    ...D1_ASSIGNED,
    project: "seats-d02",
    network: "seats-d02",
    volume: "seats-d02-pg",
    database: "seats_d02",
  };
  assert.throws(() => assertNoOverlap(D1_ASSIGNED, copy), ReservationError);
  assert.doesNotThrow(() => assertNoOverlap(D1_ASSIGNED, INTEGRATOR_ASSIGNED));
  assert.throws(() => assertLeadReservation(INTEGRATOR_ASSIGNED), ReservationError);
});

test("reset refuses a project other than the reservation owner", () => {
  assert.throws(() => assertResetTarget("seats-int", D1_ASSIGNED), ReservationError);
  assert.throws(() => assertResetTarget("seats-d02", D1_ASSIGNED), ReservationError);
  assert.doesNotThrow(() => assertResetTarget("seats-d01", D1_ASSIGNED));
});
