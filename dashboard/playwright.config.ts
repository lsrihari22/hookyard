import { defineConfig } from "@playwright/test";

export default defineConfig({
  testDir: "e2e",
  timeout: 45_000,
  workers: 1,
  use: { baseURL: "http://127.0.0.1:4410", viewport: { width: 1280, height: 900 } },
  webServer: {
    command: "pnpm --filter server exec tsx scripts/e2e-server.ts",
    url: "http://127.0.0.1:4410/healthz",
    reuseExistingServer: false,
    timeout: 30_000,
  },
});
