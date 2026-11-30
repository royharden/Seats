import assert from "node:assert/strict";
import test from "node:test";
import { asActor, identityOf, openHarness, ownerRows, seedMember } from "@seats/people/test-harness";
import { POLICY_V2, policyDigest } from "../../../../packages/policy/src/version.ts";
import { admitLocalMockDelivery } from "../../../../packages/db/src/migrate.ts";
import { matchesEventCutoff } from "./one-off-matching-edition.ts";

test("local leader action replaces a legacy driver fixture receipt and preserves the real signer on replay", async () => {
  const h = await openHarness();
  try {
    const leader = await seedMember(h, { givenName: "Rae", birthDate: "1980-04-01", phone: "+12025550101", capabilities: ["member","super-leader"] });
    const driver = await seedMember(h, { givenName: "Lee", birthDate: "1980-04-01", phone: "+12025550102" });
    const leaderIdentity = (await identityOf(h, leader.actorId))!;
    const driverIdentity = (await identityOf(h, driver.actorId))!;
    const digest = policyDigest(POLICY_V2);
    await admitLocalMockDelivery(h.ownerUrl, "test");
    const decision = () => ownerRows(h,
      "SELECT accepted_by::text,accepted_at::text,acceptance_authority_ref FROM dispatch_policy_acceptance WHERE tenant_id=$1 AND policy_digest=$2",
      [leader.tenantId, digest]);
    assert.deepEqual(await decision(), []);
    const accept = (actor: typeof leader, user: string) => asActor(h, actor, tx =>
      tx.query("SELECT public.seats_local_accept_ride_policy($1,$2) AS accepted", [user, digest]));
    assert.deepEqual(await accept(driver, driverIdentity.authUserId), [{accepted:false}]);
    assert.deepEqual(await decision(), []);
    await ownerRows(h, `INSERT INTO dispatch_policy_acceptance
      (tenant_id,policy_digest,policy_content,accepted_by,accepted_at,acceptance_authority_ref)
      VALUES ($1,$2,$3,$4,now(),'local-compose-stack-authority-v1')`,
      [leader.tenantId, digest, JSON.stringify(POLICY_V2), driverIdentity.authUserId]);
    assert.deepEqual(await accept(leader, driverIdentity.authUserId), [{accepted:false}]);
    assert.deepEqual(await accept(leader, leaderIdentity.authUserId), [{accepted:true}]);
    const saved = await decision();
    assert.equal(saved[0]?.accepted_by, leaderIdentity.authUserId);
    assert.equal(saved[0]?.acceptance_authority_ref, "leader-web-policy-v1");
    assert.deepEqual(await accept(leader, leaderIdentity.authUserId), [{accepted:true}]);
    assert.deepEqual(await decision(), saved);
    const [cutoff] = await ownerRows<{ stored: string }>(h, "SELECT '2026-12-01T20:00:00.000001Z'::timestamptz::text AS stored");
    assert.equal(matchesEventCutoff(cutoff!.stored, "2026-12-01T20:00:00.000001Z"), true);
    assert.equal(matchesEventCutoff(cutoff!.stored, "2026-12-01T20:00:00.000002Z"), false);
  } finally { await h.close(); }
});

test("PostgreSQL rejects overlapping driver and vehicle reservations across legs and admits touching boundaries", async () => {
  const h = await openHarness();
  try {
    const member = await seedMember(h, { givenName: "Ari", birthDate: "1980-04-01", phone: "+12025550109" });
    for (const kind of ["driver", "vehicle"]) {
      const resource = crypto.randomUUID();
      const reserve = (from: string, to: string) => ownerRows(h,
        `INSERT INTO resource_commitment(tenant_id,commitment_id,resource_kind,resource_id,during)
         VALUES ($1,gen_random_uuid(),$2,$3,tstzrange($4::timestamptz,$5::timestamptz,'[)'))`,
        [member.tenantId, kind, resource, from, to]);
      await reserve("2026-12-01T18:00:00Z", "2026-12-01T19:00:00.000001Z");
      await assert.rejects(reserve("2026-12-01T19:00:00Z", "2026-12-01T20:00:00Z"),
        { code: "23P01", constraint: "resource_commitment_no_overlap" });
      await reserve("2026-12-01T19:00:00.000001Z", "2026-12-01T20:00:00Z");
    }
  } finally { await h.close(); }
});
