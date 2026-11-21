// Fixed lexical-contract inputs, not a SQL parser or semantic truth-table oracle.
import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import test from "node:test";
import { restrictsToWard } from "./rls-audit.ts";

interface LexicalCase {
  readonly id: string;
  readonly sql: string;
  readonly expected: boolean;
  readonly inputClass: string;
  readonly branch: string;
}
const malformed: readonly LexicalCase[] = [
  {
    "id": "rls-malformed: unterminated-standard-string",
    "sql": "(tenant_id = (NULLIF(current_setting('seats.tenant_id'::text, true), ''::text))::uuid) AND 'open",
    "expected": false,
    "inputClass": "malformed-outside-semantic-AST",
    "branch": "quoted remains true at EOF"
  },
  {
    "id": "rls-malformed: unterminated-escape-string",
    "sql": "(tenant_id = (NULLIF(current_setting('seats.tenant_id'::text, true), ''::text))::uuid) AND E'open",
    "expected": false,
    "inputClass": "malformed-outside-semantic-AST",
    "branch": "E prefix sets escapedString; quoted remains true at EOF"
  },
  {
    "id": "rls-malformed: escape-string-trailing-backslash",
    "sql": "(tenant_id = (NULLIF(current_setting('seats.tenant_id'::text, true), ''::text))::uuid) AND E'open\\",
    "expected": false,
    "inputClass": "malformed-outside-semantic-AST",
    "branch": "escapedString backslash has no following character -> null"
  },
  {
    "id": "rls-malformed: escape-string-escaped-final-quote",
    "sql": "(tenant_id = (NULLIF(current_setting('seats.tenant_id'::text, true), ''::text))::uuid) AND E'open\\'",
    "expected": false,
    "inputClass": "malformed-outside-semantic-AST",
    "branch": "escaped final quote is consumed as escape, leaving quoted true at EOF"
  },
  {
    "id": "rls-malformed: unclosed-expression-depth",
    "sql": "(tenant_id = (NULLIF(current_setting('seats.tenant_id'::text, true), ''::text))::uuid) AND (TRUE",
    "expected": false,
    "inputClass": "malformed-outside-semantic-AST",
    "branch": "depth remains one at EOF -> null"
  },
  {
    "id": "rls-malformed: negative-expression-depth",
    "sql": "(tenant_id = (NULLIF(current_setting('seats.tenant_id'::text, true), ''::text))::uuid) AND TRUE)",
    "expected": false,
    "inputClass": "malformed-outside-semantic-AST",
    "branch": "closing paren takes depth below zero -> null"
  },
  {
    "id": "rls-malformed: unclosed-double-quoted-identifier",
    "sql": "(tenant_id = (NULLIF(current_setting('seats.tenant_id'::text, true), ''::text))::uuid) AND \"open",
    "expected": false,
    "inputClass": "malformed-outside-semantic-AST",
    "branch": "unquoted double quote immediately returns null"
  },
  {
    "id": "rls-malformed: matched-double-quoted-identifier",
    "sql": "(tenant_id = (NULLIF(current_setting('seats.tenant_id'::text, true), ''::text))::uuid) AND \"flag\"",
    "expected": false,
    "inputClass": "explicitly-unsupported-no-semantic-evaluation",
    "branch": "unquoted double quote immediately returns null"
  },
  {
    "id": "rls-malformed: unclosed-dollar-quote",
    "sql": "(tenant_id = (NULLIF(current_setting('seats.tenant_id'::text, true), ''::text))::uuid) AND $tag$open",
    "expected": false,
    "inputClass": "malformed-outside-semantic-AST",
    "branch": "unquoted dollar immediately returns null"
  },
  {
    "id": "rls-malformed: line-comment-at-expression-start",
    "sql": "(tenant_id = (NULLIF(current_setting('seats.tenant_id'::text, true), ''::text))::uuid) AND -- missing right operand",
    "expected": false,
    "inputClass": "explicitly-unsupported-no-semantic-evaluation",
    "branch": "unquoted -- comment immediately returns null"
  },
  {
    "id": "rls-malformed: unclosed-block-comment",
    "sql": "(tenant_id = (NULLIF(current_setting('seats.tenant_id'::text, true), ''::text))::uuid) AND /* open",
    "expected": false,
    "inputClass": "malformed-outside-semantic-AST",
    "branch": "unquoted /* comment immediately returns null"
  },
  {
    "id": "rls-malformed: unquoted-backslash",
    "sql": "(tenant_id = (NULLIF(current_setting('seats.tenant_id'::text, true), ''::text))::uuid) AND \\invalid",
    "expected": false,
    "inputClass": "explicitly-unsupported-no-semantic-evaluation",
    "branch": "unquoted backslash immediately returns null"
  }
];
const controls: readonly LexicalCase[] = [
  {
    "id": "rls-control: required own-ward equality",
    "sql": "(tenant_id = (NULLIF(current_setting('seats.tenant_id'::text, true), ''::text))::uuid)",
    "expected": true,
    "inputClass": "necessary-positive-control",
    "branch": "WARD_EQUALITY matches required standalone ward conjunct"
  },
  {
    "id": "rls-control: required top-level keyed AND",
    "sql": "(tenant_id = (NULLIF(current_setting('seats.tenant_id'::text, true), ''::text))::uuid) AND TRUE",
    "expected": true,
    "inputClass": "necessary-positive-control",
    "branch": "top-level AND preserves a required ward conjunct"
  }
];

for (const item of [...controls, ...malformed]) {
  test(item.id, () => {
    // what_bug_this_catches: a valid ward prefix must not hide a rejected lexical suffix.
    // Positive controls prevent a classifier that always refuses from satisfying this suite.
    assert.equal(malformed.length, 12);
    assert.equal(controls.length, 2);
    assert.equal(new Set(malformed.map(value => value.sql)).size, 12);
    const accepted = restrictsToWard(item.sql);
    assert.equal(accepted, item.expected, item.id + ": " + item.branch);
    console.log("RLS_LEXICAL_CASE " + JSON.stringify({
      ...item, sqlUtf8Bytes: [...Buffer.from(item.sql, "utf8")], accepted,
      semanticEvaluation: "NOT_PERFORMED", actualPostgresExecution: false,
    }));
  });
}
