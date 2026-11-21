import assert from "node:assert/strict";
import { test } from "node:test";
import { canonicalDigest } from "@seats/shared";
import type { EventPreview } from "./one-off-event.ts";
import { audienceEventDigest } from "./one-off-event-store.ts";

const preview = { digest: "event-digest-1" } as EventPreview;

test("audience digest sorts ids and changes when the revision changes", () => {
  const expected = canonicalDigest({
    event: "event-digest-1",
    audience: ["a", "b"],
    audienceRevision: "r1",
  });
  assert.equal(audienceEventDigest(preview, ["b", "a"], "r1"), expected);
  assert.notEqual(audienceEventDigest(preview, ["b", "a"], "r2"), expected);
});
