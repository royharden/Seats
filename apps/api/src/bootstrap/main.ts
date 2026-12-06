import { readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadRuntimeConfig, loadTwilioVerifyConfig, loadTwilioWebhookConfig, realPhonesAllowed, systemClock } from "@seats/shared";
import pg from "pg";
import { createLocalEntryRuntime } from "./local-entry-runtime.ts";
import { assertLoopbackListen, createVerifyEntryRuntime } from "./verify-entry-runtime.ts";
import { parseLocalFirstSundayFacts } from "./publication-startup-source.ts";
import { invalidateEventRevision } from "../../../../packages/domain/calendar/src/event-revision-invalidation.ts";
import { assertLocalPublicationProbeTarget, createLocalComposePublicationRuntime, createLocalPublicationRuntime, parseLocalPublicationSourceSelection } from "./publication-runtime.ts";

import { buildApp } from "./routes.ts";
import { apiLogger } from "./server.ts";

const forbidden = new Set([3100, 3101, 3102, 5433, 3300]);
const port = Number(process.env.API_PORT ?? "3201");
const host = process.env.API_HOST ?? "127.0.0.1";
if (!Number.isInteger(port) || forbidden.has(port)) {
  throw new Error(`refusing API port ${port}`);
}
const config = loadRuntimeConfig(process.env, "APP_DATABASE_URL");
// P4: off unless SMS_WEBHOOK_PUBLIC_URL is set; a half-set pair refuses to start.
const twilioWebhook = loadTwilioWebhookConfig(process.env);

// Entry mode is mandatory for main; policy contains no credentials and has no defaults.
const policyJSON=process.env.LOCAL_ENTRY_POLICY_JSON;
if(!policyJSON)throw new Error("Explicit local account entry policy required.");
const pool = new pg.Pool({ connectionString: config.databaseUrl, max: 4 });
// Design decision T2-008 item 1: Secure cookies, except the one labelled local-http exception (a local or
// test stack served over plain http). Production always uses https (config refuses http there).
const secureCookies = config.environment === "production" || new URL(config.publicBaseUrl).protocol === "https:";
const clock=systemClock();
// OTP_PROVIDER=twilio-verify selects real sign-in codes (local-real mode, loopback only); the mock is the default.
if(realPhonesAllowed(process.env))assertLoopbackListen(host);
const {auth,sessionResolver,entry}=realPhonesAllowed(process.env)
  ? createVerifyEntryRuntime({pool,clock,config,policyJSON,verify:loadTwilioVerifyConfig(process.env),listenHost:host,fetch:globalThis.fetch})
  : createLocalEntryRuntime({pool,clock,config,policyJSON,fetch:globalThis.fetch});
// Explicit server-only qualified source selection; no fixture or timing-policy
// defaults. The owner pool exists only for bootstrap identity attestation and is
// closed before any route is built. Actual source provisioning is a separate
// privileged operation; a packet cannot assert that it has happened. V2 names
// an explicit supported ownerProfile; V1 retains its T6-only compatibility.
// No AgentOps/private file path supplies or invents current source admission.
const publication = await (async () => {
  const selectionJSON = process.env.LOCAL_PUBLICATION_SOURCE_JSON;
  const firstSundayJSON = process.env.LOCAL_PUBLICATION_FIRST_SUNDAY_JSON;
  if (selectionJSON === undefined) {
    if (firstSundayJSON !== undefined) throw new Error("Local publication facts require a source selection.");
    // RD-3 local compose profile: no pre-baked target, ward, occurrence or coverage. An empty value
    // is unset (compose passes it through). Production refuses it outright; in local/test a failed
    // attestation leaves the source-backed routes unmounted, exactly as when the profile is absent.
    const profile = process.env.LOCAL_PUBLICATION_PROFILE;
    if (profile === undefined || profile === "") return undefined;
    if (config.environment === "production" || profile !== "local-compose") throw new Error("Local publication source unavailable.");
    const composeOwnerURL = process.env.LOCAL_PUBLICATION_OWNER_DATABASE_URL;
    if (!composeOwnerURL) throw new Error("Explicit local publication owner probe required.");
    // This profile keeps its owner pool: the leader's prepare and publish requests store the
    // occurrence's local source rows through it (dispatch/local-compose-publication-facts.ts).
    const composeOwnerPool = new pg.Pool({ connectionString: composeOwnerURL, max: 1 });
    try {
      return await createLocalComposePublicationRuntime({ pool, ownerPool: composeOwnerPool, environment: config.environment,
        databaseURL: config.databaseUrl, ownerDatabaseURL: composeOwnerURL, publicBaseUrl: config.publicBaseUrl });
    } catch {
      process.stdout.write(`${JSON.stringify({ service: "api", local_publication_profile: "local-compose", mounted: false })}\n`);
      await composeOwnerPool.end().catch(() => undefined);
      return undefined;
    }
  }
  if (config.environment === "production") throw new Error("Local publication source unavailable.");
  const ownerDatabaseURL = process.env.LOCAL_PUBLICATION_OWNER_DATABASE_URL;
  if (!ownerDatabaseURL) throw new Error("Explicit local publication owner probe required.");
  const selection = parseLocalPublicationSourceSelection(selectionJSON);
  assertLocalPublicationProbeTarget(config.databaseUrl, ownerDatabaseURL, selection);
  const firstSunday = firstSundayJSON === undefined ? undefined : parseLocalFirstSundayFacts(firstSundayJSON, config.publicBaseUrl);
  const ownerPool = new pg.Pool({ connectionString: ownerDatabaseURL, max: 1 });
  try {
    return await createLocalPublicationRuntime({ pool, ownerPool, environment: config.environment,
      databaseURL: config.databaseUrl, ownerDatabaseURL, selectionJSON,
      ...(firstSunday === undefined ? {} : { readSundayFacts: async () => firstSunday }) });
  } finally { await ownerPool.end(); }
})();
// /ready requires every migration this build ships; application start never migrates.
const migrationsDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "..", "packages", "db", "migrations");
const requiredMigrations = readdirSync(migrationsDir).filter((name) => name.endsWith(".sql")).map((name) => name.replace(/\.sql$/, "")).sort();
const logger = apiLogger(process.env.LOG_LEVEL ?? "info");
const calendar = config.environment === "local" || config.environment === "test" ? { invalidate: invalidateEventRevision } : undefined;
const app = await buildApp({ pool, clock, auth, sessionResolver, entry, publication, publicOrigin: config.publicBaseUrl, requiredMigrations, logger, twilioWebhook,
  ...(calendar === undefined ? {} : { calendar }) });
await app.listen({ host, port });
const cookie = secureCookies ? { cookie_secure: true } : { cookie_secure: false, cookie_exception: "local-http" };
process.stdout.write(`${JSON.stringify({ service: "api", host, port, environment: config.environment, ...cookie })}\n`);

