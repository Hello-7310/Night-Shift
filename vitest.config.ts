import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    environment: "node",
    include: ["tests/**/*.test.ts"],
    globals: false,
    testTimeout: 15_000,
    coverage: {
      provider: "v8",
      reporter: ["text", "lcov", "json-summary"],
      reportsDirectory: "coverage",
      include: ["crew/**/*.ts", "report/**/*.ts"],
      exclude: [
        "crew/index.ts",
        "crew/types.ts",
        "**/*.d.ts"
      ]
    }
  }
});
