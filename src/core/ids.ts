/**
 * Shared structural-id rule (DR-3 amended, intra-core helper).
 *
 * Id-shaped strings pass verbatim; anything else becomes `<kind>-<hash8>` with
 * a deterministic unkeyed sha256 — the rule normalize/metrics/redact share.
 * The keyed HMAC placeholder helper stays in `redact.ts` (per-run secret).
 */

import { createHash } from "node:crypto";

/** The one structural-id pattern used across core. */
export const structuralIdPattern = /^[A-Za-z0-9._-]{1,128}$/;

/** Deterministic unkeyed `<sha256[0..8]>` used for id-hash placeholders. */
export function hash8(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex").slice(0, 8);
}

/** Gate `value` verbatim when id-shaped, else `<kind>-<hash8>`. */
export function structuralIdFor(kind: string, value: string): string {
  return structuralIdPattern.test(value) ? value : `${kind}-${hash8(value)}`;
}
