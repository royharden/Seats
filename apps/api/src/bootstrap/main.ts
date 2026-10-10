import { systemClock } from "@seats/shared";
import pg from "pg";
import { buildServer } from "./server.ts";

const forbidden = new Set([3100, 3101, 3102, 5433]);
const port = Number(process.env.API_PORT ?? "3201");
const host = process.env.API_HOST ?? "127.0.0.1";
const connectionString = process.env.APP_DATABASE_URL;
if (!Number.isInteger(port) || forbidden.has(port)) {
  throw new Error(`refusing API port ${port}`);
}
if (!connectionString) {
  throw new Error("APP_DATABASE_URL is required");
}
const pool = new pg.Pool({ connectionString, max: 4 });
const app = await buildServer(pool, systemClock());
await app.listen({ host, port });
process.stdout.write(`${JSON.stringify({ service: "api", host, port })}\n`);
