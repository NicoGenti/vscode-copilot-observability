/**
 * Core-owned scan entry point.
 *
 * The server never imports the adapter (DR-13: `adapter <- core <- server`).
 * Core owns the read-only scan + normalize step; `root` is the only option the
 * server needs (`VSC_OBSERVABILITY_ROOT` override), and omitting it keeps the
 * adapter's runtime default of `%APPDATA%/Code/User`.
 */

import { scanVsCodeStorage } from "../adapter/index.ts";

import { normalizeScan } from "./normalize.ts";
import type { NormalizedScan } from "./types.ts";

/** Options accepted by {@link runScan}; mirrors the adapter's `root` / `copilotHome` overrides. */
export interface RunScanOptions {
  /** Storage root; omit to resolve `%APPDATA%/Code/User` at runtime. */
  root?: string;
  /**
   * Copilot home root for the `.copilot` CLI surfaces. Omit with an explicit
   * `root` to keep the adapter's fixture-scan default (home surfaces skipped).
   */
  copilotHome?: string;
}

/**
 * Scan VS Code storage read-only and normalize the result in one step.
 *
 * The adapter's own diagnostics are passed back into `normalizeScan` so they
 * survive into the normalized scan exactly as before.
 */
export async function runScan(options: RunScanOptions = {}): Promise<NormalizedScan> {
  const result = await scanVsCodeStorage(options);
  return normalizeScan(result, result.diagnostics);
}
