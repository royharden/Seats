// Lead stack operator for infra/local. Every Docker call names its project (-p) and env file, runs
// without a shell (no argument reshaping), and refuses targets this checkout does not own.
//
//   tsx infra/local/src/stack.ts check <name>
//   tsx infra/local/src/stack.ts up <name> [--services postgres,sink]
//   tsx infra/local/src/stack.ts down <name>
//   tsx infra/local/src/stack.ts reset <name> --confirm <name>
//   tsx infra/local/src/stack.ts adopt <name> --confirm <name>
//   tsx infra/local/src/stack.ts ls
//   tsx infra/local/src/stack.ts --integrator init --confirm seats-int --seat SEATS-R01.T2.INT2
//   tsx infra/local/src/stack.ts --integrator up|down|migrate [--services a,b] [--dry-run]
//   tsx infra/local/src/stack.ts --integrator reset --confirm seats-int --confirm-volume seats-int-pg [--dry-run]
//   tsx infra/local/src/stack.ts --integrator adopt --confirm seats-int --confirm-volume seats-int-pg [--dry-run]
//
// Integrator mode runs only in the checkout integrator.env names (SEATS_INTEGRATOR_CHECKOUT, real
// path, case-insensitive on Windows) with SEATS_INTEGRATOR_BRANCH checked out (review F1); an
// unlabelled integration volume needs `adopt` first (review N6).
//
// <name> is an env file stem under infra/local/environments (seats-d01, seats-wp01-alt, ...).
// Ownership: every container and volume created through `up` carries the label seats.owner_root
// with this checkout's resolved infra/local path. `down` and `reset` refuse anything labelled for
// another root, running or stopped. A volume created before the label existed is resettable only
// after `adopt`, which records it (gitignored) while this checkout's own containers run it.
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  INTEGRATOR_PROJECT,
  type EnvironmentFile,
  type IntegratorRecord,
  type IntegratorVolumeAdoption,
  type LeadFootprint,
  type ObservedProject,
  type OwnerRecord,
  ReservationError,
  UNRECORDED_OWNER,
  assertDownTarget,
  assertIntegratorIdentity,
  assertIntegratorOperator,
  assertIntegratorReservation,
  assertIntegratorResetConfirmed,
  assertLeadReservation,
  assertNoLeadFootprint,
  assertUpTarget,
  assertRegistry,
  assertResetTarget,
  findEnvironment,
  integratorAdoption,
  integratorIdentityFromEnv,
  loadEnvironments,
  parseEnv,
  sameRoot,
} from "./reservation.ts";

const here = path.dirname(fileURLToPath(import.meta.url));
export const LOCAL_ROOT = path.resolve(here, "..");
// SEATS_ENVIRONMENTS_DIR exists for refusal tests with throwaway env files; the compose file and
// ownership root stay this checkout's.
export const ENVIRONMENTS = process.env.SEATS_ENVIRONMENTS_DIR ?? path.join(LOCAL_ROOT, "environments");
const COMPOSE_FILE = path.join(LOCAL_ROOT, "compose.yaml");
// Roy's decision T2-002: start a stack, heavy run or build only with at least 1.5 GB free.
export const MIN_FREE_BYTES = 1.5 * 1024 * 1024 * 1024;

export function portOpen(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.connect({ host: "127.0.0.1", port });
    const finish = (open: boolean) => {
      socket.removeAllListeners();
      socket.destroy();
      resolve(open);
    };
    socket.once("connect", () => finish(true));
    socket.once("error", () => finish(false));
    socket.setTimeout(400, () => finish(false));
  });
}

function run(command: string, args: readonly string[], allowFailure = false): string {
  const result = spawnSync(command, args, { encoding: "utf8", windowsHide: true });
  if (result.error) {
    throw result.error;
  }
  if (result.status !== 0 && !allowFailure) {
    throw new Error(`${command} ${args.join(" ")} exited ${result.status}: ${result.stderr.trim()}`);
  }
  return result.stdout;
}

// stdin is always closed (see the header); stdout and stderr follow `inherit`.
export function composeStdio(inherit: boolean): ["ignore", "inherit" | "pipe", "inherit" | "pipe"] {
  const out = inherit ? "inherit" : "pipe";
  return ["ignore", out, out];
}

function compose(env: EnvironmentFile, args: readonly string[], inherit = false): number {
  const full = ["compose", "-p", env.reservation.project, "--env-file", env.file, "-f", COMPOSE_FILE, ...args];
  const result = spawnSync("docker", full, {
    stdio: composeStdio(inherit),
    encoding: "utf8",
    windowsHide: true,
    env: { ...process.env, SEATS_OWNER_ROOT: LOCAL_ROOT },
  });
  if (result.error) {
    throw result.error;
  }
  return result.status ?? 1;
}

const label = (value: string) => (value && value !== "<no value>" ? value : undefined);

export function observeProject(project: string, volume: string): ObservedProject {
  const containers = run("docker", [
    "ps",
    "-a",
    "--filter",
    `label=com.docker.compose.project=${project}`,
    "--format",
    '{{.Names}}\t{{.Label "com.docker.compose.project"}}\t{{.Label "com.docker.compose.project.working_dir"}}\t{{.Label "seats.owner_root"}}',
  ])
    .split(/\r?\n/)
    .filter((line) => line.trim())
    .map((line) => {
      const [name = "", owner = "", workingDir = "", ownerRoot = ""] = line.split("\t");
      return { name, project: label(owner), workingDir: label(workingDir), ownerRoot: label(ownerRoot) };
    });
  const volumes: ObservedProject["volumes"] = [];
  const inspected = spawnSync(
    "docker",
    ["volume", "inspect", volume, "--format", '{{index .Labels "com.docker.compose.project"}}\t{{index .Labels "seats.owner_root"}}\t{{.CreatedAt}}'],
    { encoding: "utf8", windowsHide: true },
  );
  if (inspected.status === 0) {
    volumes.push(parseVolumeInspect(volume, inspected.stdout));
  }
  return { containers, volumes };
}

// One `docker volume inspect` line: project label, owner-root label, creation time, tab-separated.
// Only the line ending is stripped: a volume with no labels prints empty leading fields, and trimming
// them would shift the creation time into the project label (review M1).
export function parseVolumeInspect(volume: string, stdout: string): ObservedProject["volumes"][number] {
  const [owner = "", ownerRoot = "", createdAt = ""] = stdout.replace(/\r?\n$/, "").split("\t");
  return { name: volume, project: label(owner), ownerRoot: label(ownerRoot), createdAt: label(createdAt.trim()) };
}

function recordPath(env: EnvironmentFile): string {
  return path.join(path.dirname(env.file), `${env.name}.owner.local.json`);
}

function readRecord(env: EnvironmentFile): OwnerRecord | null {
  const file = recordPath(env);
  return existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as OwnerRecord) : null;
}

async function registry(): Promise<EnvironmentFile[]> {
  const environments = await loadEnvironments(ENVIRONMENTS);
  assertRegistry(environments);
  return environments;
}

async function leadEnvironment(name: string): Promise<EnvironmentFile> {
  const env = findEnvironment(await registry(), name);
  if (env.reservation.project === INTEGRATOR_PROJECT) {
    throw new ReservationError("a lead checkout does not operate the integrator stack");
  }
  assertLeadReservation(env.reservation);
  return env;
}

function runningContainers(project: string): number {
  return run("docker", ["ps", "--filter", `label=com.docker.compose.project=${project}`, "-q"])
    .split(/\r?\n/)
    .filter((line) => line.trim()).length;
}

function requireMemory(): void {
  const free = os.freemem();
  if (free < MIN_FREE_BYTES) {
    throw new ReservationError(`only ${(free / 2 ** 30).toFixed(2)} GiB free; 1.5 GiB required`);
  }
}

export async function check(name: string): Promise<EnvironmentFile> {
  const env = await leadEnvironment(name);
  if (runningContainers(env.reservation.project) === 0) {
    for (const [service, value] of Object.entries(env.reservation.ports)) {
      if (await portOpen(value)) {
        throw new ReservationError(`port ${service} ${value} is already in use`);
      }
    }
  }
  return env;
}

function requireConfirm(name: string, rest: readonly string[], command: string): void {
  const at = rest.indexOf("--confirm");
  if (at < 0 || rest[at + 1] !== name) {
    throw new ReservationError(`${command} needs --confirm ${name}`);
  }
}

function integratorRecordPath(): string {
  return path.join(ENVIRONMENTS, "integrator.owner.local.json");
}

function readIntegratorRecord(): IntegratorRecord | null {
  const file = integratorRecordPath();
  return existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as IntegratorRecord) : null;
}

// Lead ownership records in this checkout, and lead-project containers created from it.
export function leadFootprint(): LeadFootprint {
  const ownerRecords = existsSync(ENVIRONMENTS)
    ? readdirSync(ENVIRONMENTS).filter((name) => name.endsWith(".owner.local.json") && name !== "integrator.owner.local.json")
    : [];
  const leadContainers = run("docker", [
    "ps",
    "-a",
    "--filter",
    "label=com.docker.compose.project",
    "--format",
    '{{.Names}}\t{{.Label "com.docker.compose.project"}}\t{{.Label "com.docker.compose.project.working_dir"}}\t{{.Label "seats.owner_root"}}',
  ])
    .split(/\r?\n/)
    .filter((line) => line.trim())
    .map((line) => line.split("\t"))
    .filter(([, project = "", workingDir = "", ownerRoot = ""]) => {
      if (!project.startsWith("seats-") || project === INTEGRATOR_PROJECT) return false;
      const root = label(ownerRoot) && ownerRoot !== UNRECORDED_OWNER ? ownerRoot : workingDir;
      return Boolean(root) && sameRoot(root, LOCAL_ROOT);
    })
    .map(([name = ""]) => name);
  return { ownerRecords, leadContainers };
}

function flag(rest: readonly string[], name: string): string | undefined {
  const at = rest.indexOf(name);
  return at >= 0 ? rest[at + 1] : undefined;
}

// Review F1: who may run integrator mode is named by this checkout's committed integrator.env
// (never by SEATS_ENVIRONMENTS_DIR, which only redirects refusal tests to throwaway env files).
export function expectedIntegrator() {
  return integratorIdentityFromEnv(parseEnv(readFileSync(path.join(LOCAL_ROOT, "environments", "integrator.env"), "utf8")));
}

// The real path of this checkout's Seats-Bts root and the branch Git has checked out there.
export function checkoutIdentity(): { checkout: string; branch: string | null } {
  const root = path.resolve(LOCAL_ROOT, "..", "..");
  const checkout = existsSync(root) ? realpathSync.native(root) : root;
  const result = spawnSync("git", ["-C", checkout, "rev-parse", "--abbrev-ref", "HEAD"], { encoding: "utf8", windowsHide: true });
  const branch = result.status === 0 ? result.stdout.trim() : null;
  return { checkout, branch: branch && branch !== "HEAD" ? branch : null };
}

function integratorAdoptionPath(): string {
  return path.join(ENVIRONMENTS, "integrator-volume.owner.local.json");
}

function readIntegratorAdoption(): IntegratorVolumeAdoption | null {
  const file = integratorAdoptionPath();
  return existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as IntegratorVolumeAdoption) : null;
}

async function integratorMain(argv: readonly string[]): Promise<number> {
  const [command, ...rest] = argv;
  const positional = rest.filter((value, index) => !value.startsWith("--") && !(rest[index - 1] ?? "").startsWith("--"));
  if (positional.some((value) => value !== INTEGRATOR_PROJECT)) {
    throw new ReservationError(`integrator mode operates only ${INTEGRATOR_PROJECT}, never a lead project (${positional.join(", ")})`);
  }
  const env = findEnvironment(await registry(), "integrator");
  assertIntegratorReservation(env.reservation);
  assertIntegratorIdentity(expectedIntegrator(), checkoutIdentity());
  const dryRun = rest.includes("--dry-run");
  if (command === "init") {
    requireConfirm(INTEGRATOR_PROJECT, rest, "integrator init");
    const seat = flag(rest, "--seat") ?? "";
    if (!/^[A-Z]{2,8}-R\d{2,}\.T\d+\.INT\d+$/.test(seat)) throw new ReservationError("integrator init needs --seat <run>.<term>.INT<n>");
    assertNoLeadFootprint(leadFootprint());
    const record: IntegratorRecord = {
      role: "integrator",
      project: env.reservation.project,
      volume: env.reservation.volume,
      ownerRoot: LOCAL_ROOT,
      seat,
      createdAt: new Date().toISOString(),
    };
    if (!dryRun) writeFileSync(integratorRecordPath(), `${JSON.stringify(record, null, 2)}\n`, { flag: "wx" });
    process.stdout.write(`${JSON.stringify({ integrator_record: record, dry_run: dryRun })}\n`);
    return 0;
  }
  if (command === "reset" || command === "adopt") {
    assertIntegratorResetConfirmed(env.reservation, flag(rest, "--confirm"), flag(rest, "--confirm-volume"));
  }
  const observed = observeProject(env.reservation.project, env.reservation.volume);
  assertIntegratorOperator(env.reservation, LOCAL_ROOT, readIntegratorRecord(), observed, readIntegratorAdoption(), command === "adopt");
  if (command === "adopt") {
    // Reviews N6 and M2: record an unlabelled integration volume once, bound to its creation time,
    // with or without containers running it.
    const adoption: IntegratorVolumeAdoption = integratorAdoption(env.reservation, LOCAL_ROOT, observed);
    if (!dryRun) writeFileSync(integratorAdoptionPath(), `${JSON.stringify({ ...adoption, adoptedAt: new Date().toISOString() }, null, 2)}\n`, { flag: "wx" });
    process.stdout.write(`${JSON.stringify({ integrator_adopted: adoption, dry_run: dryRun })}\n`);
    return 0;
  }
  let args: string[];
  if (command === "up") {
    if (runningContainers(env.reservation.project) === 0) {
      for (const [service, value] of Object.entries(env.reservation.ports)) {
        if (await portOpen(value)) throw new ReservationError(`port ${service} ${value} is already in use`);
      }
    }
    requireMemory();
    const services = (flag(rest, "--services") ?? "").split(",").filter((service) => /^[a-z]+$/.test(service));
    args = ["up", "-d", "--build", "--wait", ...services];
  } else if (command === "down") {
    args = ["down", "--remove-orphans"];
  } else if (command === "migrate") {
    requireMemory();
    args = ["run", "--rm", "--build", "migrate"];
  } else if (command === "reset") {
    if (env.values.KEEP_VOLUME !== "false") {
      const database = env.reservation.database;
      const user = env.values.POSTGRES_USER ?? "";
      if (!/^[a-z_][a-z0-9_]*$/.test(database) || !/^[a-z_][a-z0-9_]*$/.test(user)) {
        throw new ReservationError("database and user must be plain identifiers");
      }
      const plans = [`DROP DATABASE IF EXISTS ${database} WITH (FORCE)`, `CREATE DATABASE ${database} OWNER ${user}`].map((statement) => [
        "exec", "-T", "postgres", "psql", "-v", "ON_ERROR_STOP=1", "-U", user, "-d", "postgres", "-c", statement,
      ]);
      if (dryRun) {
        process.stdout.write(`${JSON.stringify({ integrator: command, dry_run: true, compose: plans })}\n`);
        return 0;
      }
      for (const plan of plans) {
        const code = compose(env, plan, true);
        if (code !== 0) return code;
      }
      return 0;
    }
    args = ["down", "-v", "--remove-orphans"];
  } else {
    throw new ReservationError(`unknown integrator command ${command ?? ""}`);
  }
  if (dryRun) {
    process.stdout.write(`${JSON.stringify({ integrator: command, dry_run: true, compose: [args] })}\n`);
    return 0;
  }
  return compose(env, args, true);
}

async function main(argv: readonly string[]): Promise<number> {
  if (argv[0] === "--integrator") {
    return integratorMain(argv.slice(1));
  }
  const [command, name, ...rest] = argv;
  if (command === "ls") {
    process.stdout.write(run("docker", ["compose", "ls", "-a"]));
    return 0;
  }
  if (!command || !name) {
    throw new ReservationError("usage: stack.ts <check|up|down|reset|adopt> <name> [--confirm <name>] [--services a,b]");
  }
  if (command === "check") {
    const env = await check(name);
    process.stdout.write(`${JSON.stringify({ ok: true, project: env.reservation.project, ports: env.reservation.ports })}\n`);
    return 0;
  }
  if (command === "up") {
    const env = await check(name);
    // An existing stack or volume from another checkout is never taken over by a second `up`.
    const observed = observeProject(env.reservation.project, env.reservation.volume);
    assertUpTarget(name, env.reservation, LOCAL_ROOT, observed);
    const volume = observed.volumes[0];
    if (volume && (!volume.ownerRoot || volume.ownerRoot === UNRECORDED_OWNER) && readRecord(env) === null) {
      process.stderr.write(`note: volume ${volume.name} has no ownership record; run 'stack adopt ${name} --confirm ${name}' while this checkout runs it\n`);
    }
    requireMemory();
    const at = rest.indexOf("--services");
    const services = at >= 0 ? (rest[at + 1] ?? "").split(",").filter((service) => /^[a-z]+$/.test(service)) : [];
    return compose(env, ["up", "-d", "--build", "--wait", ...services], true);
  }
  if (command === "down") {
    const env = await leadEnvironment(name);
    assertDownTarget(name, env.reservation, LOCAL_ROOT, observeProject(env.reservation.project, env.reservation.volume));
    return compose(env, ["down", "--remove-orphans"], true);
  }
  if (command === "adopt") {
    requireConfirm(name, rest, "adopt");
    const env = await leadEnvironment(name);
    const observed = observeProject(env.reservation.project, env.reservation.volume);
    const volume = observed.volumes[0];
    if (!volume?.createdAt) throw new ReservationError(`volume ${env.reservation.volume} does not exist`);
    if (volume.ownerRoot && volume.ownerRoot !== UNRECORDED_OWNER) {
      throw new ReservationError(`volume ${volume.name} already carries an ownership label; nothing to adopt`);
    }
    const running = runningContainers(env.reservation.project);
    if (running === 0) throw new ReservationError("adopt needs this checkout's containers running the volume");
    assertDownTarget(name, env.reservation, LOCAL_ROOT, observed);
    if (observed.containers.some((container) => !container.workingDir || !sameRoot(container.workingDir, LOCAL_ROOT))) {
      throw new ReservationError("a container of this project was not started from this checkout");
    }
    const record: OwnerRecord = { project: env.reservation.project, volume: volume.name, volumeCreatedAt: volume.createdAt, ownerRoot: LOCAL_ROOT };
    writeFileSync(recordPath(env), `${JSON.stringify({ ...record, adoptedAt: new Date().toISOString() }, null, 2)}\n`, { flag: "wx" });
    process.stdout.write(`${JSON.stringify({ adopted: record })}\n`);
    return 0;
  }
  if (command === "reset") {
    requireConfirm(name, rest, "reset");
    const env = await leadEnvironment(name);
    assertResetTarget(name, env.reservation, LOCAL_ROOT, observeProject(env.reservation.project, env.reservation.volume), readRecord(env));
    if (env.values.KEEP_VOLUME !== "false") {
      // A kept volume (seats-d01-pg, T2-001; the template default) loses only its database.
      const database = env.reservation.database;
      const user = env.values.POSTGRES_USER ?? "";
      if (!/^[a-z_][a-z0-9_]*$/.test(database) || !/^[a-z_][a-z0-9_]*$/.test(user)) {
        throw new ReservationError("database and user must be plain identifiers");
      }
      for (const statement of [`DROP DATABASE IF EXISTS ${database} WITH (FORCE)`, `CREATE DATABASE ${database} OWNER ${user}`]) {
        const code = compose(env, ["exec", "-T", "postgres", "psql", "-v", "ON_ERROR_STOP=1", "-U", user, "-d", "postgres", "-c", statement], true);
        if (code !== 0) {
          return code;
        }
      }
      return 0;
    }
    return compose(env, ["down", "-v", "--remove-orphans"], true);
  }
  throw new ReservationError(`unknown command ${command}`);
}

const entry = process.argv[1];
if (entry && import.meta.url === pathToFileURL(path.resolve(entry)).href) {
  main(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (error: unknown) => {
      process.stderr.write(`${error instanceof Error ? `${error.name}: ${error.message}` : String(error)}\n`);
      process.exit(2);
    },
  );
}
