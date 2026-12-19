import { defineConfig } from "vitest/config";

export default defineConfig({
  test: { environment: "node", include: ["{worker,src,shared}/**/*.test.{ts,tsx,mjs}"] }
});
