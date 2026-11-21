import assert from "node:assert/strict";
import { test } from "node:test";
import { PUBLICATION_CANCELLATION_VERSION } from "@seats/i18n";
import { publicationParamsValid, publicationTemplateVersion } from "../src/publication-render.ts";

test("publication params accept only a plain object of strings and finite numbers", () => {
  assert.equal(publicationParamsValid(null), false);
  assert.equal(publicationParamsValid(["name"]), false);
  assert.equal(publicationParamsValid(new Date("2026-10-18T14:00:00Z")), false);
  assert.equal(publicationParamsValid({ stop: { label: "Hall" } }), false);
  assert.equal(publicationParamsValid({ count: Number.NaN }), false);
  assert.equal(publicationParamsValid({ label: "Hall", count: 2 }), true);
});

test("publication template versions stay on the current contracts", () => {
  assert.equal(publicationTemplateVersion("missing-template"), null);
  assert.equal(publicationTemplateVersion("cancellation"), PUBLICATION_CANCELLATION_VERSION);
  assert.equal(publicationTemplateVersion("driver-assignment.v1"), 1);
  assert.equal(publicationTemplateVersion("rider-assignment.v1"), 1);
});
