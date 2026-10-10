// Two-stack isolation proof. Requires the two stacks named in SEATS_ISOLATION_STACKS (default
// "seats-d01,seats-wp01-alt") to be running at the same time (stack.ts up for each). Database
// names, sink labels and ports come from their env files (SEATS_ENVIRONMENTS_DIR may point
// elsewhere). Shows two Compose projects with distinct networks, volumes, databases and
// ports; a sentinel written to one stack's PostgreSQL and sink is absent from the other; a
// conflicting port reservation and foreign resets are refused before Docker is touched.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { copyFile, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { findEnvironment, loadEnvironments } from "./reservation.ts";

const here = path.dirname(fileURLToPath(import.meta.url));
const environments = process.env.SEATS_ENVIRONMENTS_DIR ?? path.join(here, "..", "environments");
const stackCli = path.join(here, "stack.ts");
const seatsBts = path.resolve(here, "..", "..", "..");
const STACKS = (process.env.SEATS_ISOLATION_STACKS ?? "seats-d01,seats-wp01-alt").split(",").map((name) => name.trim());
if (STACKS.length !== 2 || STACKS[0] === STACKS[1]) {
  throw new Error("SEATS_ISOLATION_STACKS must name two different stacks");
}

function docker(...args: string[]): string {
  const result = spawnSync("docker", args, { encoding: "utf8", windowsHide: true });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.trim();
}

function cli(args: string[], extraEnv: Record<string, string> = {}) {
  return spawnSync(process.execPath, ["--import", "tsx", stackCli, ...args], {
    cwd: seatsBts,
    encoding: "utf8",
    windowsHide: true,
    env: { ...process.env, ...extraEnv },
  });
}

async function stack(name: string) {
  return findEnvironment(await loadEnvironments(environments), name);
}

test("both projects run at once with distinct networks, volumes, databases and ports", async () => {
  const projects = docker("compose", "ls", "--format", "json");
  const running = (JSON.parse(projects) as { Name: string; Status: string }[]).filter((entry) => STACKS.includes(entry.Name));
  assert.equal(running.length, 2, projects);
  for (const entry of running) {
    assert.match(entry.Status, /running\(5\)/);
  }
  const seen = { networks: new Set<string>(), volumes: new Set<string>(), databases: new Set<string>(), ports: new Set<number>() };
  for (const name of STACKS) {
    const env = await stack(name);
    const network = JSON.parse(docker("network", "inspect", env.reservation.network)) as { Labels: Record<string, string> }[];
    assert.equal(network[0]?.Labels["com.docker.compose.project"], name);
    const volume = JSON.parse(docker("volume", "inspect", env.reservation.volume)) as { Labels: Record<string, string> }[];
    assert.equal(volume[0]?.Labels["com.docker.compose.project"], name);
    const published = docker("ps", "--filter", `label=com.docker.compose.project=${name}`, "--format", "{{.Ports}}");
    for (const value of Object.values(env.reservation.ports)) {
      assert.ok(published.includes(`127.0.0.1:${value}->`), `${name} publishes ${value} on loopback`);
      seen.ports.add(value);
    }
    assert.ok(!/0\.0\.0\.0:/.test(published), `${name} publishes nothing on all interfaces`);
    seen.networks.add(env.reservation.network);
    seen.volumes.add(env.reservation.volume);
    seen.databases.add(env.reservation.database);
  }
  assert.equal(seen.networks.size, 2);
  assert.equal(seen.volumes.size, 2);
  assert.equal(seen.databases.size, 2);
  assert.equal(seen.ports.size, 8);
});

test("a sentinel written to one stack's database and sink is absent from the other", async () => {
  const [left, right] = await Promise.all(STACKS.map((name) => stack(name)));
  const sentinel = randomUUID();
  const ownerUrl = (env: Awaited<ReturnType<typeof stack>>) => env.values.DATABASE_URL ?? "";
  const leftDb = new pg.Client({ connectionString: ownerUrl(left!) });
  const rightDb = new pg.Client({ connectionString: ownerUrl(right!) });
  await leftDb.connect();
  await rightDb.connect();
  try {
    await leftDb.query("INSERT INTO tenant (tenant_id, name, timezone) VALUES ($1, 'Isolation sentinel ward', 'America/Denver')", [sentinel]);
    const inLeft = await leftDb.query("SELECT 1 FROM tenant WHERE tenant_id = $1", [sentinel]);
    const inRight = await rightDb.query("SELECT 1 FROM tenant WHERE tenant_id = $1", [sentinel]);
    assert.equal(inLeft.rowCount, 1);
    assert.equal(inRight.rowCount, 0);
    const leftName = (await leftDb.query<{ db: string }>("SELECT current_database() AS db")).rows[0]?.db;
    const rightName = (await rightDb.query<{ db: string }>("SELECT current_database() AS db")).rows[0]?.db;
    assert.deepEqual([leftName, rightName], [left!.reservation.database, right!.reservation.database]);
  } finally {
    await leftDb.query("DELETE FROM tenant WHERE tenant_id = $1", [sentinel]);
    await leftDb.end();
    await rightDb.end();
  }
  const sink = (env: Awaited<ReturnType<typeof stack>>) => `http://127.0.0.1:${env.reservation.ports.sink}`;
  const posted = await fetch(`${sink(right!)}/messages`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ channel: "isolation", sentinel }),
  });
  assert.equal(posted.status, 201);
  const has = async (env: Awaited<ReturnType<typeof stack>>) => {
    const body = (await (await fetch(`${sink(env)}/messages`)).json()) as { label: string; messages: { message: { sentinel?: string } }[] };
    return { label: body.label, found: body.messages.some((entry) => entry.message.sentinel === sentinel) };
  };
  assert.deepEqual(await has(right!), { label: right!.reservation.project, found: true });
  assert.deepEqual(await has(left!), { label: left!.reservation.project, found: false });
});

test("each stack's API answers from its own database", async () => {
  for (const name of STACKS) {
    const env = await stack(name);
    const response = await fetch(`http://127.0.0.1:${env.reservation.ports.web}/v1/ready`);
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { ready: true, service: "api", database: "ok" });
  }
});

test("a conflicting port reservation is refused before Docker starts anything", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "seats-conflict-"));
  const [first, second] = await Promise.all(STACKS.map((name) => stack(name)));
  const busyApi = first!.reservation.ports.api;
  const conflict = (await readFile(second!.file, "utf8"))
    .split(second!.reservation.project).join("seats-wp01-conflict")
    .split(second!.reservation.database).join("seats_wp01_conflict")
    .replace(/^WEB_PORT=\d+$/m, "WEB_PORT=3280")
    .replace(/^API_PORT=\d+$/m, `API_PORT=${busyApi}`)
    .replace(/^SINK_PORT=\d+$/m, "SINK_PORT=3282")
    .replace(/^POSTGRES_PORT=\d+$/m, "POSTGRES_PORT=5520");
  await writeFile(path.join(dir, "seats-wp01-conflict.env"), conflict);
  const live = cli(["up", "seats-wp01-conflict"], { SEATS_ENVIRONMENTS_DIR: dir });
  assert.equal(live.status, 2, live.stdout);
  assert.match(live.stderr, new RegExp(`port api ${busyApi} is already in use`));
  await copyFile(first!.file, path.join(dir, `${first!.name}.env`));
  const registry = cli(["up", "seats-wp01-conflict"], { SEATS_ENVIRONMENTS_DIR: dir });
  assert.equal(registry.status, 2);
  assert.match(registry.stderr, new RegExp(`port ${busyApi} is reserved by both`));
  assert.equal(docker("ps", "-a", "--filter", "label=com.docker.compose.project=seats-wp01-conflict", "-q"), "");
});

test("reset refuses the integrator and any project this checkout does not hold", async () => {
  const [first] = await Promise.all(STACKS.map((name) => stack(name)));
  const integrator = cli(["reset", "integrator", "--confirm", "integrator"]);
  assert.equal(integrator.status, 2);
  assert.match(integrator.stderr, /does not operate the integrator stack/);
  const byProject = cli(["reset", "seats-int", "--confirm", "seats-int"]);
  assert.equal(byProject.status, 2);
  assert.match(byProject.stderr, /no environment seats-int\.env in this checkout/);
  const foreign = cli(["reset", "seats-d02", "--confirm", "seats-d02"]);
  assert.equal(foreign.status, 2);
  assert.match(foreign.stderr, /no environment seats-d02\.env in this checkout/);
  const unconfirmed = cli(["reset", first!.name]);
  assert.equal(unconfirmed.status, 2);
  assert.match(unconfirmed.stderr, new RegExp(`reset needs --confirm ${first!.name}`));
});
