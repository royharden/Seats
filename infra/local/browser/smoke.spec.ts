// Smoke journey on a real stack: the browser loads the built web bundle from the web port, the
// shell mounts without a script error, and a fetch made by that page reaches the API and its
// database through the same-origin /v1 path. Runs in both projects.
//
// The shell no longer shows a service-health line (it shows the community entry prompt), so the
// readiness check is a same-origin fetch from inside the page rather than a wait for the shell's own
// request.
import { expect, test } from "@playwright/test";

test("the web shell loads and reaches the API and database through one origin", async ({ page, baseURL }) => {
  const pageErrors: string[] = [];
  page.on("pageerror", (error) => pageErrors.push(String(error)));
  await page.goto("/");

  await expect(page.getByRole("heading", { level: 1, name: "Seats" })).toBeVisible();
  // No community link in the URL: the shell asks for one and shows nothing private.
  await expect(page.getByRole("status")).toHaveText("Open the invitation link from your community coordinator to continue.");
  await expect(page.locator("html")).toHaveAttribute("lang", "en");

  const ready = await page.evaluate(async () => {
    const response = await fetch("/v1/ready");
    return { url: response.url, status: response.status, body: (await response.json()) as unknown };
  });
  expect(new URL(ready.url).origin).toBe(new URL(baseURL ?? "").origin);
  expect(ready.status).toBe(200);
  expect(ready.body).toMatchObject({ ready: true, service: "api", database: "ok" });

  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  expect(overflow).toBeLessThanOrEqual(0);
  expect(pageErrors).toEqual([]);
});

test("an unknown path still serves the shell instead of a server error", async ({ page }) => {
  const pageErrors: string[] = [];
  page.on("pageerror", (error) => pageErrors.push(String(error)));
  const response = await page.goto("/rides/does-not-exist");
  expect(response?.status()).toBe(200);
  await expect(page.getByRole("heading", { level: 1, name: "Seats" })).toBeVisible();
  expect(pageErrors).toEqual([]);
});
