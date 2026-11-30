// Shared catalog check for every suite (added after three reviews found the gap):
//  - every table the application role can write, and every table it can read that has a tenant_id
//    column, must have row-level security enabled AND forced, with at least one policy that applies
//    to that role and keys on the ward context (seats.tenant_id);
//  - no permissive policy that applies to the role may leave rows unkeyed (a USING (true) or any
//    expression without seats.tenant_id re-opens the table, because permissive policies are ORed).
//  - "keyed" is structural, not a substring (review N5): the policy's USING and WITH CHECK must each
//    contain `tenant_id = NULLIF(current_setting('seats.tenant_id', true), '')::uuid` as a top-level
//    AND conjunct. An expression that only mentions seats.tenant_id, or ORs the equality with
//    anything, does not restrict rows and is reported.
// Global identity tables have an explicit, justified exemption only from ward-key policies.
// RLS must still be enabled and forced on them (ruling008 item10).
//
//   import { assertWritableTablesForceRls } from "@seats/db";
//   await assertWritableTablesForceRls(ownerConnectionString);           // after your migrations
//   await assertWritableTablesForceRls(url, { allowGlobal: { my_table: "why it is global" } });
import pg from "pg";

export interface RlsAuditOptions {
  role?: string;
  schemas?: readonly string[];
  // table -> justification. Exempts tenant-key checks only, never enabled/forced RLS.
  allowGlobal?: Readonly<Record<string, string>>;
}

export interface RlsFinding {
  table: string;
  problem: "rls_disabled" | "rls_not_forced" | "no_tenant_policy_for_role" | "permissive_policy_without_tenant_key";
  policy?: string;
}

export interface RlsAudit {
  role: string;
  audited: string[];
  writable: string[];
  readableTenantTables: string[];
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
  // Pre-sign-in account entry (migrations 0009 and 0028): no tenant column, RLS forced with a
  // seats_app-only policy, no seats_worker grant. Still must be RLS enabled and forced (checked above).
  account_entry_challenge: "global pre-sign-in entry challenge; no ward data; seats_app only",
  entry_verify_provider_binding: "global pre-sign-in provider binding for one challenge; no ward data; seats_app only",
};

interface TableRow {
  name: string;
  rls: boolean;
  forced: boolean;
  writable: boolean;
}

interface PolicyRow {
  table: string;
  policy: string;
  permissive: boolean;
  qual: string;
  check: string;
}

// pg_get_expr's rendering of the tenant equality, with whitespace and parentheses removed.
const WARD_EQUALITY = /^([a-z_][a-z0-9_]*\.)?tenant_id=nullifcurrent_setting'seats\.tenant_id'(::text)?,true,''(::text)?::uuid$/;

function stripOuterParens(value: string): string {
  let text = value.trim();
  while (text.startsWith("(") && text.endsWith(")")) {
    let depth = 0;
    let wraps = true;
    for (let index = 0; index < text.length; index += 1) {
      if (text[index] === "(") depth += 1;
      else if (text[index] === ")") depth -= 1;
      if (depth === 0 && index < text.length - 1) {
        wraps = false;
        break;
      }
    }
    if (!wraps) break;
    text = text.slice(1, -1).trim();
  }
  return text;
}

// Top-level conjuncts of a boolean expression; null when the top level has an OR (the expression
// then admits rows the equality would exclude).
function conjuncts(expression: string): string[] | null {
  const text = stripOuterParens(expression);
  const parts: string[] = [];
  let depth = 0;
  let quoted = false;
  let escapedString = false;
  let start = 0;
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index];
    if (quoted) {
      if (escapedString && char === "\\") {
        if (index + 1 >= text.length) return null;
        index += 1;
      } else if (char === "'") {
        if (text[index + 1] === "'") index += 1;
        else { quoted = false; escapedString = false; }
      }
      continue;
    }
    if (char === "'") {
      quoted = true;
      escapedString = /[eE]/.test(text[index - 1] ?? "")
        && (index < 2 || !/[A-Za-z0-9_$]/.test(text[index - 2] ?? ""));
      continue;
    }
    // Unsupported quoting/comments are rejected, never normalized into authority.
    if (char === '"' || char === "$" || char === "\\" || char === ";"
      || text.startsWith("--", index) || text.startsWith("/*", index)) return null;
    if (char === "(") depth += 1;
    else if (char === ")") {
      depth -= 1;
      if (depth < 0) return null;
    } else if (depth === 0 && /[ \t\n\r\f\v]/.test(char ?? "")) {
      const keyword = /^[ \t\n\r\f\v]+(AND|OR)(?=[ \t\n\r\f\v])/i.exec(text.slice(index));
      if (keyword?.[1]?.toUpperCase() === "OR") return null;
      if (keyword?.[1]?.toUpperCase() === "AND") {
        parts.push(text.slice(start, index));
        start = index + keyword[0].length;
        index = start - 1;
      }
    }
  }
  if (quoted || depth !== 0) return null;
  parts.push(text.slice(start));
  return parts.map((part) => stripOuterParens(part));
}

// True when every row the expression admits has tenant_id equal to the current ward. A qualified
// column counts only when it is the policy's own table.
export function restrictsToWard(expression: string, table?: string): boolean {
  const parts = conjuncts(expression);
  return (
    parts !== null &&
    parts.some((part) => {
      const match = WARD_EQUALITY.exec(part.replace(/[\s()]/g, "").toLowerCase());
      return match !== null && (match[1] === undefined || match[1] === `${table?.toLowerCase()}.`);
    })
  );
}

function keyed(policy: PolicyRow): boolean {
  if (!policy.qual && !policy.check) return false;
  return (!policy.qual || restrictsToWard(policy.qual, policy.table)) && (!policy.check || restrictsToWard(policy.check, policy.table));
}

export async function auditWritableTablesRls(connectionString: string, options: RlsAuditOptions = {}): Promise<RlsAudit> {
  const role = options.role ?? "seats_app";
  const schemas = options.schemas ?? ["public"];
  const allow = { ...GLOBAL_IDENTITY_TABLES, ...(options.allowGlobal ?? {}) };
  const client = new pg.Client({ connectionString });
  await client.connect();
  try {
    const tables = await client.query<TableRow>(
      `SELECT c.relname AS name, c.relrowsecurity AS rls, c.relforcerowsecurity AS forced,
              (has_table_privilege($1, c.oid, 'INSERT')
               OR has_table_privilege($1, c.oid, 'DELETE')
               OR has_any_column_privilege($1, c.oid, 'UPDATE')) AS writable
       FROM pg_class c
       JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE n.nspname = ANY ($2::text[])
         AND c.relkind IN ('r', 'p')
         AND (has_table_privilege($1, c.oid, 'INSERT')
              OR has_table_privilege($1, c.oid, 'DELETE')
              OR has_any_column_privilege($1, c.oid, 'UPDATE')
              OR (has_any_column_privilege($1, c.oid, 'SELECT')
                  AND EXISTS (SELECT 1 FROM pg_attribute a WHERE a.attrelid = c.oid AND a.attname = 'tenant_id' AND NOT a.attisdropped)))
       ORDER BY c.relname`,
      [role, schemas],
    );
    // Policies that apply to the role: PUBLIC (polroles = {0}) or naming the role.
    const policies = await client.query<PolicyRow>(
      `SELECT c.relname AS table, p.polname AS policy, p.polpermissive AS permissive,
              coalesce(pg_get_expr(p.polqual, p.polrelid), '') AS qual,
              coalesce(pg_get_expr(p.polwithcheck, p.polrelid), '') AS check
       FROM pg_policy p
       JOIN pg_class c ON c.oid = p.polrelid
       JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE n.nspname = ANY ($2::text[])
         AND (p.polroles = '{0}' OR (SELECT oid FROM pg_roles WHERE rolname = $1) = ANY (p.polroles))
       ORDER BY c.relname, p.polname`,
      [role, schemas],
    );
    const findings: RlsFinding[] = [];
    const allowedGlobal: string[] = [];
    for (const table of tables.rows) {
      if (!table.rls) findings.push({ table: table.name, problem: "rls_disabled" });
      else if (!table.forced) findings.push({ table: table.name, problem: "rls_not_forced" });
      if (Object.hasOwn(allow, table.name)) {
        allowedGlobal.push(table.name);
        continue;
      }
      const applicable = policies.rows.filter((policy) => policy.table === table.name);
      if (table.rls && table.forced && !applicable.some((policy) => policy.permissive && keyed(policy))) {
        findings.push({ table: table.name, problem: "no_tenant_policy_for_role" });
      }
      for (const policy of applicable) {
        if (policy.permissive && !keyed(policy)) {
          findings.push({ table: table.name, problem: "permissive_policy_without_tenant_key", policy: policy.policy });
        }
      }
    }
    return {
      role,
      audited: tables.rows.map((table) => table.name),
      writable: tables.rows.filter((table) => table.writable).map((table) => table.name),
      readableTenantTables: tables.rows.filter((table) => !table.writable).map((table) => table.name),
      allowedGlobal,
      findings,
    };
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
      `tables open to ${audit.role} without forced tenant RLS: ${audit.findings
        .map((f) => `${f.table} (${f.problem}${f.policy ? `: ${f.policy}` : ""})`)
        .join(", ")}`,
    );
  }
  return audit;
}
