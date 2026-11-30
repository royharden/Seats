// Real production-mode boots of the API and worker entry points (review F2): each denied or
// placeholder base URL stops the process at configuration, before any database, provider or port.
// The control shows a clean production config gets past configuration and stops later, at the
// missing live OTP adapter, so the refusals are not just "everything fails".
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const seatsBts = path.resolve(here, "..", "..", "..");
const API = path.join(seatsBts, "apps", "api", "src", "bootstrap", "main.ts");
const WORKER = path.join(seatsBts, "apps", "worker", "src", "main.ts");

const productionApi = {
  SEATS_ENV: "production",
  APP_DATABASE_URL: "postgres://seats_app:k8Vq2nW7pLx4Rz9T@db.internal.riverside-rides.org:5432/seats",
  PUBLIC_BASE_URL: "https://riverside-rides.org",
  AUTH_SECRET: "q7N2vX9pL4rT8wZ3mK6bY1cF5hJ0dS2e",
  API_PORT: "3201",
};

function boot(entry: string, env: Record<string, string>) {
  const clean: Record<string, string> = {};
  for (const key of ["PATH", "Path", "SystemRoot", "TEMP", "TMP", "HOME", "USERPROFILE", "APPDATA", "LOCALAPPDATA"]) {
    const value = process.env[key];
    if (value !== undefined) clean[key] = value;
  }
  return spawnSync(process.execPath, ["--import", "tsx", entry], {
    cwd: seatsBts,
    encoding: "utf8",
    windowsHide: true,
    timeout: 60_000,
    env: { ...clean, ...env },
  });
}

test("control: a clean production API config passes configuration and refuses an implicit account entry policy", () => {
  // what_bug_this_catches: a boot test where every config fails, which would prove no refusal.
  const result = boot(API, productionApi);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /Explicit local account entry policy required/);
  assert.doesNotMatch(result.stdout, /Server listening/);
  assert.doesNotMatch(result.stderr, /ConfigError/);
});

const deniedBases = [
  "https://seats.up.railway.app",
  "https://seats-rides.up.railway.app",
  "https://replace-with-host.example.com",
  "https://localhost",
];

for (const base of deniedBases) {
  test(`production API boot refuses PUBLIC_BASE_URL ${base}`, () => {
    // what_bug_this_catches: a real process booting toward someone else's site or a placeholder.
    const result = boot(API, { ...productionApi, PUBLIC_BASE_URL: base });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /ConfigError: PUBLIC_BASE_URL/);
    assert.doesNotMatch(result.stderr, /OTP delivery adapter/);
  });
}

test("production worker boot refuses each denied base URL and a missing one", () => {
  // what_bug_this_catches: the worker skipping the shared base-URL check.
  const worker = {
    SEATS_ENV: "production",
    WORKER_DATABASE_URL: "postgres://seats_worker:k8Vq2nW7pLx4Rz9T@db.internal.riverside-rides.org:5432/seats",
  };
  for (const base of ["https://seats.up.railway.app", "https://seats-rides.up.railway.app"]) {
    const result = boot(WORKER, { ...worker, PUBLIC_BASE_URL: base });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /ConfigError: PUBLIC_BASE_URL host .* is denied/);
  }
  const missing = boot(WORKER, worker);
  assert.notEqual(missing.status, 0);
  assert.match(missing.stderr, /ConfigError: PUBLIC_BASE_URL is required/);
});

test("an API boot with no SEATS_ENV fails closed", () => {
  // what_bug_this_catches: production checks silently skipped when the deployment omits SEATS_ENV.
  const { SEATS_ENV: _omitted, ...rest } = productionApi;
  const result = boot(API, { ...rest, PUBLIC_BASE_URL: "https://seats.up.railway.app" });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /ConfigError: SEATS_ENV is required/);
});
