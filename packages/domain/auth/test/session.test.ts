import assert from "node:assert/strict";
import { it } from "node:test";
import { postDeviceSignIn } from "../../../../apps/api/src/routes/auth/index.ts";
import { PLACEHOLDER_SESSION, PlaceholderSession } from "../src/placeholders.ts";

it("PLACEHOLDER seats-d02-session hides the previous adult after a device switch", () => {
  const session = new PlaceholderSession();
  assert.equal(session.placeholderId, PLACEHOLDER_SESSION);
  const helena = "person-helena";
  const caio = "person-caio";
  postDeviceSignIn(session, helena);
  session.saveDraft(helena, "draft-1", "Helena's draft");
  session.queuePending(helena, "action-1");
  session.signOut();
  postDeviceSignIn(session, caio);
  assert.deepEqual(session.visibleDrafts(caio), []);
  assert.deepEqual(session.visibleDrafts(helena), []);
  const late = session.lateResponse(helena, "action-1");
  assert.equal(late.applied, false);
  assert.equal(late.discarded, true);
  const wrong = session.openLink(caio, helena);
  assert.equal(wrong.established, false);
  assert.equal(wrong.name, null);
  assert.equal(wrong.address, null);
  assert.equal(wrong.phone, null);
  assert.equal(wrong.message.includes("Helena"), false);
  assert.equal(wrong.message, "Sign in or switch account to continue.");
});
