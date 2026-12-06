// P6 smoke on a running stack: a seeded super-leader opens "Ward map" and sees the meetinghouse pin
// and the imported sample outline. The outline is imported with the documented command. Map tiles
// are answered locally (no request leaves the machine), so the check does not depend on the network.
import { copyFileSync, mkdirSync } from "node:fs";
import path from "node:path";
import { test } from "@playwright/test";
import { SLOW, expect, importBoundary, seedWard, signIn } from "./journey-helpers.ts";

test.use(SLOW);

// A 1x1 light-grey PNG standing in for every OpenStreetMap tile.
const TILE = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mN89+7dfwAJcAPd0G4VUQAAAABJRU5ErkJggg==", "base64");

test("a leader sees the meetinghouse pin and the ward outline on the ward map", async ({ browser }, testInfo) => {
  test.setTimeout(180_000);
  const n = testInfo.project.name === "narrow-360" ? 1 : testInfo.project.name === "desktop-wide" ? 2 : 3;
  const ward = seedWard({ "ward-name": `Mapview Ward ${n}`, "leader-name": `Mara${n}`, "leader-phone": `+1202555019${6 + n}` });
  const imported = importBoundary("packages/geo/fixtures/sample-ward-boundary.fake.geojson", ward.wardName);
  expect(imported).toMatchObject({ imported: true, wardId: ward.wardId, type: "Polygon", vertices: 5 });

  const leader = await signIn(browser, ward.invitationUrl, ward.leaderPhone);
  const page = leader.page;
  const pageErrors: string[] = [];
  page.on("pageerror", (error) => pageErrors.push(String(error)));
  let tiles = 0;
  await leader.context.route("https://tile.openstreetmap.org/**", (route) => { tiles++; return route.fulfill({ contentType: "image/png", body: TILE }); });

  await page.getByRole("button", { name: "Ward map", exact: true }).click();
  const map = page.getByRole("region", { name: "Ward map", exact: true });
  await expect(map.getByRole("status")).toHaveText("Showing the meetinghouse and the ward outline.");
  await expect(map.locator('[data-ward-map="outline"] canvas')).toBeVisible();
  await expect(map.locator("[data-meetinghouse-pin]")).toBeVisible();
  await expect(map.getByText("The outline is for display only.", { exact: false })).toBeVisible();
  await expect(map.locator(".maplibregl-ctrl-attrib")).toContainText("OpenStreetMap");
  // The background came from the local stand-in tiles, not the network.
  await expect.poll(() => tiles).toBeGreaterThan(0);
  await expect(map.locator("[data-ward-map-drawn]")).toBeVisible(); // the map has finished painting

  const shot = testInfo.outputPath("ward-map.png");
  await page.screenshot({ path: shot, fullPage: true });
  const keep = process.env.WARD_MAP_SCREENSHOT;
  if (keep && testInfo.project.name === "desktop-wide") { mkdirSync(path.dirname(keep), { recursive: true }); copyFileSync(shot, keep); }
  expect(pageErrors).toEqual([]);
  await leader.context.close();
});
