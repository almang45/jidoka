// @ts-check
import js from "@eslint/js";
import reactHooks from "eslint-plugin-react-hooks";
import globals from "globals";
import tseslint from "typescript-eslint";

export default tseslint.config(
  {
    ignores: [
      "**/dist/**",
      "**/node_modules/**",
      "**/*.tsbuildinfo",
      "src-tauri/**",
      ".claude/**",
      "**/coverage/**",
    ],
  },
  js.configs.recommended,
  ...tseslint.configs.recommendedTypeChecked,
  {
    languageOptions: {
      parserOptions: {
        // projectService resolves each file's nearest tsconfig, so web (bundler) and node packages type-check correctly.
        projectService: true,
        tsconfigRootDir: import.meta.dirname,
      },
    },
    linterOptions: {
      reportUnusedDisableDirectives: "error",
    },
    rules: {
      "no-empty": ["error", { allowEmptyCatch: false }],
      "@typescript-eslint/no-floating-promises": "error",
      "@typescript-eslint/no-misused-promises": "error",
      "@typescript-eslint/no-unused-vars": [
        "error",
        { argsIgnorePattern: "^_", varsIgnorePattern: "^_", caughtErrorsIgnorePattern: "^_" },
      ],
      "@typescript-eslint/consistent-type-imports": "error",
      eqeqeq: ["error", "always", { null: "ignore" }],
      // Catches swallowed rejections like `.catch(() => {})`, which `no-empty` does not see.
      "@typescript-eslint/no-empty-function": "error",
    },
  },
  {
    // TODO(lint-debt): pre-existing violations downgraded to warn so CI can gate on everything else; promote each back to error once its count hits zero.
    files: ["packages/*/src/**/*.{ts,tsx}"],
    rules: {
      "@typescript-eslint/no-empty-function": "warn",
      "@typescript-eslint/no-floating-promises": "warn",
      "@typescript-eslint/no-misused-promises": "warn",
      "@typescript-eslint/no-base-to-string": "warn",
      "@typescript-eslint/no-unsafe-argument": "warn",
      "@typescript-eslint/no-unsafe-assignment": "warn",
      "@typescript-eslint/no-unsafe-call": "warn",
      "@typescript-eslint/no-unsafe-member-access": "warn",
      "@typescript-eslint/no-unsafe-return": "warn",
      "@typescript-eslint/no-unnecessary-type-assertion": "warn",
      "@typescript-eslint/prefer-promise-reject-errors": "warn",
      "no-useless-assignment": "warn",
    },
  },
  {
    files: ["packages/*/test/**/*.{ts,tsx}"],
    languageOptions: {
      // Test files sit outside each package's build tsconfig; tsconfig.test.json covers them.
      parserOptions: { projectService: false, project: ["packages/*/tsconfig.test.json"] },
    },
    rules: {
      // Vitest's `importOriginal<typeof import("…")>()` inside hoisted vi.mock factories needs inline import types.
      "@typescript-eslint/consistent-type-imports": ["error", { disallowTypeAnnotations: false }],
      // `expect(mock.method)` and async mock implementations of async interfaces are idiomatic in Vitest.
      "@typescript-eslint/unbound-method": "off",
      "@typescript-eslint/require-await": "off",
      // Mock payloads and parsed JSON responses are `any` by nature in tests.
      "@typescript-eslint/no-unsafe-assignment": "warn",
      "@typescript-eslint/no-unsafe-member-access": "warn",
      "@typescript-eslint/no-unsafe-return": "warn",
    },
  },
  {
    files: ["packages/daemon/**/*.ts", "packages/cli/**/*.ts", "packages/shared/**/*.ts"],
    languageOptions: { globals: globals.node },
  },
  {
    files: ["packages/web/src/**/*.{ts,tsx}", "packages/web/test/**/*.{ts,tsx}"],
    languageOptions: { globals: globals.browser },
    plugins: { "react-hooks": reactHooks },
    rules: reactHooks.configs["recommended-latest"].rules,
  },
  {
    // Build/tool config files live outside every tsconfig `include`, so type-aware rules can't run on them.
    files: ["*.js", "**/vite.config.ts", "**/vitest.config.ts", "**/*.config.{js,mjs,cjs}"],
    extends: [tseslint.configs.disableTypeChecked],
    languageOptions: { globals: globals.node },
  },
);
