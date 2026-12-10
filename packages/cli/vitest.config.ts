import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["test/**/*.test.ts"],
    environment: "node",
    restoreMocks: true,
    coverage: {
      provider: "v8",
      include: ["src/**/*.ts"],
      // Sonar runs from the repo root, so lcov paths must be repo-relative (packages/cli/src/...).
      reporter: ["text", "text-summary", ["lcov", { projectRoot: "../.." }], "json-summary"],
      reportsDirectory: "coverage",
    },
  },
});
