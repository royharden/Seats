// Browser runner for every package's web checks. Two named projects are required by the run:
// narrow-360 (phone width) and desktop-wide. The base URL is the web port of the stack named by
// SEATS_STACK (default seats-d01), read from its env file; integrator ports are refused.
// Reporter files: infra/local/receipts/<RECEIPT_LABEL or latest>/browser.{json,junit.xml}
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig, devices } from "@playwright/test";

const here = path.dirname(fileURLToPath(import.meta.url));
// SEATS_STACK is an env-file stem in this checkout (default seats-d01) or a path to an env file.
const stack = process.env.SEATS_STACK ?? "seats-d01";
const envFile = /[\\/]|\.env$/.test(stack) ? path.resolve(stack) : path.join(here, "..", "environments", `${stack}.env`);
const envText = readFileSync(envFile, "utf8");
const webPort = Number(/^WEB_PORT=(\d+)$/m.exec(envText)?.[1]);
if (!Number.isInteger(webPort) || [3100, 3101, 3102, 5433, 3300].includes(webPort)) {
  throw new Error(`stack ${stack} has no usable lead web port`);
}
const receipts = path.join(here, "..", "receipts", process.env.RECEIPT_LABEL ?? "latest");

export default defineConfig({
  testDir: here,
  testMatch: "**/*.spec.ts",
  fullyParallel: false,
  workers: 1,
  retries: 0,
  forbidOnly: true,
  outputDir: path.join(receipts, "browser-artifacts"),
  reporter: [
    ["list"],
    ["json", { outputFile: path.join(receipts, "browser.json") }],
    ["junit", { outputFile: path.join(receipts, "browser.junit.xml") }],
  ],
  use: {
    baseURL: `http://127.0.0.1:${webPort}`,
    trace: "retain-on-failure",
    screenshot: "on",
  },
  projects: [
    {
      name: "narrow-360",
      use: { ...devices["Desktop Chrome"], viewport: { width: 360, height: 780 }, deviceScaleFactor: 2, hasTouch: true },
    },
    {
      name: "desktop-wide",
      use: { ...devices["Desktop Chrome"], viewport: { width: 1440, height: 900 } },
    },
  ],
});
