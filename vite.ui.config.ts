import { fileURLToPath } from "node:url";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

/**
 * Build lane for the browser UI.
 *
 * `src/web/` is the Vite project root and emits into `dist-ui/`, which the
 * local server serves. `base` is `/ui/` because the server returns
 * `index.html` only at `GET /` and serves hashed assets under `/ui/*`.
 * Sourcemaps stay off: no UI source is shipped next to the assets.
 */

export default defineConfig({
  root: fileURLToPath(new URL("./src/web", import.meta.url)),
  base: "/ui/",
  plugins: [react(), tailwindcss()],
  resolve: {
    // `recharts@3.11.0` imports `isFragment` from its `react-is` peer, which is
    // absent from the installed tree/lockfile. A local shim avoids adding a new
    // dependency (out of scope for Phase 5); see the shim's doc comment.
    alias: {
      "react-is": fileURLToPath(
        new URL("./src/web/lib/vendor/react-is.ts", import.meta.url),
      ),
    },
  },
  build: {
    outDir: fileURLToPath(new URL("./dist-ui", import.meta.url)),
    emptyOutDir: true,
    sourcemap: false,
  },
});
