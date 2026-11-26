/**
 * Minimal local stand-in for the one symbol Recharts imports from `react-is`.
 *
 * Why this exists: `recharts@3.11.0` declares `react-is` as a peer dependency
 * and `es6/util/ReactUtils.js` does `import { isFragment } from "react-is"`,
 * but the installed dependency tree and `package-lock.json` do not contain the
 * package. Adding a new dependency is out of scope for Phase 5, so
 * `vite.ui.config.ts` aliases the `react-is` specifier to this module instead.
 *
 * The surface is intentionally tiny: a repository-wide scan of `node_modules`
 * finds exactly one `react-is` import, and it only needs `isFragment`. React 19
 * exposes the fragment type as the registered symbol below, matching the
 * official `react-is` check.
 */

import { isValidElement } from "react";

const REACT_FRAGMENT_TYPE = Symbol.for("react.fragment");

/** True when `value` is a React element whose type is `React.Fragment`. */
export function isFragment(value: unknown): boolean {
  return (
    isValidElement(value) &&
    (value as { type?: unknown }).type === REACT_FRAGMENT_TYPE
  );
}
