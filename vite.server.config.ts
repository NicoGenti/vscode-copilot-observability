import { builtinModules } from "node:module";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vite";

/**
 * Build lane for the local HTTP server.
 *
 * Produces a single node-runnable ESM artifact at `dist-server/server.mjs` so
 * the shipped package never relies on Node type-stripping inside
 * `node_modules`. Every npm package import is bundled; only Node built-ins stay
 * external, matching the package engine floor (Node 22).
 *
 * The `#!/usr/bin/env node` banner makes the bundle directly executable: npm
 * `bin` shims run it without an explicit `node` interpreter.
 */

const SERVER_ENTRY = fileURLToPath(new URL("./src/server/index.ts", import.meta.url));

const NODE_BUILTIN = (id: string): boolean => id.startsWith("node:") || builtinModules.includes(id);

export default defineConfig({
  ssr: { noExternal: true },
  build: {
    ssr: SERVER_ENTRY,
    outDir: "dist-server",
    emptyOutDir: true,
    minify: false,
    sourcemap: false,
    target: "node22",
    rollupOptions: {
      external: NODE_BUILTIN,
      output: {
        format: "es",
        codeSplitting: false,
        entryFileNames: "server.mjs",
        banner: "#!/usr/bin/env node",
      },
    },
  },
});
