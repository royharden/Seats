// Shared catalog check for every lead's suite (INT2 request after three reviews found the gap):
// every table the application role can write must have row-level security enabled AND forced,
// with at least one policy that applies to that role and keys on the ward context
// (seats.tenant_id). Global identity tables are exempt only by an explicit, justified allowlist.
//
//   import { assertWritableTablesForceRls } from "@seats/db";
//   await assertWritableTablesForceRls(ownerConnectionString);           // after your migrations
//   await assertWritableTablesForceRls(url, { allowGlobal: { my_table: "why it is global" } });
import pg from "pg";

export interface RlsAuditOptions {
  role?: string;
  schemas?: readonly string[];
  // table -> justification. Only for genuinely global, non-tenant rows.
  allowGlobal?: Readonly<Record<string, string>>;
}

export interface RlsFinding {
  table: string;
  problem: "rls_disabled" | "rls_not_forced" | "no_tenant_policy_for_role";
}

export interface RlsAudit {
  role: string;
  writable: string[];
  allowedGlobal: string[];
  findings: RlsFinding[];
}

// Better Auth's identity tables: global by design (sign-in happens before any ward context), and
// holding a row grants nothing in a ward (authorization goes through seats_authorize).
export const GLOBAL_IDENTITY_TABLES: Readonly<Record<string, string>> = {
  identity_user: "global sign-in identity (Better Auth); no ward data; ward access only via seats_authorize",
  identity_session: "global session (Better Auth); grants no ward access by itself",
  identity_account: "global credential link (Better Auth)",
  identity_verification: "global one-time code store (Better Auth)",
};

export async function auditWritableTablesRls(connectionString: string, options: RlsAuditOptions = {}): Promise<RlsAudit> {
  const role = options.role ?? "seats_app";
  const schemas = options.schemas ?? ["public"];
  const allow = { ...GLOBAL_IDENTITY_TABLES, ...(options.allowGlobal ?? {}) };
  const client = new pg.Client({ connectionString });
  await client.connect();
  try {
    const tables = await client.query<{ name: string; rls: boolean; forced: boolean; tenant_policy: boolean }>(
      `SELECT c.relname AS name, c.relrowsecurity AS rls, c.relforcerowsecurity AS forced,
              EXISTS (
                SELECT 1 FROM pg_policy p
                WHERE p.polrelid = c.oid
                  AND (p.polroles = '{0}' OR (SELECT oid FROM pg_roles WHERE rolname = $1) = ANY (p.polroles))
                  AND (coalesce(pg_get_expr(p.polqual, p.polrelid), '') || coalesce(pg_get_expr(p.polwithcheck, p.polrelid), ''))
                      LIKE '%seats.tenant_id%'
              ) AS tenant_policy
       FROM pg_class c
       JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE n.nspname = ANY ($2::text[])
         AND c.relkind IN ('r', 'p')
         AND (has_table_privilege($1, c.oid, 'INSERT')
              OR has_table_privilege($1, c.oid, 'DELETE')
              OR has_any_column_privilege($1, c.oid, 'UPDATE'))
       ORDER BY c.relname`,
      [role, schemas],
    );
    const findings: RlsFinding[] = [];
    const allowedGlobal: string[] = [];
    for (const table of tables.rows) {
      if (allow[table.name] !== undefined) {
        allowedGlobal.push(table.name);
        continue;
      }
      if (!table.rls) findings.push({ table: table.name, problem: "rls_disabled" });
      else if (!table.forced) findings.push({ table: table.name, problem: "rls_not_forced" });
      else if (!table.tenant_policy) findings.push({ table: table.name, problem: "no_tenant_policy_for_role" });
    }
    return { role, writable: tables.rows.map((table) => table.name), allowedGlobal, findings };
  } finally {
    await client.end();
  }
}

export async function assertWritableTablesForceRls(connectionString: string, options: RlsAuditOptions = {}): Promise<RlsAudit> {
  const audit = await auditWritableTablesRls(connectionString, options);
  if (audit.writable.length === 0) {
    throw new Error(`role ${audit.role} can write no table: the audit saw nothing, which is not a pass`);
  }
  if (audit.findings.length > 0) {
    throw new Error(
      `tables writable by ${audit.role} without forced tenant RLS: ${audit.findings.map((f) => `${f.table} (${f.problem})`).join(", ")}`,
    );
  }
  return audit;
}
