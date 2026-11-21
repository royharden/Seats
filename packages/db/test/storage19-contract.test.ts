// Static text contract for 0019_messaging_storage19.sql. Opens no database connection.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const migrationPath = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
  "migrations",
  "0019_messaging_storage19.sql",
);

const MESSAGE_INTENT = `CREATE TABLE public.message_intent (
  tenant_id uuid NOT NULL,
  intent_id uuid NOT NULL,
  state text NOT NULL,
  source_outbox_id uuid NOT NULL,
  plan_id uuid NOT NULL,
  occurrence_id uuid NOT NULL,
  recipient_person_id uuid NOT NULL,
  logical_key text NOT NULL,
  purpose text NOT NULL,
  delivery_class text NOT NULL,
  template_id text NOT NULL,
  template_version integer NOT NULL,
  params jsonb NOT NULL CHECK (jsonb_typeof(params) = 'object'),
  revision_pins jsonb NOT NULL,
  pinned_locale text,
  subject_revision integer NOT NULL,
  assignment_id uuid,
  PRIMARY KEY (tenant_id, intent_id)
);`;

const DELIVERY_ATTEMPT = `CREATE TABLE public.delivery_attempt (
  tenant_id uuid NOT NULL,
  attempt_id uuid NOT NULL,
  intent_id uuid NOT NULL,
  client_ref text,
  provider_sid text,
  state text NOT NULL,
  PRIMARY KEY (tenant_id, attempt_id),
  FOREIGN KEY (tenant_id, intent_id) REFERENCES public.message_intent (tenant_id, intent_id)
);`;

function withoutLineComments(sql: string): string {
  return sql
    .split(/\r?\n/)
    .filter((line) => !line.trim().startsWith("--"))
    .join("\n");
}

test("0019 locks the storage19 tables and does not add prompt, inbound, or body", async () => {
  const text = await readFile(migrationPath, "utf8");
  assert.equal(text.includes(MESSAGE_INTENT), true);
  assert.equal(text.includes(DELIVERY_ATTEMPT), true);
  assert.equal(text.includes("ALTER TABLE public.message_intent ENABLE ROW LEVEL SECURITY;"), true);
  assert.equal(text.includes("ALTER TABLE public.message_intent FORCE ROW LEVEL SECURITY;"), true);
  assert.equal(text.includes("ALTER TABLE public.delivery_attempt ENABLE ROW LEVEL SECURITY;"), true);
  assert.equal(text.includes("ALTER TABLE public.delivery_attempt FORCE ROW LEVEL SECURITY;"), true);
  assert.equal(text.includes("REVOKE ALL ON public.message_intent FROM PUBLIC;"), true);
  assert.equal(text.includes("REVOKE ALL ON public.delivery_attempt FROM PUBLIC;"), true);

  const sql = withoutLineComments(text);
  assert.equal(/\bprompt\b/.test(sql), false);
  assert.equal(/\binbound_message\b/.test(sql), false);
  assert.equal(/^\s*body\b/m.test(sql), false);
});
