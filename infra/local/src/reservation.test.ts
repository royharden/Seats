import assert from "node:assert/strict";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  type Reservation,
  ReservationError,
  assertLeadReservation,
  assertNoOverlap,
  assertDownTarget,
  assertRegistry,
  assertResetTarget,
  findEnvironment,
  loadEnvironments,
} from "./reservation.ts";
import { countJunit } from "./run-tests.ts";

const here = path.dirname(fileURLToPath(import.meta.url));
const localRoot = path.resolve(here, "..");

const D01: Reservation = {
  project: "seats-d01",
  network: "seats-d01",
  volume: "seats-d01-pg",
  database: "seats_d01",
  ports: { web: 3200, api: 3201, sink: 3202, postgres: 5501 },
};

test("a registry of two local stacks validates and reports each reservation", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "seats-registry-"));
  const stack = (project: string, db: string, ports: number[]) =>
    [
      `COMPOSE_PROJECT_NAME=${project}`,
      `COMPOSE_NETWORK_NAME=${project}`,
      `COMPOSE_VOLUME_NAME=${project}-pg`,
      `POSTGRES_DB=${db}`,
      `WEB_PORT=${ports[0]}`,
      `API_PORT=${ports[1]}`,
      `SINK_PORT=${ports[2]}`,
      `POSTGRES_PORT=${ports[3]}`,
    ].join("\n");
  await writeFile(path.join(dir, "seats-d01.env"), stack("seats-d01", "seats_d01", [3200, 3201, 3202, 5501]));
  await writeFile(path.join(dir, "seats-wp01-alt.env"), stack("seats-wp01-alt", "seats_wp01_alt", [3290, 3291, 3292, 5510]));
  await writeFile(path.join(dir, "lead.template.env"), stack("seats-dNN", "seats_dNN", [0, 0, 0, 0]));
  const loaded = await loadEnvironments(dir);
  assertRegistry(loaded);
  assert.equal(loaded.length, 2);
  assert.deepEqual(findEnvironment(loaded, "seats-d01").reservation, D01);
  assert.deepEqual(findEnvironment(loaded, "seats-wp01-alt").reservation.ports, { web: 3290, api: 3291, sink: 3292, postgres: 5510 });
});

test("a lead reservation on an integrator or SeniorSocial port is rejected before startup", () => {
  assert.throws(() => assertLeadReservation({ ...D01, ports: { ...D01.ports, postgres: 5433 } }), ReservationError);
  assert.throws(() => assertLeadReservation({ ...D01, ports: { ...D01.ports, web: 3300 } }), ReservationError);
  assert.throws(() => assertLeadReservation({ ...D01, project: "seats-int", network: "seats-int", volume: "seats-int-pg" }), ReservationError);
});

test("a registry with two stacks on one host port is rejected", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "seats-registry-"));
  const env = (project: string, db: string, ports: number[]) =>
    [
      `COMPOSE_PROJECT_NAME=${project}`,
      `COMPOSE_NETWORK_NAME=${project}`,
      `COMPOSE_VOLUME_NAME=${project}-pg`,
      `POSTGRES_DB=${db}`,
      `WEB_PORT=${ports[0]}`,
      `API_PORT=${ports[1]}`,
      `SINK_PORT=${ports[2]}`,
      `POSTGRES_PORT=${ports[3]}`,
    ].join("\n");
  await writeFile(path.join(dir, "seats-d01.env"), env("seats-d01", "seats_d01", [3200, 3201, 3202, 5501]));
  await writeFile(path.join(dir, "seats-d14.env"), env("seats-d14", "seats_d14", [3210, 3211, 3212, 5501]));
  const loaded = await loadEnvironments(dir);
  assert.throws(() => assertRegistry(loaded), /port 5501 is reserved by both/);
  await writeFile(path.join(dir, "seats-d14.env"), env("seats-d14", "seats_d14", [3210, 3211, 3212, 5502]));
  const fixed = await loadEnvironments(dir);
  assert.doesNotThrow(() => assertRegistry(fixed));
  await writeFile(path.join(dir, "seats-d15.env"), env("seats-d01", "seats_d15", [3220, 3221, 3222, 5503]));
  await assert.rejects(() => loadEnvironments(dir), /declares project seats-d01/);
});

test("overlapping lead names or ports are rejected", () => {
  assert.throws(() => assertNoOverlap(D01, { ...D01, project: "seats-d02", network: "seats-d02", volume: "seats-d02-pg", database: "seats_d02" }), ReservationError);
  assert.throws(() => assertNoOverlap(D01, { ...D01, ports: { web: 3210, api: 3211, sink: 3212, postgres: 5502 } }), ReservationError);
});

test("reset and down accept only this checkout's own containers and volume, running or stopped", () => {
  // what_bug_this_catches: ownership inferred from running containers only, so a stopped stack or a
  // bare volume from another checkout could be reset (review F3).
  const other = "C:\Worktrees\Seats\rv-wp01-env\Seats-Bts\infra\local";
  const ownContainer = { name: "seats-d01-postgres-1", project: "seats-d01", workingDir: localRoot, ownerRoot: localRoot };
  const ownVolume = { name: "seats-d01-pg", project: "seats-d01", ownerRoot: localRoot, createdAt: "2026-10-09T16:50:00Z" };
  assert.doesNotThrow(() => assertResetTarget("seats-d01", D01, localRoot, { containers: [ownContainer], volumes: [ownVolume] }, null));
  assert.doesNotThrow(() => assertDownTarget("seats-d01", D01, localRoot, { containers: [ownContainer], volumes: [] }));
  assert.throws(() => assertResetTarget("seats-int", D01, localRoot, { containers: [], volumes: [] }, null), /not owned/);
  assert.throws(() => assertResetTarget("seats-d02", D01, localRoot, { containers: [], volumes: [] }, null), /not owned/);
  // A stopped container keeps its ownership label; another checkout's label refuses both commands.
  const foreignContainer = { ...ownContainer, workingDir: other, ownerRoot: other };
  assert.throws(() => assertDownTarget("seats-d01", D01, localRoot, { containers: [foreignContainer], volumes: [] }), /was created from/);
  assert.throws(() => assertResetTarget("seats-d01", D01, localRoot, { containers: [foreignContainer], volumes: [ownVolume] }, null), /was created from/);
  // No containers at all: the volume label alone decides.
  assert.throws(
    () => assertResetTarget("seats-d01", D01, localRoot, { containers: [], volumes: [{ ...ownVolume, ownerRoot: other }] }, null),
    /was created from/,
  );
  assert.throws(
    () => assertResetTarget("seats-d01", D01, localRoot, { containers: [], volumes: [{ ...ownVolume, project: "seats-int" }] }, null),
    /labelled for seats-int/,
  );
  // An unlabelled volume needs this checkout's adoption record for exactly that volume instance.
  const bare = { ...ownVolume, ownerRoot: undefined };
  const unrecorded = { ...ownVolume, ownerRoot: "unrecorded" };
  const record = { project: "seats-d01", volume: "seats-d01-pg", volumeCreatedAt: ownVolume.createdAt, ownerRoot: localRoot };
  assert.throws(() => assertResetTarget("seats-d01", D01, localRoot, { containers: [], volumes: [bare] }, null), /no ownership record/);
  assert.throws(() => assertResetTarget("seats-d01", D01, localRoot, { containers: [], volumes: [unrecorded] }, null), /no ownership record/);
  assert.doesNotThrow(() => assertResetTarget("seats-d01", D01, localRoot, { containers: [], volumes: [bare] }, record));
  assert.throws(
    () => assertResetTarget("seats-d01", D01, localRoot, { containers: [], volumes: [{ ...bare, createdAt: "2026-10-10T09:00:00Z" }] }, record),
    /no ownership record/,
  );
  assert.throws(() => assertResetTarget("seats-d01", D01, localRoot, { containers: [], volumes: [bare] }, { ...record, ownerRoot: other }), /no ownership record/);
  // Legacy containers without the label fall back to the Compose working directory.
  assert.doesNotThrow(() => assertDownTarget("seats-d01", D01, localRoot, { containers: [{ ...ownContainer, ownerRoot: undefined }], volumes: [] }));
  assert.throws(() => assertDownTarget("seats-d01", D01, localRoot, { containers: [{ ...ownContainer, ownerRoot: "unrecorded", workingDir: other }], volumes: [] }), /was created from/);
});

test("junit counting reads failures and skips from the reporter file", () => {
  const xml = [
    '<testsuites><testcase name="a" time="0.1"/>',
    '<testcase name="b" time="0.1"><failure message="x"/></testcase>',
    '<testcase name="c" time="0"><skipped message="s"/></testcase></testsuites>',
  ].join("");
  assert.deepEqual(countJunit(xml), { tests: 3, failures: 1, skipped: 1, passed: 1 });
  assert.deepEqual(countJunit("<testsuites></testsuites>"), { tests: 0, failures: 0, skipped: 0, passed: 0 });
});
