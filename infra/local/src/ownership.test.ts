// Multi-checkout ownership proof (review F3). Checkout A (this one) creates the throwaway project
// seats-wp01-own (postgres only, loopback 3290/3291/3292/5510 reserved for this check). Checkout B is a second
// root (a copy of infra/local, as every checkout carries every lead's env file). B must refuse
// `down` and `reset` while A's stack runs, after it is stopped, and when only its volume is left;
// A's own reset then removes it. Requires an explicitly authorized owned disposable Docker target.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cp, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { after, before } from "node:test";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const localRoot = path.resolve(here, "..");
const seatsBts = path.resolve(localRoot, "..", "..");
const PROJECT = "seats-wp01-own";
const VOLUME = `${PROJECT}-pg`;
const ENV = [
  `COMPOSE_PROJECT_NAME=${PROJECT}`,
  `COMPOSE_NETWORK_NAME=${PROJECT}`,
  `COMPOSE_VOLUME_NAME=${VOLUME}`,
  "POSTGRES_USER=seats_wp01_own",
  "POSTGRES_PASSWORD=seats_wp01_own_local_fixture",
  "POSTGRES_DB=seats_wp01_own",
  "APP_PASSWORD=seats_app_own_local_fixture",
  "WORKER_PASSWORD=seats_worker_own_local_fixture",
  "SEATS_ENV=local",
  "KEEP_VOLUME=false",
  "WEB_PORT=3290",
  "API_PORT=3291",
  "SINK_PORT=3292",
  "POSTGRES_PORT=5510",
].join("\n");

let envA = "";
let rootB = "";

function docker(...args: string[]) {
  return spawnSync("docker", args, { encoding: "utf8", windowsHide: true });
}

function cli(stackScript: string, envDir: string, ...args: string[]) {
  return spawnSync(process.execPath, ["--import", "tsx", stackScript, ...args], {
    cwd: seatsBts,
    encoding: "utf8",
    windowsHide: true,
    env: { ...process.env, SEATS_ENVIRONMENTS_DIR: envDir },
  });
}

const fromA = (...args: string[]) => cli(path.join(here, "stack.ts"), envA, ...args);
const fromB = (...args: string[]) => cli(path.join(rootB, "src", "stack.ts"), path.join(rootB, "environments"), ...args);
const composeA = (...args: string[]) =>
  spawnSync("docker", ["compose", "-p", PROJECT, "--env-file", path.join(envA, `${PROJECT}.env`), "-f", path.join(localRoot, "compose.yaml"), ...args], {
    encoding: "utf8",
    windowsHide: true,
    env: { ...process.env, SEATS_OWNER_ROOT: localRoot },
  });
const volumeExists = () => docker("volume", "inspect", VOLUME).status === 0;

before(async () => {
  envA = await mkdtemp(path.join(tmpdir(), "seats-own-a-"));
  await writeFile(path.join(envA, `${PROJECT}.env`), ENV);
  rootB = await mkdtemp(path.join(tmpdir(), "seats-own-b-"));
  await cp(path.join(localRoot, "src"), path.join(rootB, "src"), { recursive: true });
  await cp(path.join(localRoot, "compose.yaml"), path.join(rootB, "compose.yaml"));
  await mkdir(path.join(rootB, "environments"));
  await writeFile(path.join(rootB, "environments", `${PROJECT}.env`), ENV);
  assert.equal(volumeExists(), false, `${VOLUME} already exists; refusing to reuse it`);
  const up = fromA("up", PROJECT, "--services", "postgres");
  assert.equal(up.status, 0, up.stderr);
});

after(async () => {
  composeA("down", "-v", "--remove-orphans");
  await rm(envA, { recursive: true, force: true });
  await rm(rootB, { recursive: true, force: true });
});

test("A's containers and volume carry A's ownership label", () => {
  // what_bug_this_catches: resources created without the create-time ownership record.
  const volumeLabel = docker("volume", "inspect", VOLUME, "--format", '{{index .Labels "seats.owner_root"}}').stdout.trim();
  assert.equal(path.resolve(volumeLabel).toLowerCase(), localRoot.toLowerCase());
  const containerLabel = docker("ps", "--filter", `label=com.docker.compose.project=${PROJECT}`, "--format", '{{.Label "seats.owner_root"}}').stdout.trim();
  assert.equal(path.resolve(containerLabel).toLowerCase(), localRoot.toLowerCase());
});

test("a second checkout cannot down or reset A's running stack", () => {
  // what_bug_this_catches: any checkout carrying the env file stopping or wiping another lead's stack.
  const down = fromB("down", PROJECT);
  assert.equal(down.status, 2, down.stdout);
  assert.match(down.stderr, /was created from/);
  const reset = fromB("reset", PROJECT, "--confirm", PROJECT);
  assert.equal(reset.status, 2, reset.stdout);
  assert.match(reset.stderr, /was created from/);
  assert.equal(volumeExists(), true);
});

test("a second checkout cannot reset A's stopped stack or its bare volume", () => {
  // what_bug_this_catches: ownership read only from running containers (the reviewed defect).
  assert.equal(composeA("stop").status, 0);
  const stopped = fromB("reset", PROJECT, "--confirm", PROJECT);
  assert.equal(stopped.status, 2);
  assert.match(stopped.stderr, /was created from/);
  const stoppedDown = fromB("down", PROJECT);
  assert.equal(stoppedDown.status, 2);
  assert.equal(composeA("rm", "-f").status, 0);
  const bare = fromB("reset", PROJECT, "--confirm", PROJECT);
  assert.equal(bare.status, 2);
  assert.match(bare.stderr, new RegExp(`volume ${VOLUME} was created from`));
  assert.equal(volumeExists(), true);
});

test("the owning checkout's reset removes its own volume", () => {
  // what_bug_this_catches: ownership checks so strict that the owner cannot reset either.
  const reset = fromA("reset", PROJECT, "--confirm", PROJECT);
  assert.equal(reset.status, 0, reset.stderr);
  assert.equal(volumeExists(), false);
});
