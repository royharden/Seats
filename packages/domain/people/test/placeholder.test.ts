import assert from "node:assert/strict";
import { it } from "node:test";
import { postSignInCode } from "../../../../apps/api/src/routes/auth/index.ts";
import { noPhoneEntry } from "../../../../apps/web/src/features/household/index.ts";
import { PLACEHOLDER_ACCOUNT_HOUSEHOLD, PlaceholderAccountHouseholdStore } from "../src/placeholders.ts";

it("PLACEHOLDER seats-d02-account-store keeps sign-in neutral and own-answer priority", () => {
  const store = new PlaceholderAccountHouseholdStore({ today: "2026-10-10" });
  assert.equal(store.placeholderId, PLACEHOLDER_ACCOUNT_HOUSEHOLD);
  const irene = store.addPerson({ name: "Irene Castillo", bornOn: "1988-01-01", phone: "+15550004001", claimed: true });
  const existing = postSignInCode(store, "+15550004001");
  const unknown = postSignInCode(store, "+15550004999");
  assert.deepEqual(existing, unknown);
  assert.equal(existing.ok && existing.value.personId, null);
  assert.equal(store.textsTo("+15550004001", "sign-in-code").length, 1);
  assert.equal(store.textsTo("+15550004999").length, 0);
  const rafael = store.addPerson({ name: "Rafael Souza", bornOn: "1985-04-02", claimed: true });
  const carla = store.addPerson({ name: "Carla Mendes", bornOn: "1987-01-09", claimed: true });
  const link = store.proposeHousehold(rafael, carla, "2026-10-10");
  assert.equal(link.ok, true);
  if (!link.ok) return;
  store.acceptHousehold(link.value, "2026-10-10");
  store.answerForSeat(rafael, carla, "2026-10-11", true);
  const own = store.answerForSeat(carla, carla, "2026-10-11", false);
  assert.equal(own.ok && own.value.basis, "own");
  assert.equal(own.ok && own.value.by, carla);
  assert.equal(noPhoneEntry(store, false), "Needs coordinator");
  assert.notEqual(irene, carla);
});
