import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

export default defineConfig({
  resolve: {
    alias: {
      "@": fileURLToPath(new URL("./src", import.meta.url)),
      "@shared": fileURLToPath(new URL("./shared", import.meta.url)),
    },
  },
  // mobile/ has its own tsconfig, which needs packages the root install (and CI) doesn't have.
  tsconfig: "./tsconfig.app.json",
  test: { include: ["test/**/*.test.ts", "src/**/*.test.{ts,tsx}"], environment: "node" },
});
