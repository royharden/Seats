import assert from "node:assert/strict";
import { test } from "node:test";
import type { Tx } from "@seats/db";
import { ordinaryDateRange, readOrdinaryOccurrences } from "./ordinary-picker.ts";
test("ordinary picker validates real dates and ordered ranges without a guessed Sunday", () => {
  for (const [from, to] of [["2026-02-30", "2026-03-01"], ["2026-10-11", "2026-10-10"], ["0000-01-01", "2026-10-11"], [undefined, "2026-10-11"]])
    assert.equal(ordinaryDateRange(from, to), false);
  assert.equal(ordinaryDateRange("2026-10-01", "2026-10-31"), true);
});
test("empty current audience means empty picker with no data query, never all ward Sundays", async () => {
  const tx: Tx = { query: async () => { throw Error("must not discover other Sundays"); } };
  assert.deepEqual(await readOrdinaryOccurrences(tx, { tenantId: "ward", actorId: "member", capabilities: ["member"] }, "2026-10-01", "2026-10-31", []), []);
});
