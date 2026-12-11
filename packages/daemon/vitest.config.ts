import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

// Cron math is local-time based; pin the zone so results don't depend on the runner's locale.
process.env.TZ = "UTC";

const sharedSrc = (file: string): string =>
  fileURLToPath(new URL(`../shared/src/${file}`, import.meta.url));

export default defineConfig({
  resolve: {
    // Resolve the workspace package from source so tests don't depend on a prior `pnpm build`.
    alias: [
      { find: /^@nakhoda\/shared\/paths$/, replacement: sharedSrc("paths.ts") },
      { find: /^@nakhoda\/shared$/, replacement: sharedSrc("index.ts") },
    ],
  },
  test: {
    include: ["test/**/*.test.ts"],
    environment: "node",
    restoreMocks: true,
    unstubEnvs: true,
    coverage: {
      provider: "v8",
      // shared/src/paths.ts is Node-only and exercised here through the alias above; shared has no test runner.
      include: ["src/**/*.ts", "../shared/src/paths.ts"],
      allowExternal: true,
      // Sonar runs from the repo root, so lcov paths must be repo-relative (packages/daemon/src/...).
      reporter: ["text", "text-summary", ["lcov", { projectRoot: "../.." }], "json-summary"],
      reportsDirectory: "coverage",
    },
  },
});
