import { defineConfig } from "@playwright/test";

export default defineConfig({
  testDir: "./tests/rendering",
  outputDir: "./test-results",
  reporter: [["list"], ["html", { open: "never" }]],
  use: { baseURL: "http://127.0.0.1:4178", screenshot: "only-on-failure", trace: "retain-on-failure" },
  webServer: { command: "pnpm dev --host 127.0.0.1 --port 4178 --strictPort", url: "http://127.0.0.1:4178/tests/rendering/", reuseExistingServer: !process.env.CI },
  projects: [{ name: "chromium", use: { browserName: "chromium" } }, { name: "webkit", use: { browserName: "webkit" } }],
});
