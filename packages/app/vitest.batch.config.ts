import { resolve } from "node:path";
import AutoImport from "unplugin-auto-import/vite";
import { defineConfig } from "vitest/config";

export default defineConfig({
  plugins: [
    AutoImport({
      imports: ["vue", "pinia"],
    }),
  ],
  resolve: {
    alias: {
      "@renderer": resolve(__dirname, "src/renderer/src"),
    },
  },
  test: {
    environment: "node",
    globals: true,
  },
});
