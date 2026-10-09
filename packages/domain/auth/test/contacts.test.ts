import assert from "node:assert/strict";
import { it } from "node:test";
import { signInOnSharedPhone } from "../src/contacts.ts";
import { postPhoneChange, postSignInCode } from "../../../../apps/api/src/routes/auth/index.ts";
import { Directory } from "../../people/src/directory.ts";

it("BL-004 A4 keeps two adults separate on one phone", () => {
  const directory = new Directory({ today: "2026-10-08" });
  const helena = directory.addPerson({ name: "Helena Pinto", bornOn: "1990-05-05", phone: "+15550002001", claimed: true });
  const caio = directory.addPerson({ name: "Caio Pinto", bornOn: "1989-03-03", email: "caio@example.test", claimed: true });
  const signIn = postSignInCode(directory, "+15550002001");
  const unknown = postSignInCode(directory, "+15550009999");
  assert.equal(signIn.ok && signIn.value.personId, null);
  assert.deepEqual(signIn, unknown);
  assert.equal(directory.textsTo("+15550002001", "sign-in-code").length, 1);
  assert.equal(directory.textsTo("+15550009999").length, 0);
  assert.equal(directory.snapshot(helena).signInPhone, "+15550002001");
  const other = signInOnSharedPhone(directory, "+15550002001", caio);
  assert.equal(other.ok && other.value, caio);
  assert.notEqual(directory.snapshot(helena).id, directory.snapshot(caio).id);
});

it("BL-004 A2 leaves the old number in place when the new code is abandoned", () => {
  const directory = new Directory({ today: "2026-10-08" });
  const helena = directory.addPerson({ name: "Helena Pinto", bornOn: "1990-05-05", phone: "+15550002001", claimed: true });
  const abandoned = postPhoneChange(directory, helena, "+15550002009", null);
  assert.equal(abandoned.ok, true);
  assert.equal(directory.snapshot(helena).signInPhone, "+15550002001");
});
