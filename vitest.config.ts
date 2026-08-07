import { defineConfig } from "vitest/config";
import path from "path";

// Unit tests only — the ported pigeon utils are pure ES modules, so no DOM
// environment is needed (the one DOM-dependent path, drag.ts's count ghost, is
// wrapped in try/catch and no-ops without a `document`; see drag.test.ts).
//
// A separate config from vite.config.ts on purpose: that one is Tauri-shaped
// (fixed dev port, strictPort, src-tauri watch ignores) and carries the React
// plugin, none of which a node-environment unit run needs.
export default defineConfig({
  resolve: {
    alias: {
      "@": path.resolve(__dirname, "./src"),
    },
  },
  test: {
    environment: "node",
    include: ["src/**/*.test.ts", "src/**/*.test.tsx"],
  },
});
