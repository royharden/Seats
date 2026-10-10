// Smoke journey on a real lead stack: the browser loads the built web bundle from the web port,
// which reaches the API and its database through the same-origin /v1 path. Runs in both projects.
import { expect, test } from "@playwright/test";

test("the web shell loads and reaches the API and database through one origin", async ({ page, baseURL }) => {
  const health = page.waitForResponse((response) => new URL(response.url()).pathname === "/v1/ready");
  await page.goto("/");
  const response = await health;
  expect(new URL(response.url()).origin).toBe(new URL(baseURL ?? "").origin);
  expect(response.status()).toBe(200);
  expect(await response.json()).toMatchObject({ ready: true, service: "api", database: "ok" });

  await expect(page.getByRole("heading", { level: 1, name: "Seats" })).toBeVisible();
  const status = page.getByRole("status");
  await expect(status).toHaveText("Seats service ready (database ok)");
  await expect(status).toHaveAttribute("data-health", "ok");
  await expect(page.locator("html")).toHaveAttribute("lang", "en");

  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  expect(overflow).toBeLessThanOrEqual(0);
});

test("an unknown path still serves the shell instead of a server error", async ({ page }) => {
  const response = await page.goto("/rides/does-not-exist");
  expect(response?.status()).toBe(200);
  await expect(page.getByRole("heading", { level: 1, name: "Seats" })).toBeVisible();
});
