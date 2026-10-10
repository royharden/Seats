import assert from "node:assert/strict";
import test from "node:test";
import { ConfigError, DENIED_PUBLIC_HOSTS, loadRuntimeConfig, loadWorkerConfig } from "./config.ts";

// A production-shaped config with no placeholder. It must load, or every refusal below proves nothing.
const valid = {
  SEATS_ENV: "production",
  APP_DATABASE_URL: "postgres://seats_app:k8Vq2nW7pLx4Rz9T@db.internal.riverside-rides.org:5432/seats",
  PUBLIC_BASE_URL: "https://riverside-rides.org",
  AUTH_SECRET: "q7N2vX9pL4rT8wZ3mK6bY1cF5hJ0dS2e",
};

test("control: a complete production config loads", () => {
  // what_bug_this_catches: a check so strict that nothing loads, which would make every refusal vacuous.
  const config = loadRuntimeConfig(valid, "APP_DATABASE_URL");
  assert.equal(config.environment, "production");
  assert.equal(config.publicBaseUrl, "https://riverside-rides.org");
});

test("local stacks may use fixture values", () => {
  // what_bug_this_catches: production refusals leaking into local development.
  const config = loadRuntimeConfig(
    {
      SEATS_ENV: "local",
      APP_DATABASE_URL: "postgres://seats_app:seats_app_local_fixture@postgres:5432/seats_d01",
      PUBLIC_BASE_URL: "http://127.0.0.1:3200",
      AUTH_SECRET: "seats-d01-local-fixture-auth-secret-not-for-production",
    },
    "APP_DATABASE_URL",
  );
  assert.equal(config.environment, "local");
});

const refusals: [string, Record<string, string>][] = [
  ["placeholder base host", { PUBLIC_BASE_URL: "https://replace-with-host.seats.app" }],
  ["example.com base", { PUBLIC_BASE_URL: "https://example.com" }],
  ["loopback base", { PUBLIC_BASE_URL: "https://127.0.0.1:3200" }],
  ["localhost base", { PUBLIC_BASE_URL: "https://localhost" }],
  ["http base", { PUBLIC_BASE_URL: "http://riverside-rides.org" }],
  ["unrelated live site", { PUBLIC_BASE_URL: "https://seats.up.railway.app" }],
  ["unrelated live site, upper case with trailing dot", { PUBLIC_BASE_URL: "https://SEATS.up.railway.app./" }],
  ["planning-document placeholder", { PUBLIC_BASE_URL: "https://seats-rides.up.railway.app" }],
  ["planning-document placeholder with path", { PUBLIC_BASE_URL: "https://seats-rides.up.railway.app/legal/sms" }],
  ["missing base", { PUBLIC_BASE_URL: "" }],
  ["template database host", { APP_DATABASE_URL: "postgres://seats_app:k8Vq2nW7pLx4Rz9T@127.0.0.1:0/seats_dNN" }],
  ["compose database host", { APP_DATABASE_URL: "postgres://seats_app:k8Vq2nW7pLx4Rz9T@postgres:5432/seats" }],
  ["fixture database password", { APP_DATABASE_URL: "postgres://seats_app:seats_app_local_fixture@db.internal.riverside-rides.org:5432/seats" }],
  ["empty database password", { APP_DATABASE_URL: "postgres://seats_app@db.internal.riverside-rides.org:5432/seats" }],
  ["fixture auth secret", { AUTH_SECRET: "seats-d01-local-fixture-auth-secret-not-for-production" }],
  ["changeme auth secret", { AUTH_SECRET: "changeme-changeme-changeme-changeme-1" }],
  ["short auth secret", { AUTH_SECRET: "short" }],
];

for (const [name, override] of refusals) {
  test(`production refuses ${name}`, () => {
    // what_bug_this_catches: a live service booting on a placeholder, loopback or someone else's host.
    assert.throws(() => loadRuntimeConfig({ ...valid, ...override }, "APP_DATABASE_URL"), ConfigError);
  });
}

test("every denied host is refused for app and worker", () => {
  // what_bug_this_catches: the deny list applied to one service but not the other.
  assert.ok(DENIED_PUBLIC_HOSTS.length >= 2);
  for (const host of DENIED_PUBLIC_HOSTS) {
    assert.throws(() => loadRuntimeConfig({ ...valid, PUBLIC_BASE_URL: `https://${host}` }, "APP_DATABASE_URL"), /is denied/);
    assert.throws(
      () => loadWorkerConfig({ SEATS_ENV: "production", WORKER_DATABASE_URL: "postgres://seats_worker:k8Vq2nW7pLx4Rz9T@db.internal.riverside-rides.org:5432/seats", PUBLIC_BASE_URL: `https://${host}` }),
      /is denied/,
    );
  }
});

test("a missing or unknown SEATS_ENV fails closed", () => {
  // what_bug_this_catches: a deployment that omits SEATS_ENV silently skipping every production check (F5).
  const { SEATS_ENV: _omitted, ...withoutEnv } = valid;
  assert.throws(() => loadRuntimeConfig({ ...withoutEnv, PUBLIC_BASE_URL: "https://seats.up.railway.app" }, "APP_DATABASE_URL"), /SEATS_ENV is required/);
  assert.throws(() => loadRuntimeConfig({ ...valid, SEATS_ENV: "prod" }, "APP_DATABASE_URL"), ConfigError);
  assert.throws(() => loadWorkerConfig({ WORKER_DATABASE_URL: "postgres://seats_worker:x@db:5432/seats" }), /SEATS_ENV is required/);
});

test("production worker needs the shared base URL and refuses a mock sink and a loopback database", () => {
  // what_bug_this_catches: the worker building links without the one verified PUBLIC_BASE_URL (F6).
  const worker = {
    SEATS_ENV: "production",
    WORKER_DATABASE_URL: "postgres://seats_worker:k8Vq2nW7pLx4Rz9T@db.internal.riverside-rides.org:5432/seats",
    PUBLIC_BASE_URL: "https://riverside-rides.org",
  };
  assert.deepEqual(loadWorkerConfig(worker), {
    environment: "production",
    databaseUrl: worker.WORKER_DATABASE_URL,
    publicBaseUrl: "https://riverside-rides.org",
    sinkUrl: null,
  });
  const { PUBLIC_BASE_URL: _base, ...noBase } = worker;
  assert.throws(() => loadWorkerConfig(noBase), /PUBLIC_BASE_URL is required/);
  assert.throws(() => loadWorkerConfig({ ...worker, SINK_URL: "http://sink:3202" }), ConfigError);
  assert.throws(() => loadWorkerConfig({ ...worker, WORKER_DATABASE_URL: "postgres://seats_worker:k8Vq2nW7pLx4Rz9T@localhost:5432/seats" }), ConfigError);
});
