import assert from "node:assert/strict";
import { test } from "node:test";
import type { Tx } from "@seats/db";
import { candidateCursor, readCandidatePage } from "./audience-candidate-page.ts";

const id = (i: number) => "9131a0af-97a8-4981-827c-" + i.toString(16).padStart(12, "0");
test("cursor allows the initial page or a single UUID", () => {
  assert.equal(candidateCursor({}), null);
  assert.equal(candidateCursor({ after: id(1).toUpperCase() }), id(1));
  for (const query of [null, [], { after: "" }, { after: [id(1)] }, { tenantId: id(1) }, { after: id(1), limit: 1000 }])
    assert.equal(candidateCursor(query), undefined);
});

for (const size of [0, 1, 199, 200, 201]) {
  test("candidate page projects " + size + " returned rows without exceeding the selector limit", async () => {
    const ids = Array.from({ length: size }, (_, i) => id(i + 5));
    const tx: Tx = { async query<T>(sql: string, params?: readonly unknown[]) {
      assert.deepEqual(params, [id(1), id(4), 201]);
      assert.match(sql, /p\.account_state='claimed'/);
      assert.match(sql, /'member'=ANY\(m\.capabilities\)/);
      assert.match(sql, /p\.person_id > \$2::uuid/);
      assert.match(sql, /ORDER BY p\.person_id LIMIT \$3/);
      return ids.map(person_id => ({ person_id })) as T[];
    }};
    const result = await readCandidatePage(tx, id(1), id(4));
    assert.deepEqual(result.personIds, ids.slice(0, 200));
    assert.equal(result.nextAfter, size === 201 ? ids[199] : null);
  });
}
