import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

const sharedSrc = (file: string): string => fileURLToPath(new URL(`../shared/src/${file}`, import.meta.url));

export default defineConfig({
  resolve: {
    // Resolve the workspace package from source so tests don't depend on a prior `pnpm build`.
    alias: [
      { find: /^@nakhoda\/shared\/paths$/, replacement: sharedSrc("paths.ts") },
      { find: /^@nakhoda\/shared$/, replacement: sharedSrc("index.ts") },
    ],
  },
  esbuild: { jsx: "automatic" },
  test: {
    include: ["test/**/*.test.{ts,tsx}"],
    environment: "jsdom",
    restoreMocks: true,
    coverage: {
      provider: "v8",
      // main.tsx only mounts <App/> into the page.
      include: ["src/**/*.{ts,tsx}"],
      exclude: ["src/main.tsx"],
      // Sonar runs from the repo root, so lcov paths must be repo-relative (packages/web/src/...).
      reporter: ["text", "text-summary", ["lcov", { projectRoot: "../.." }], "json-summary"],
      reportsDirectory: "coverage",
    },
  },
});
