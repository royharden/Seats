import assert from "node:assert/strict";
import { it } from "node:test";
import { postPublishToSink } from "../../../../apps/api/src/routes/consent/index.ts";
import { Directory } from "../../people/src/directory.ts";
import { PLACEHOLDER_TEXT_SINK, PlaceholderTextSink } from "../src/placeholders.ts";

it("PLACEHOLDER seats-d02-text-sink keeps an unconsented number empty", () => {
  const directory = new Directory({ today: "2026-10-10" });
  const sink = new PlaceholderTextSink();
  assert.equal(sink.placeholderId, PLACEHOLDER_TEXT_SINK);
  const rafael = directory.addPerson({ name: "Rafael Souza", bornOn: "1985-04-02", phone: "+15550001001", claimed: true });
  const carla = directory.addPerson({ name: "Carla Mendes", bornOn: "1987-01-09", phone: "+15550001002", claimed: true });
  directory.giveConsent(rafael, "web", "+15550001001");
  const plan = postPublishToSink(sink, directory, [rafael, carla], "Sunday assignment");
  assert.equal(plan.sent.length, 1);
  assert.equal(sink.toPhone("+15550001001").length, 1);
  assert.equal(sink.toPhone("+15550001002").length, 0);
  assert.match(plan.pending[0] ?? "", /Carla Mendes/);
  directory.stopTexts(rafael);
  const afterStop = postPublishToSink(sink, directory, [rafael], "later");
  assert.equal(afterStop.sent.length, 0);
  assert.equal(sink.toPhone("+15550001001").length, 1);
});
