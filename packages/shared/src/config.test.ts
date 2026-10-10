import assert from "node:assert/strict";
import test from "node:test";
import { ConfigError, loadRuntimeConfig, loadWorkerConfig } from "./config.ts";

// A production-shaped config with no placeholder. It must load, or every refusal below proves nothing.
const valid = {
  SEATS_ENV: "production",
  APP_DATABASE_URL: "postgres://seats_app:k8Vq2nW7pLx4Rz9T@db.internal.seats.app:5432/seats",
  PUBLIC_ORIGIN: "https://riverside.seats.app",
  AUTH_SECRET: "q7N2vX9pL4rT8wZ3mK6bY1cF5hJ0dS2e",
};

test("control: a complete production config loads", () => {
  const config = loadRuntimeConfig(valid, "APP_DATABASE_URL");
  assert.equal(config.environment, "production");
  assert.equal(config.publicOrigin, "https://riverside.seats.app");
});

test("local stacks may use fixture values", () => {
  const config = loadRuntimeConfig(
    {
      SEATS_ENV: "local",
      APP_DATABASE_URL: "postgres://seats_app:seats_app_local_fixture@postgres:5432/seats_d01",
      PUBLIC_ORIGIN: "http://127.0.0.1:3200",
      AUTH_SECRET: "seats-d01-local-fixture-auth-secret-not-for-production",
    },
    "APP_DATABASE_URL",
  );
  assert.equal(config.environment, "local");
});

const refusals: [string, Record<string, string>][] = [
  ["placeholder origin host", { PUBLIC_ORIGIN: "https://replace-with-host.seats.app" }],
  ["example.com origin", { PUBLIC_ORIGIN: "https://example.com" }],
  ["loopback origin", { PUBLIC_ORIGIN: "https://127.0.0.1:3200" }],
  ["localhost origin", { PUBLIC_ORIGIN: "https://localhost" }],
  ["http origin", { PUBLIC_ORIGIN: "http://riverside.seats.app" }],
  ["template database host", { APP_DATABASE_URL: "postgres://seats_app:k8Vq2nW7pLx4Rz9T@127.0.0.1:0/seats_dNN" }],
  ["compose database host", { APP_DATABASE_URL: "postgres://seats_app:k8Vq2nW7pLx4Rz9T@postgres:5432/seats" }],
  ["fixture database password", { APP_DATABASE_URL: "postgres://seats_app:seats_app_local_fixture@db.internal.seats.app:5432/seats" }],
  ["empty database password", { APP_DATABASE_URL: "postgres://seats_app@db.internal.seats.app:5432/seats" }],
  ["fixture auth secret", { AUTH_SECRET: "seats-d01-local-fixture-auth-secret-not-for-production" }],
  ["changeme auth secret", { AUTH_SECRET: "changeme-changeme-changeme-changeme-1" }],
  ["short auth secret", { AUTH_SECRET: "short" }],
  ["missing origin", { PUBLIC_ORIGIN: "" }],
];

for (const [name, override] of refusals) {
  test(`production refuses ${name}`, () => {
    assert.throws(() => loadRuntimeConfig({ ...valid, ...override }, "APP_DATABASE_URL"), ConfigError);
  });
}

test("unknown SEATS_ENV is refused", () => {
  assert.throws(() => loadRuntimeConfig({ ...valid, SEATS_ENV: "prod" }, "APP_DATABASE_URL"), ConfigError);
});

test("production worker refuses a mock sink and a loopback database", () => {
  const worker = { SEATS_ENV: "production", WORKER_DATABASE_URL: "postgres://seats_worker:k8Vq2nW7pLx4Rz9T@db.internal.seats.app:5432/seats" };
  assert.equal(loadWorkerConfig(worker).sinkUrl, null);
  assert.throws(() => loadWorkerConfig({ ...worker, SINK_URL: "http://sink:3202" }), ConfigError);
  assert.throws(
    () => loadWorkerConfig({ ...worker, WORKER_DATABASE_URL: "postgres://seats_worker:k8Vq2nW7pLx4Rz9T@localhost:5432/seats" }),
    ConfigError,
  );
});
