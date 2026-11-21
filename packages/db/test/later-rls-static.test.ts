// Static row-level security text in migrations 0023, 0027, and 0028.
// Opens no database connection and does not read 0021.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const migrationsDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "migrations");

async function sql(name: string): Promise<string> {
  return readFile(path.join(migrationsDir, name), "utf8");
}

test("0023 builds tenant read policies and immutable triggers for the three fact tables", async () => {
  const text = await sql("0023_matching_source_facts.sql");
  assert.equal(
    text.includes("ARRAY['matching_source_revision','matching_request_operation_fact','matching_pickup_place_fact']"),
    true,
  );
  assert.equal(text.includes("ENABLE ROW LEVEL SECURITY"), true);
  assert.equal(text.includes("FORCE ROW LEVEL SECURITY"), true);
  assert.equal(text.includes("table_name||'_tenant_read'"), true);
  assert.equal(text.includes("seats.tenant_id"), true);
  assert.equal(text.includes("table_name||'_immutable'"), true);
  assert.equal(
    text.includes("REVOKE ALL ON FUNCTION public.seats_matching_fact_immutable() FROM PUBLIC,seats_app,seats_worker"),
    true,
  );
});

test("0027 forces actor-scoped read and append policies", async () => {
  const text = await sql("0027_driver_address_read_audit.sql");
  assert.equal(text.includes("ALTER TABLE driver_card_address_access ENABLE ROW LEVEL SECURITY;"), true);
  assert.equal(text.includes("ALTER TABLE driver_card_address_access FORCE ROW LEVEL SECURITY;"), true);
  assert.match(text, /CREATE POLICY driver_card_address_access_own_read ON driver_card_address_access\s+FOR SELECT/);
  assert.match(text, /CREATE POLICY driver_card_address_access_own_append ON driver_card_address_access\s+FOR INSERT/);
  const policies = text.slice(text.indexOf("CREATE POLICY driver_card_address_access_own_read"), text.indexOf("GRANT SELECT ON driver_card_address_access"));
  assert.equal(policies.includes("seats.tenant_id"), true);
  assert.equal(policies.includes("seats.actor_id"), true);
  assert.equal(text.includes("GRANT SELECT ON driver_card_address_access TO seats_app;"), true);
  assert.match(text, /GRANT INSERT \(tenant_id,[\s\S]*actor_id\)\s+ON driver_card_address_access TO seats_app;/);
});

test("0028 binds entry verification to the app session and not a tenant", async () => {
  const text = await sql("0028_entry_verify_provider_binding.sql");
  assert.equal(text.includes("ALTER TABLE public.entry_verify_provider_binding ENABLE ROW LEVEL SECURITY;"), true);
  assert.equal(text.includes("ALTER TABLE public.entry_verify_provider_binding FORCE ROW LEVEL SECURITY;"), true);
  const policy = text.match(
    /CREATE POLICY entry_verify_provider_app ON public\.entry_verify_provider_binding TO seats_app\s+USING \(session_user='seats_app'\) WITH CHECK \(session_user='seats_app'\);/,
  );
  assert.ok(policy);
  assert.equal(policy?.[0].includes("tenant_id"), false);
  assert.equal(text.includes("GRANT SELECT,INSERT,UPDATE ON public.entry_verify_provider_binding TO seats_app;"), true);
  assert.equal(
    text.includes("GRANT EXECUTE ON FUNCTION public.entry_verify_provider_binding_guard() TO seats_app;"),
    true,
  );
});
