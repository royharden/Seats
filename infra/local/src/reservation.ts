import { readdir, readFile } from "node:fs/promises";
import path from "node:path";

// Integrator stack ports (plan WP-01) and SeniorSocial's web port. No lead may publish these.
export const INTEGRATOR_PORTS = [3100, 3101, 3102, 5433] as const;
export const FOREIGN_PORTS = [3300] as const;
export const INTEGRATOR_PROJECT = "seats-int";

export interface Reservation {
  project: string;
  network: string;
  volume: string;
  database: string;
  ports: { web: number; api: number; sink: number; postgres: number };
}

export class ReservationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ReservationError";
  }
}

export function parseEnv(text: string): Record<string, string> {
  const values: Record<string, string> = {};
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) {
      continue;
    }
    const eq = trimmed.indexOf("=");
    if (eq <= 0) {
      throw new ReservationError(`bad env line: ${trimmed}`);
    }
    values[trimmed.slice(0, eq)] = trimmed.slice(eq + 1);
  }
  return values;
}

function port(values: Record<string, string>, key: string): number {
  const raw = values[key];
  if (!raw || !/^[0-9]+$/.test(raw)) {
    throw new ReservationError(`missing port ${key}`);
  }
  return Number(raw);
}

export function reservationFromEnv(values: Record<string, string>): Reservation {
  const project = values.COMPOSE_PROJECT_NAME;
  const network = values.COMPOSE_NETWORK_NAME;
  const volume = values.COMPOSE_VOLUME_NAME;
  const database = values.POSTGRES_DB;
  if (!project || !network || !volume || !database) {
    throw new ReservationError("project, network, volume, and database are required");
  }
  return {
    project,
    network,
    volume,
    database,
    ports: {
      web: port(values, "WEB_PORT"),
      api: port(values, "API_PORT"),
      sink: port(values, "SINK_PORT"),
      postgres: port(values, "POSTGRES_PORT"),
    },
  };
}

function assertShape(reservation: Reservation): void {
  const ports = Object.values(reservation.ports);
  if (new Set(ports).size !== ports.length) {
    throw new ReservationError("host ports overlap inside the reservation");
  }
  for (const value of ports) {
    if (!Number.isInteger(value) || value < 1024 || value > 65535) {
      throw new ReservationError(`port ${value} is not usable`);
    }
    if ((FOREIGN_PORTS as readonly number[]).includes(value)) {
      throw new ReservationError(`port ${value} belongs to another project`);
    }
  }
  if (!/^seats-[a-z0-9-]+$/.test(reservation.project)) {
    throw new ReservationError(`project ${reservation.project} is not a seats- project`);
  }
  if (reservation.network !== reservation.project) {
    throw new ReservationError("network name must match the compose project");
  }
  if (!reservation.volume.startsWith(`${reservation.project}-`)) {
    throw new ReservationError("volume is not owned by the compose project");
  }
}

export function assertLeadReservation(reservation: Reservation): void {
  assertShape(reservation);
  if (reservation.project === INTEGRATOR_PROJECT) {
    throw new ReservationError("the integrator project is not a lead reservation");
  }
  for (const value of Object.values(reservation.ports)) {
    if ((INTEGRATOR_PORTS as readonly number[]).includes(value)) {
      throw new ReservationError(`lead reservation uses integrator port ${value}`);
    }
  }
}

export function assertIntegratorReservation(reservation: Reservation): void {
  assertShape(reservation);
  if (reservation.project !== INTEGRATOR_PROJECT) {
    throw new ReservationError(`integrator project must be ${INTEGRATOR_PROJECT}`);
  }
  const expected = [...INTEGRATOR_PORTS].sort().join(",");
  const actual = Object.values(reservation.ports).sort().join(",");
  if (actual !== expected) {
    throw new ReservationError(`integrator ports must be ${expected}`);
  }
}

export function assertNoOverlap(left: Reservation, right: Reservation): void {
  if (
    left.project === right.project ||
    left.network === right.network ||
    left.volume === right.volume ||
    left.database === right.database
  ) {
    throw new ReservationError(`${left.project} and ${right.project} share project, network, volume, or database`);
  }
  const rightPorts = new Set(Object.values(right.ports));
  for (const value of Object.values(left.ports)) {
    if (rightPorts.has(value)) {
      throw new ReservationError(`port ${value} is reserved by both ${left.project} and ${right.project}`);
    }
  }
}

export interface EnvironmentFile {
  name: string;
  file: string;
  values: Record<string, string>;
  reservation: Reservation;
}

// Every *.env in the directory, except the template. File name (without .env) must equal the
// project name, so a reservation cannot hide under another file's name.
export async function loadEnvironments(directory: string): Promise<EnvironmentFile[]> {
  const names = (await readdir(directory)).filter((name) => name.endsWith(".env") && name !== "lead.template.env");
  const environments: EnvironmentFile[] = [];
  for (const name of names.sort()) {
    const file = path.join(directory, name);
    const values = parseEnv(await readFile(file, "utf8"));
    const reservation = reservationFromEnv(values);
    const stem = name.slice(0, -".env".length);
    const expectedStem = reservation.project === INTEGRATOR_PROJECT ? "integrator" : reservation.project;
    if (stem !== expectedStem) {
      throw new ReservationError(`${name} declares project ${reservation.project}`);
    }
    environments.push({ name: stem, file, values, reservation });
  }
  return environments;
}

// Validate every reservation in the directory and that no two collide.
export function assertRegistry(environments: readonly EnvironmentFile[]): void {
  for (const env of environments) {
    if (env.reservation.project === INTEGRATOR_PROJECT) {
      assertIntegratorReservation(env.reservation);
    } else {
      assertLeadReservation(env.reservation);
    }
  }
  for (let i = 0; i < environments.length; i += 1) {
    for (let j = i + 1; j < environments.length; j += 1) {
      assertNoOverlap(environments[i]!.reservation, environments[j]!.reservation);
    }
  }
}

export function findEnvironment(environments: readonly EnvironmentFile[], name: string): EnvironmentFile {
  const env = environments.find((entry) => entry.name === name);
  if (!env) {
    throw new ReservationError(`no environment ${name}.env in this checkout`);
  }
  return env;
}

// What Docker reports about a project's existing objects (running or stopped), gathered by the caller.
export interface ObservedProject {
  volumes: { name: string; project: string | undefined; ownerRoot: string | undefined; createdAt: string | undefined }[];
  containers: { name: string; project: string | undefined; workingDir: string | undefined; ownerRoot: string | undefined }[];
}

// Written once by `stack.ts adopt` for a volume created before ownership labels existed (for
// example the kept seats-d01-pg). Gitignored (*.local.*): it never travels to another checkout.
export interface OwnerRecord {
  project: string;
  volume: string;
  volumeCreatedAt: string;
  ownerRoot: string;
}

export const UNRECORDED_OWNER = "unrecorded";

export function sameRoot(left: string, right: string): boolean {
  const normalize = (value: string) => path.resolve(value).replace(/[\\/]+$/, "").toLowerCase();
  return normalize(left) === normalize(right);
}

function assertContainersOwned(own: Reservation, ownRoot: string, observed: ObservedProject): void {
  for (const container of observed.containers) {
    if (container.project !== own.project) {
      throw new ReservationError(`container ${container.name} belongs to ${container.project ?? "no project"}`);
    }
    // Ownership label written at create time; containers from before the label fall back to the
    // Compose working directory.
    const root = container.ownerRoot && container.ownerRoot !== UNRECORDED_OWNER ? container.ownerRoot : container.workingDir;
    if (!root || !sameRoot(root, ownRoot)) {
      throw new ReservationError(`container ${container.name} was created from ${root ?? "an unknown root"}, not ${ownRoot}`);
    }
  }
}

// `down` stops only this checkout's own containers, running or stopped.
export function assertDownTarget(requestedProject: string, own: Reservation, ownRoot: string, observed: ObservedProject): void {
  if (requestedProject !== own.project) {
    throw new ReservationError(`down of ${requestedProject} is not owned by ${own.project}`);
  }
  assertLeadReservation(own);
  assertContainersOwned(own, ownRoot, observed);
}

// `up` must not attach to another checkout's stack: its containers (running or stopped) or, when it
// has none, a volume whose ownership label names another checkout (review N1). An unlabelled
// volume cannot be attributed; `up` allows it and the caller reports that it should be adopted.
export function assertUpTarget(requestedProject: string, own: Reservation, ownRoot: string, observed: ObservedProject): void {
  assertDownTarget(requestedProject, own, ownRoot, observed);
  for (const volume of observed.volumes) {
    if (volume.project !== undefined && volume.project !== own.project) {
      throw new ReservationError(`volume ${volume.name} is labelled for ${volume.project}`);
    }
    if (volume.ownerRoot && volume.ownerRoot !== UNRECORDED_OWNER && !sameRoot(volume.ownerRoot, ownRoot)) {
      throw new ReservationError(`volume ${volume.name} was created from ${volume.ownerRoot}, not ${ownRoot}`);
    }
  }
}

// A reset may touch only this checkout's own lead project: never the integrator, never containers
// created from another checkout (running or stopped), and never a volume whose ownership label or
// adoption record names another checkout. An unlabelled volume without this checkout's record is
// refused.
export function assertResetTarget(
  requestedProject: string,
  own: Reservation,
  ownRoot: string,
  observed: ObservedProject,
  record: OwnerRecord | null,
): void {
  if (requestedProject !== own.project) {
    throw new ReservationError(`reset of ${requestedProject} is not owned by ${own.project}`);
  }
  assertLeadReservation(own);
  assertContainersOwned(own, ownRoot, observed);
  for (const volume of observed.volumes) {
    if (volume.name !== own.volume) {
      throw new ReservationError(`volume ${volume.name} is not ${own.volume}`);
    }
    if (volume.project !== undefined && volume.project !== own.project) {
      throw new ReservationError(`volume ${volume.name} is labelled for ${volume.project}`);
    }
    if (volume.ownerRoot && volume.ownerRoot !== UNRECORDED_OWNER) {
      if (!sameRoot(volume.ownerRoot, ownRoot)) {
        throw new ReservationError(`volume ${volume.name} was created from ${volume.ownerRoot}, not ${ownRoot}`);
      }
      continue;
    }
    const adopted =
      record !== null &&
      record.project === own.project &&
      record.volume === volume.name &&
      volume.createdAt !== undefined &&
      record.volumeCreatedAt === volume.createdAt &&
      sameRoot(record.ownerRoot, ownRoot);
    if (!adopted) {
      throw new ReservationError(`volume ${volume.name} has no ownership record for ${ownRoot}; refusing`);
    }
  }
}

// Integrator mode (INT2 request after progress-001). The integration stack is operated only from a
// checkout holding this gitignored record (environments/integrator.owner.local.json), written once
// by `stack.ts --integrator init` in a checkout with no lead footprint.
export interface IntegratorRecord {
  role: "integrator";
  project: string;
  volume: string;
  ownerRoot: string;
  seat: string;
  createdAt: string;
}

export interface LeadFootprint {
  ownerRecords: string[];
  leadContainers: string[];
}

// A checkout that holds a lead owner record or created a lead project's containers is a lead
// checkout and may never become the integrator's.
export function assertNoLeadFootprint(footprint: LeadFootprint): void {
  if (footprint.ownerRecords.length > 0) {
    throw new ReservationError(`this checkout holds lead ownership records (${footprint.ownerRecords.join(", ")}); it is a lead checkout`);
  }
  if (footprint.leadContainers.length > 0) {
    throw new ReservationError(`this checkout created lead containers (${footprint.leadContainers.join(", ")}); it is a lead checkout`);
  }
}

// Review F1, INT2's ruling: the Integrator's checkout is identified positively by the committed
// integrator.env, never inferred from the absence of lead traces. Every integrator command, init
// included, runs only when this checkout's real root path equals SEATS_INTEGRATOR_CHECKOUT
// (case-insensitive on Windows) and its checked-out branch is SEATS_INTEGRATOR_BRANCH.
export interface IntegratorIdentity {
  checkout: string;
  branch: string;
}

export function integratorIdentityFromEnv(values: Record<string, string>): IntegratorIdentity {
  const checkout = values.SEATS_INTEGRATOR_CHECKOUT?.trim();
  const branch = values.SEATS_INTEGRATOR_BRANCH?.trim();
  if (!checkout || !branch || !(path.win32.isAbsolute(checkout) || path.posix.isAbsolute(checkout))) {
    throw new ReservationError("integrator.env must name SEATS_INTEGRATOR_CHECKOUT (absolute) and SEATS_INTEGRATOR_BRANCH");
  }
  return { checkout, branch };
}

function comparablePath(value: string, platform: NodeJS.Platform): string {
  const resolved = (platform === "win32" ? path.win32 : path.posix).resolve(value).replace(/[\\/]+$/, "");
  return platform === "win32" ? resolved.toLowerCase() : resolved;
}

export function assertIntegratorIdentity(
  expected: IntegratorIdentity,
  actual: { checkout: string; branch: string | null },
  platform: NodeJS.Platform = process.platform,
): void {
  if (comparablePath(actual.checkout, platform) !== comparablePath(expected.checkout, platform)) {
    throw new ReservationError(`this checkout (${actual.checkout}) is not the Integrator's checkout named in integrator.env`);
  }
  if (actual.branch !== expected.branch) {
    throw new ReservationError(`this checkout is on ${actual.branch ?? "no branch"}, not the integration branch named in integrator.env`);
  }
}

// Review N6: an integration volume without an owner label is operable only after this checkout
// adopted it (a gitignored record bound to the volume's creation time), as on the lead path.
export interface IntegratorVolumeAdoption {
  project: string;
  volume: string;
  volumeCreatedAt: string;
  ownerRoot: string;
}

// `--integrator adopt` (review M2): the adoption record for an existing, unlabelled integration
// volume. Running containers are not required: the identity check and this checkout's integrator
// record already prove who is asking, and assertIntegratorOperator has refused any container created
// from another root. A labelled volume needs no adoption.
export function integratorAdoption(integrator: Reservation, ownRoot: string, observed: ObservedProject): IntegratorVolumeAdoption {
  const volume = observed.volumes.find((candidate) => candidate.name === integrator.volume);
  if (!volume?.createdAt) {
    throw new ReservationError(`volume ${integrator.volume} does not exist`);
  }
  if (volume.ownerRoot && volume.ownerRoot !== UNRECORDED_OWNER) {
    throw new ReservationError(`volume ${volume.name} already carries an ownership label; nothing to adopt`);
  }
  return { project: integrator.project, volume: volume.name, volumeCreatedAt: volume.createdAt, ownerRoot: ownRoot };
}

// Every integrator operation: a valid integrator reservation, this checkout's record, and no
// container or labelled volume of the integration project created from another root. An
// unlabelled volume needs this checkout's adoption record unless the command is `adopt` itself.
export function assertIntegratorOperator(
  integrator: Reservation,
  ownRoot: string,
  record: IntegratorRecord | null,
  observed: ObservedProject,
  adoption: IntegratorVolumeAdoption | null = null,
  adopting = false,
): void {
  assertIntegratorReservation(integrator);
  if (record === null || record.role !== "integrator") {
    throw new ReservationError("no integrator owner record in this checkout; only the Integrator's checkout operates seats-int");
  }
  if (record.project !== integrator.project || record.volume !== integrator.volume || !sameRoot(record.ownerRoot, ownRoot)) {
    throw new ReservationError("the integrator owner record does not name this checkout's integration project and root");
  }
  for (const container of observed.containers) {
    const root = container.ownerRoot && container.ownerRoot !== UNRECORDED_OWNER ? container.ownerRoot : container.workingDir;
    if (container.project !== integrator.project || !root || !sameRoot(root, ownRoot)) {
      throw new ReservationError(`container ${container.name} was created from ${root ?? "an unknown root"}, not ${ownRoot}`);
    }
  }
  for (const volume of observed.volumes) {
    if (volume.name !== integrator.volume || (volume.project !== undefined && volume.project !== integrator.project)) {
      throw new ReservationError(`volume ${volume.name} is not the integration volume`);
    }
    if (volume.ownerRoot && volume.ownerRoot !== UNRECORDED_OWNER && !sameRoot(volume.ownerRoot, ownRoot)) {
      throw new ReservationError(`volume ${volume.name} was created from ${volume.ownerRoot}, not ${ownRoot}`);
    }
    const unlabelled = !volume.ownerRoot || volume.ownerRoot === UNRECORDED_OWNER;
    const adopted =
      adoption !== null &&
      adoption.project === integrator.project &&
      adoption.volume === volume.name &&
      adoption.volumeCreatedAt === volume.createdAt &&
      sameRoot(adoption.ownerRoot, ownRoot);
    if (unlabelled && !adopted && !adopting) {
      throw new ReservationError(`volume ${volume.name} has no owner label and no adoption record in this checkout; adopt it first`);
    }
  }
}

// Resetting the integration database needs both confirmations, naming the project and the volume.
export function assertIntegratorResetConfirmed(integrator: Reservation, confirmProject: string | undefined, confirmVolume: string | undefined): void {
  if (confirmProject !== integrator.project || confirmVolume !== integrator.volume) {
    throw new ReservationError(`integrator reset needs --confirm ${integrator.project} --confirm-volume ${integrator.volume}`);
  }
}
