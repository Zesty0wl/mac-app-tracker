import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-pool-workers";
import { defineConfig } from "vitest/config";

export default defineConfig(async () => ({
  plugins: [cloudflareTest({
    wrangler: { configPath: "./wrangler.example.jsonc" },
    miniflare: { bindings: { TEST_MIGRATIONS: await readD1Migrations("migrations"), ADMIN_TOKEN: "test-token", COMPARE_URL: "", SITE_URL: "https://t.example/app-tracker", MAIL_FROM: "tracker@t.example" } },
  })],
  test: { include: ["test/**/*.test.ts"] },
}));
