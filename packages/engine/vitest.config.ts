import { defineConfig } from "vitest/config";
export default defineConfig({
  test: {
    include: ["test/**/*.test.ts"],
    fileParallelism: false, // DB tests share one test database
    testTimeout: 30000,
  },
});
