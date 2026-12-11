import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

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
    coverage: {
      provider: "v8",
      // index.ts is the process entrypoint (runs main() on import); command logic lives in testable modules.
      include: ["src/**/*.ts"],
      exclude: ["src/index.ts"],
      // Sonar runs from the repo root, so lcov paths must be repo-relative (packages/cli/src/...).
      reporter: ["text", "text-summary", ["lcov", { projectRoot: "../.." }], "json-summary"],
      reportsDirectory: "coverage",
    },
  },
});
