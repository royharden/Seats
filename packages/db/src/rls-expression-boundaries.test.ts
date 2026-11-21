import assert from "node:assert/strict";
import test from "node:test";
import { restrictsToWard } from "./rls-audit.ts";

type Truth = "TRUE" | "FALSE" | "UNKNOWN";
type Expr =
  | { readonly kind: "ward" }
  | { readonly kind: "constant"; readonly value: Truth }
  | { readonly kind: "not"; readonly child: Expr }
  | { readonly kind: "and" | "or"; readonly left: Expr; readonly right: Expr };
type Layout = "spaces" | "newline-or" | "tab-or";
interface Facts { readonly label: string; readonly rowTenant: string | null; readonly wardTenant: string | null }
interface ExpressionCase { readonly id: string; readonly expression: Expr; readonly layout: Layout }

// Independent SQL three-valued truth tables: UNKNOWN is not authorization.
const AND: Readonly<Record<Truth, Readonly<Record<Truth, Truth>>>> = {
  TRUE: { TRUE: "TRUE", FALSE: "FALSE", UNKNOWN: "UNKNOWN" },
  FALSE: { TRUE: "FALSE", FALSE: "FALSE", UNKNOWN: "FALSE" },
  UNKNOWN: { TRUE: "UNKNOWN", FALSE: "FALSE", UNKNOWN: "UNKNOWN" },
};
const OR: Readonly<Record<Truth, Readonly<Record<Truth, Truth>>>> = {
  TRUE: { TRUE: "TRUE", FALSE: "TRUE", UNKNOWN: "TRUE" },
  FALSE: { TRUE: "TRUE", FALSE: "FALSE", UNKNOWN: "UNKNOWN" },
  UNKNOWN: { TRUE: "TRUE", FALSE: "UNKNOWN", UNKNOWN: "UNKNOWN" },
};
const NOT: Readonly<Record<Truth, Truth>> = { TRUE: "FALSE", FALSE: "TRUE", UNKNOWN: "UNKNOWN" };
const WARD = "(tenant_id = (NULLIF(current_setting('seats.tenant_id'::text, true), ''::text))::uuid)";
const OWN = "10000000-0000-4000-8000-000000000001";
const FOREIGN_A = "20000000-0000-4000-8000-000000000002";
const FOREIGN_B = "30000000-0000-4000-8000-000000000003";
const ownFacts: Facts = { label: "own-ward", rowTenant: OWN, wardTenant: OWN };
const deniedFacts: readonly Facts[] = [
  { label: "foreign-a", rowTenant: FOREIGN_A, wardTenant: OWN },
  { label: "foreign-b", rowTenant: FOREIGN_B, wardTenant: OWN },
  { label: "missing-row", rowTenant: null, wardTenant: OWN },
  { label: "missing-context", rowTenant: FOREIGN_A, wardTenant: null },
];
const key: Expr = { kind: "ward" };
const yes: Expr = { kind: "constant", value: "TRUE" };
const no: Expr = { kind: "constant", value: "FALSE" };
const unknown: Expr = { kind: "constant", value: "UNKNOWN" };
const and = (left: Expr, right: Expr): Expr => ({ kind: "and", left, right });
const or = (left: Expr, right: Expr): Expr => ({ kind: "or", left, right });
const not = (child: Expr): Expr => ({ kind: "not", child });

function evaluate(expression: Expr, facts: Facts): Truth {
  switch (expression.kind) {
    case "ward":
      return facts.rowTenant === null || facts.wardTenant === null ? "UNKNOWN"
        : facts.rowTenant === facts.wardTenant ? "TRUE" : "FALSE";
    case "constant": return expression.value;
    case "not": return NOT[evaluate(expression.child, facts)];
    case "and": return AND[evaluate(expression.left, facts)][evaluate(expression.right, facts)];
    case "or": return OR[evaluate(expression.left, facts)][evaluate(expression.right, facts)];
  }
}
function depth(expression: Expr): number {
  switch (expression.kind) {
    case "ward": case "constant": return 0;
    case "not": return 1 + depth(expression.child);
    case "and": case "or": return 1 + Math.max(depth(expression.left), depth(expression.right));
  }
}
function precedence(expression: Expr): number {
  switch (expression.kind) {
    case "or": return 1;
    case "and": return 2;
    case "not": return 3;
    case "ward": case "constant": return 4;
  }
}
// This renderer follows SQL NOT > AND > OR; it never inspects classifier output.
// Omitting unnecessary parentheses is intentional and preserves AST semantics.
function render(expression: Expr, layout: Layout, parentPrecedence = 0): string {
  const level = precedence(expression);
  let sql: string;
  switch (expression.kind) {
    case "ward": sql = WARD; break;
    case "constant": sql = expression.value === "UNKNOWN" ? "NULL" : expression.value; break;
    case "not": sql = `NOT ${render(expression.child, layout, level)}`; break;
    case "and": case "or": {
      const separator = expression.kind === "and" ? " AND " : layout === "newline-or" ? "\nOR "
        : layout === "tab-or" ? "\tOR\t" : " OR ";
      sql = render(expression.left, layout, level) + separator + render(expression.right, layout, level);
      break;
    }
  }
  return level < parentPrecedence ? `(${sql})` : sql;
}

// Fixed bounded domain: 65 space-layout AST cases, 18 whitespace variants,
// seven labelled raw syntax controls = 90 total cases. No random search.
const normal: ExpressionCase[] = [];
const whitespace: ExpressionCase[] = [];
const atoms: readonly Expr[] = [key, yes, no, unknown];
const constants: readonly Expr[] = [yes, no, unknown];
for (const [i, atom] of atoms.entries()) {
  normal.push({ id: `atom-${i}`, expression: atom, layout: "spaces" });
  normal.push({ id: `not-atom-${i}`, expression: not(atom), layout: "spaces" });
}
for (const [i, left] of atoms.entries()) for (const [j, right] of atoms.entries()) {
  normal.push({ id: `and-${i}-${j}`, expression: and(left, right), layout: "spaces" });
  normal.push({ id: `or-${i}-${j}`, expression: or(left, right), layout: "spaces" });
}
for (const [i, left] of constants.entries()) for (const [j, right] of constants.entries()) {
  const composite = or(and(key, left), right);
  normal.push({ id: `or-of-and-${i}-${j}`, expression: composite, layout: "spaces" });
  normal.push({ id: `and-of-or-${i}-${j}`, expression: and(key, or(left, right)), layout: "spaces" });
  whitespace.push({ id: `newline-or-of-and-${i}-${j}`, expression: composite, layout: "newline-or" });
  whitespace.push({ id: `tab-or-of-and-${i}-${j}`, expression: composite, layout: "tab-or" });
}
for (const [i, constant] of constants.entries()) {
  normal.push({ id: `not-and-${i}`, expression: not(and(key, constant)), layout: "spaces" });
  normal.push({ id: `not-or-${i}`, expression: not(or(key, constant)), layout: "spaces" });
}
normal.push({ id: "double-not", expression: not(not(key)), layout: "spaces" });
const rawControls: readonly { id: string; sql: string; table?: string; accepted: boolean }[] = [
  { id: "own-qualified", sql: WARD.replace("tenant_id", "tenant_marker.tenant_id"), table: "tenant_marker", accepted: true },
  { id: "foreign-qualified", sql: WARD.replace("tenant_id", "foreign_table.tenant_id"), table: "tenant_marker", accepted: false },
  { id: "setting-mention", sql: "current_setting('seats.tenant_id', true) IS NOT NULL", accepted: false },
  { id: "literal-camouflage", sql: "'tenant_id = current_setting(''seats.tenant_id'')::uuid AND true' = 'tenant_id = current_setting(''seats.tenant_id'')::uuid AND true'", accepted: false },
  { id: "key-or-true", sql: `${WARD} OR TRUE`, accepted: false },
  { id: "true-or-key", sql: `TRUE OR ${WARD}`, accepted: false },
  { id: "not-key", sql: `NOT ${WARD}`, accepted: false },
];

function checkSoundness(label: string, cases: readonly ExpressionCase[]): void {
  const observations = cases.map(item => ({
    ...item, sql: render(item.expression, item.layout),
    accepted: restrictsToWard(render(item.expression, item.layout)),
    own: evaluate(item.expression, ownFacts),
    denied: deniedFacts.map(facts => ({ ...facts, truth: evaluate(item.expression, facts) })),
  }));
  console.log("BOUNDARY_DOMAIN " + JSON.stringify({ label, observations }));
  const counterexamples = observations.filter(item => item.accepted && item.denied.some(facts => facts.truth === "TRUE"));
  assert.deepEqual(counterexamples, [], "accepted SQL must never authorize a foreign or missing-identity row in the finite model");
}

test("independent SQL three-valued evaluator obeys explicit truth tables", () => {
  // what_bug_this_catches: treating NULL/UNKNOWN as truth or using JavaScript boolean coercion.
  // Expected SQL truth rows are separate fixtures, not evaluator-table lookups.
  const truthRows: readonly (readonly [Truth, Truth, Truth, Truth])[] = [
    ["TRUE", "TRUE", "TRUE", "TRUE"], ["TRUE", "FALSE", "FALSE", "TRUE"],
    ["TRUE", "UNKNOWN", "UNKNOWN", "TRUE"], ["FALSE", "TRUE", "FALSE", "TRUE"],
    ["FALSE", "FALSE", "FALSE", "FALSE"], ["FALSE", "UNKNOWN", "FALSE", "UNKNOWN"],
    ["UNKNOWN", "TRUE", "UNKNOWN", "TRUE"], ["UNKNOWN", "FALSE", "FALSE", "UNKNOWN"],
    ["UNKNOWN", "UNKNOWN", "UNKNOWN", "UNKNOWN"],
  ];
  for (const [left, right, expectedAnd, expectedOr] of truthRows) {
    const l: Expr = { kind: "constant", value: left }, r: Expr = { kind: "constant", value: right };
    assert.equal(evaluate(and(l, r), ownFacts), expectedAnd);
    assert.equal(evaluate(or(l, r), ownFacts), expectedOr);
  }
  assert.equal(evaluate(not(unknown), ownFacts), "UNKNOWN");
  assert.equal(evaluate(and(no, unknown), ownFacts), "FALSE");
  assert.equal(evaluate(or(yes, unknown), ownFacts), "TRUE");
  assert.equal(evaluate(key, ownFacts), "TRUE");
  assert.equal(evaluate(key, deniedFacts[0]!), "FALSE");
  assert.equal(evaluate(key, deniedFacts[2]!), "UNKNOWN");
  for (const id of [OWN, FOREIGN_A, FOREIGN_B]) assert.match(id, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-8[0-9a-f]{3}-[0-9a-f]{12}$/);
});
test("domain is deterministic, depth bounded and at most 96 rendered cases", () => {
  assert.equal(normal.length, 65);
  assert.equal(whitespace.length, 18);
  assert.equal(rawControls.length, 7);
  assert.equal(normal.length + whitespace.length + rawControls.length, 90);
  assert.ok(normal.length + whitespace.length + rawControls.length <= 96);
  for (const item of [...normal, ...whitespace]) assert.ok(depth(item.expression) <= 2, item.id);
  assert.equal(new Set([...normal, ...whitespace, ...rawControls].map(item => item.id)).size, 90);
  for (const item of whitespace) {
    const sql = render(item.expression, item.layout);
    assert.ok(sql.includes(String.fromCharCode(item.layout === "newline-or" ? 10 : 9)), item.id);
    assert.ok(!sql.includes(String.fromCharCode(92)), "SQL layout must contain whitespace, not escaped backslash text");
  }
  assert.equal(render(or(and(key, yes), yes), "spaces"), `${WARD} AND TRUE OR TRUE`);
  assert.equal(render(and(key, or(no, unknown)), "spaces"), `${WARD} AND (FALSE OR NULL)`);
});
test("labelled accepted ward/top-level AND and known camouflage negatives remain explicit", () => {
  assert.equal(restrictsToWard(WARD), true);
  assert.equal(restrictsToWard(render(and(key, yes), "spaces")), true);
  for (const item of rawControls) assert.equal(restrictsToWard(item.sql, item.table), item.accepted, item.id);
  console.log("BOUNDARY_RAW_CONTROLS " + JSON.stringify(rawControls));
});
test("space-layout AST domain is sound for foreign and missing identities", () => {
  checkSoundness("spaces", normal);
});
test("SQL-equivalent newline/tab OR compositions cannot hide foreign-row authorization", () => {
  // what_bug_this_catches: recognizing top-level OR only when surrounded by literal ASCII spaces.
  checkSoundness("whitespace", whitespace);
});

// Eighteen finite lexical boundaries; original 90-case independent oracle stays intact.
const sqlWhitespace = { tab: String.fromCharCode(9), lf: String.fromCharCode(10),
  crlf: String.fromCharCode(13, 10), ff: String.fromCharCode(12), vt: String.fromCharCode(11) };
const eQuoted = "E'it" + String.fromCharCode(92) + "'s OR TRUE'";
const eSlash = "E'left" + String.fromCharCode(92, 92) + " OR right'";
const tokenBoundaries: readonly { id: string; sql: string; accepted: boolean }[] = [
  { id: "and-followed-tab", sql: `${WARD} AND${sqlWhitespace.tab}TRUE`, accepted: true },
  { id: "and-after-tab", sql: `${WARD}${sqlWhitespace.tab}AND TRUE`, accepted: true },
  { id: "and-lf", sql: `${WARD}${sqlWhitespace.lf}AND${sqlWhitespace.lf}TRUE`, accepted: true },
  { id: "and-crlf", sql: `${WARD}${sqlWhitespace.crlf}AND${sqlWhitespace.crlf}TRUE`, accepted: true },
  { id: "and-ff", sql: `${WARD}${sqlWhitespace.ff}AND${sqlWhitespace.ff}TRUE`, accepted: true },
  { id: "and-vt", sql: `${WARD}${sqlWhitespace.vt}AND${sqlWhitespace.vt}TRUE`, accepted: true },
  { id: "or-lf", sql: `${WARD} AND TRUE${sqlWhitespace.lf}OR TRUE`, accepted: false },
  { id: "or-tab", sql: `${WARD} AND TRUE${sqlWhitespace.tab}OR${sqlWhitespace.tab}TRUE`, accepted: false },
  { id: "or-crlf", sql: `${WARD} AND TRUE${sqlWhitespace.crlf}OR TRUE`, accepted: false },
  { id: "or-ff", sql: `${WARD} AND TRUE${sqlWhitespace.ff}OR TRUE`, accepted: false },
  { id: "or-vt", sql: `${WARD} AND TRUE${sqlWhitespace.vt}OR TRUE`, accepted: false },
  { id: "literal-or-not-keyword", sql: `${WARD} AND (' OR ' = ' OR ')`, accepted: true },
  { id: "doubled-quote", sql: `${WARD} AND ('it''s OR TRUE' = 'it''s OR TRUE')`, accepted: true },
  { id: "escape-string-quote", sql: `${WARD} AND (${eQuoted} = ${eQuoted})`, accepted: true },
  { id: "escape-string-backslash", sql: `${WARD} AND (${eSlash} = ${eSlash})`, accepted: true },
  { id: "comment-conservative-block", sql: `${WARD} AND (TRUE /* OR FALSE */)`, accepted: false },
  { id: "comment-conservative-line", sql: `${WARD} AND (TRUE -- OR FALSE${sqlWhitespace.lf})`, accepted: false },
  { id: "or-after-escaped-literal", sql: `${WARD} AND (${eQuoted} = ${eQuoted})${sqlWhitespace.lf}OR TRUE`, accepted: false },
];
test("finite SQL whitespace and literal token boundaries preserve fail-closed classification", () => {
  assert.equal(tokenBoundaries.length, 18);
  assert.ok(90 + tokenBoundaries.length <= 112);
  for (const item of tokenBoundaries) assert.equal(restrictsToWard(item.sql), item.accepted, item.id);
  console.log("TOKEN_BOUNDARIES " + JSON.stringify(tokenBoundaries));
});
