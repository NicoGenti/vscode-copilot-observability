import { execSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, rmSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { stdout } from "node:process";
import { fileURLToPath } from "node:url";
import { build } from "vite";

/**
 * Reproducible extension build (card 026 Phase 4), run from the repo root via
 * `npm run build:extension`.
 *
 * Pipeline: build the dashboard UI (`dist-ui`) -> bundle the extension host
 * entry (`vite.extension.config.ts` -> `extension/dist/extension.cjs`) -> copy
 * `dist-ui/`, `LICENSE` and `CHANGELOG.md` into `extension/` so the
 * `.vscodeignore` ship list resolves to the exact bundled layout. Also
 * pre-creates `dist-extension/` for the `vsce package -o` output directory
 * (Phase 0 finding: the parent directory must already exist).
 */

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const extensionDir = join(repoRoot, "extension");
const distUiDir = join(repoRoot, "dist-ui");
const extensionDistUiDir = join(extensionDir, "dist-ui");
const distExtensionDir = join(repoRoot, "dist-extension");

execSync("npm run build:ui", { cwd: repoRoot, stdio: "inherit" });

if (!existsSync(join(distUiDir, "index.html"))) {
  throw new Error("dist-ui/index.html is missing after build:ui");
}

await build({
  root: repoRoot,
  configFile: join(repoRoot, "vite.extension.config.ts"),
});

const extensionBundle = join(extensionDir, "dist", "extension.cjs");
if (!existsSync(extensionBundle)) {
  throw new Error("extension bundle is missing after the vite build");
}

rmSync(extensionDistUiDir, { recursive: true, force: true });
cpSync(distUiDir, extensionDistUiDir, { recursive: true });
cpSync(join(repoRoot, "LICENSE"), join(extensionDir, "LICENSE"));
cpSync(join(repoRoot, "CHANGELOG.md"), join(extensionDir, "CHANGELOG.md"));
mkdirSync(distExtensionDir, { recursive: true });
rmSync(join(distExtensionDir, "vscode-copilot-observability.vsix"), { force: true });

stdout.write("extension build ready: dist/extension.cjs, dist-ui assets and docs copied\n");
