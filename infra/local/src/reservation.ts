export const INTEGRATOR_PORTS = [3100, 3101, 3102, 5433] as const;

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

export const D1_ASSIGNED: Reservation = {
  project: "seats-d01",
  network: "seats-d01",
  volume: "seats-d01-pg",
  database: "seats_d01",
  ports: { web: 3200, api: 3201, sink: 3202, postgres: 5501 },
};

export const INTEGRATOR_ASSIGNED: Reservation = {
  project: "seats-int",
  network: "seats-int",
  volume: "seats-int-pg",
  database: "seats_int",
  ports: { web: 3100, api: 3101, sink: 3102, postgres: 5433 },
};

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

export function assertLeadReservation(reservation: Reservation): void {
  const ports = Object.values(reservation.ports);
  if (new Set(ports).size !== ports.length) {
    throw new ReservationError("host ports overlap inside the reservation");
  }
  for (const value of ports) {
    if (!Number.isInteger(value) || value < 1 || value > 65535) {
      throw new ReservationError(`port ${value} is not usable`);
    }
    if ((INTEGRATOR_PORTS as readonly number[]).includes(value)) {
      throw new ReservationError(`lead reservation uses integrator port ${value}`);
    }
  }
  if (reservation.network !== reservation.project) {
    throw new ReservationError("network name must match the compose project");
  }
  if (!reservation.volume.startsWith(`${reservation.project}-`)) {
    throw new ReservationError("volume is not owned by the compose project");
  }
}

export function assertExactAssignment(actual: Reservation, expected: Reservation): void {
  assertLeadReservation(actual);
  const same = JSON.stringify(actual) === JSON.stringify(expected);
  if (!same) {
    throw new ReservationError(
      `reservation ${actual.project} does not match ${expected.project} ${JSON.stringify(expected.ports)}`,
    );
  }
}

export function assertNoOverlap(left: Reservation, right: Reservation): void {
  if (
    left.project === right.project ||
    left.network === right.network ||
    left.volume === right.volume ||
    left.database === right.database
  ) {
    throw new ReservationError("stacks share project, network, volume, or database");
  }
  const rightPorts = new Set(Object.values(right.ports));
  for (const value of Object.values(left.ports)) {
    if (rightPorts.has(value)) {
      throw new ReservationError(`port ${value} is reserved by both stacks`);
    }
  }
}

export function assertResetTarget(requestedProject: string, reservation: Reservation): void {
  if (requestedProject !== reservation.project) {
    throw new ReservationError(`reset of ${requestedProject} is not owned by ${reservation.project}`);
  }
  assertLeadReservation(reservation);
}
