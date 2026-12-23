import { builtinModules } from "node:module";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vite";

/**
 * Build lane for the VS Code extension host entry.
 *
 * Produces a single CommonJS artifact at `extension/dist/extension.cjs`
 * (`extension/package.json` `main` points there). Every in-repo import is
 * bundled; Node built-ins and the `vscode` host module stay external, since
 * the extension host injects `vscode` at runtime. Mirrors the SSR bundle
 * shape of `vite.server.config.ts`.
 */

const EXTENSION_ENTRY = fileURLToPath(new URL("./src/extension/extension.ts", import.meta.url));

const NODE_BUILTIN = (id: string): boolean =>
  id.startsWith("node:") || builtinModules.includes(id);

const EXTERNAL = (id: string): boolean => id === "vscode" || NODE_BUILTIN(id);

export default defineConfig({
  ssr: { noExternal: true },
  build: {
    ssr: EXTENSION_ENTRY,
    outDir: "extension/dist",
    emptyOutDir: true,
    minify: false,
    sourcemap: false,
    target: "node22",
    rollupOptions: {
      external: EXTERNAL,
      output: {
        format: "cjs",
        codeSplitting: false,
        entryFileNames: "extension.cjs",
      },
    },
  },
});
