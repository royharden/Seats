import { readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadRuntimeConfig, systemClock } from "@seats/shared";
import pg from "pg";
import { createAuth, type OtpSender } from "./auth.ts";
import { buildServer } from "./server.ts";

const forbidden = new Set([3100, 3101, 3102, 5433, 3300]);
const port = Number(process.env.API_PORT ?? "3201");
const host = process.env.API_HOST ?? "127.0.0.1";
if (!Number.isInteger(port) || forbidden.has(port)) {
  throw new Error(`refusing API port ${port}`);
}
const config = loadRuntimeConfig(process.env, "APP_DATABASE_URL");

function otpSender(): OtpSender {
  const sink = process.env.SINK_URL;
  if (config.environment === "production" || !sink) {
    // No live SMS adapter is authorized yet; production refuses to boot rather than drop codes.
    throw new Error("no OTP delivery adapter: live SMS is not configured or authorized");
  }
  return {
    async sendOtp(to, code) {
      const response = await fetch(new URL("/messages", sink), {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ channel: "sms-otp", to, body: `Seats sign-in code ${code}`, delivery: "mock" }),
      });
      if (!response.ok) {
        throw new Error(`sink refused OTP: ${response.status}`);
      }
    },
  };
}

const pool = new pg.Pool({ connectionString: config.databaseUrl, max: 4 });
const auth = createAuth({
  pool,
  secret: config.authSecret,
  publicOrigin: config.publicBaseUrl,
  otp: otpSender(),
  secureCookies: config.environment === "production",
});
// /ready requires every migration this build ships; application start never migrates.
const migrationsDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "..", "packages", "db", "migrations");
const requiredMigrations = readdirSync(migrationsDir).filter((name) => name.endsWith(".sql")).map((name) => name.replace(/\.sql$/, "")).sort();
const app = await buildServer({ pool, clock: systemClock(), auth, publicOrigin: config.publicBaseUrl, requiredMigrations });
await app.listen({ host, port });
process.stdout.write(`${JSON.stringify({ service: "api", host, port, environment: config.environment })}\n`);
