import { defineConfig, devices } from "@playwright/test";

const appPort = Number(process.env.PLAYWRIGHT_APP_PORT ?? 4318);
const apiPort = Number(process.env.API_PORT ?? 4317);
const built = process.env.ROUGHDRAFT_TEST_BUILD === "1";
const appUrl = `http://127.0.0.1:${built ? apiPort : appPort}`;
const touchReview = "**/html-artifact-touch.spec.ts";

export default defineConfig({
  testDir: "./e2e",
  timeout: 30_000,
  expect: {
    timeout: 7_500,
  },
  fullyParallel: true,
  reporter: process.env.CI ? "github" : "list",
  use: {
    baseURL: appUrl,
    trace: "retain-on-failure",
  },
  projects: [
    {
      name: "chromium",
      use: { ...devices["Desktop Chrome"] },
      testIgnore: touchReview,
    },
    {
      name: "iphone",
      use: { ...devices["iPhone 13"] },
      testMatch: touchReview,
    },
    {
      name: "android",
      use: { ...devices["Pixel 7"] },
      testMatch: touchReview,
    },
  ],
  webServer: built
    ? {
        command: `node ../server/dist/child.js --port ${apiPort}`,
        url: appUrl,
        reuseExistingServer: false,
        stdout: "pipe",
        stderr: "pipe",
      }
    : [
        {
          command: `API_PORT=${apiPort} pnpm exec tsx e2e/start-api.ts`,
          port: apiPort,
          reuseExistingServer: !process.env.CI,
          stdout: "pipe",
          stderr: "pipe",
        },
        {
          command: `API_PORT=${apiPort} pnpm dev --host 127.0.0.1 --port ${appPort}`,
          url: appUrl,
          reuseExistingServer: !process.env.CI,
          stdout: "pipe",
          stderr: "pipe",
        },
      ],
});
