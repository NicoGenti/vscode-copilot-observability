/**
 * Glass design tokens, as typed data for the contrast test (DR-7).
 *
 * The CSS in `src/web/styles.css` mirrors these exact strings under the same
 * `--glass-*` custom properties; `test/web-tokens.test.ts` asserts the mirror
 * and computes WCAG contrast over the *composited* surface (glass alpha fill
 * blended over the dark base), not over an assumed opaque panel.
 *
 * Dark is the only theme applied in v1. `LIGHT_THEME` exists in code for a
 * future light mode but is never exposed as a selectable theme (DR-7); the CSS
 * only defines it under `.light-theme`, a class nothing ever sets.
 *
 * Pure math only: no DOM, no Node built-ins.
 */

/** Straight sRGB colour with an alpha channel in the 0–1 range. */
export interface Rgba {
  r: number;
  g: number;
  b: number;
  a: number;
}

/**
 * The dark-first glass palette. Keys map 1:1 to `--glass-*` CSS properties via
 * {@link DARK_CSS_VARIABLES}. Surfaces are translucent fills; text is opaque.
 */
export const DARK_THEME = {
  base: "#070910",
  panel: "rgba(16, 20, 30, 0.72)",
  raised: "rgba(26, 31, 44, 0.78)",
  input: "rgba(9, 11, 18, 0.78)",
  toast: "rgba(21, 26, 37, 0.94)",
  textPrimary: "#f3f6fc",
  textSecondary: "#c9d2e0",
  textMuted: "#a4aec0",
  textInverse: "#081018",
  accent: "#6d94e8",
  accentText: "#a6c2f2",
  danger: "#f59ca6",
  success: "#84d6aa",
  warning: "#f6cb84",
  borderHairline: "rgba(154, 178, 224, 0.12)",
  borderControl: "rgba(190, 208, 242, 0.46)",
  focusRing: "#94b6f4",
  chartBar: "#7199e6",
  chartLine: "#a79ce8",
} as const;

/** Reserved light palette: defined in code, never applied in v1 (DR-7). */
export const LIGHT_THEME: Record<keyof typeof DARK_THEME, string> = {
  base: "#eef1f7",
  panel: "rgba(255, 255, 255, 0.72)",
  raised: "rgba(255, 255, 255, 0.88)",
  input: "rgba(255, 255, 255, 0.95)",
  toast: "rgba(255, 255, 255, 0.96)",
  textPrimary: "#0d1520",
  textSecondary: "#2c3a52",
  textMuted: "#46536e",
  textInverse: "#ffffff",
  accent: "#1f5fd6",
  accentText: "#17408f",
  danger: "#a11424",
  success: "#14633d",
  warning: "#7a4a00",
  borderHairline: "rgba(13, 21, 32, 0.14)",
  borderControl: "rgba(13, 21, 32, 0.5)",
  focusRing: "#1f5fd6",
  chartBar: "#1f5fd6",
  chartLine: "#5b3ec8",
};

/** CSS custom property name for each dark token (must match `styles.css`). */
export const DARK_CSS_VARIABLES: Record<keyof typeof DARK_THEME, string> = {
  base: "--glass-base",
  panel: "--glass-panel",
  raised: "--glass-raised",
  input: "--glass-input",
  toast: "--glass-toast",
  textPrimary: "--glass-text-primary",
  textSecondary: "--glass-text-secondary",
  textMuted: "--glass-text-muted",
  textInverse: "--glass-text-inverse",
  accent: "--glass-accent",
  accentText: "--glass-accent-text",
  danger: "--glass-danger",
  success: "--glass-success",
  warning: "--glass-warning",
  borderHairline: "--glass-border-hairline",
  borderControl: "--glass-border-control",
  focusRing: "--glass-focus-ring",
  chartBar: "--glass-chart-bar",
  chartLine: "--glass-chart-line",
};

/** Pair classification: normal text needs 4.5:1, large text/UI needs 3:1. */
export type ContrastKind = "text" | "largeText" | "ui";

/** One mechanically measured contrast pair used in dark theme. */
export interface ContrastPair {
  id: string;
  /** Token used as the foreground. */
  foreground: keyof typeof DARK_THEME;
  /** Translucent (or solid) fill the foreground sits on. */
  surface: keyof typeof DARK_THEME;
  /** Opaque base the surface composited over. */
  base: keyof typeof DARK_THEME;
  kind: ContrastKind;
  threshold: number;
}

/**
 * The pairs the UI actually renders. Every pair is measured over the
 * composited surface, so `panel` is blended over `base` before the ratio is
 * taken.
 */
export const DARK_CONTRAST_PAIRS: readonly ContrastPair[] = [
  { id: "primary-on-panel", foreground: "textPrimary", surface: "panel", base: "base", kind: "text", threshold: 4.5 },
  { id: "secondary-on-panel", foreground: "textSecondary", surface: "panel", base: "base", kind: "text", threshold: 4.5 },
  { id: "muted-on-panel", foreground: "textMuted", surface: "panel", base: "base", kind: "text", threshold: 4.5 },
  { id: "muted-on-raised", foreground: "textMuted", surface: "raised", base: "base", kind: "text", threshold: 4.5 },
  { id: "primary-on-raised", foreground: "textPrimary", surface: "raised", base: "base", kind: "text", threshold: 4.5 },
  { id: "primary-on-toast", foreground: "textPrimary", surface: "toast", base: "base", kind: "text", threshold: 4.5 },
  { id: "muted-on-input", foreground: "textMuted", surface: "input", base: "base", kind: "text", threshold: 4.5 },
  { id: "accent-text-on-panel", foreground: "accentText", surface: "panel", base: "base", kind: "text", threshold: 4.5 },
  { id: "danger-on-panel", foreground: "danger", surface: "panel", base: "base", kind: "text", threshold: 4.5 },
  { id: "success-on-panel", foreground: "success", surface: "panel", base: "base", kind: "text", threshold: 4.5 },
  { id: "warning-on-panel", foreground: "warning", surface: "panel", base: "base", kind: "text", threshold: 4.5 },
  { id: "inverse-on-accent", foreground: "textInverse", surface: "accent", base: "base", kind: "text", threshold: 4.5 },
  { id: "control-border-on-panel", foreground: "borderControl", surface: "panel", base: "base", kind: "ui", threshold: 3 },
  { id: "focus-ring-on-panel", foreground: "focusRing", surface: "panel", base: "base", kind: "ui", threshold: 3 },
  { id: "chart-bar-on-panel", foreground: "chartBar", surface: "panel", base: "base", kind: "ui", threshold: 3 },
  { id: "chart-line-on-panel", foreground: "chartLine", surface: "panel", base: "base", kind: "ui", threshold: 3 },
] as const;

/** Parse `#rgb`, `#rrggbb`, `rgb(...)` or `rgba(...)` into {@link Rgba}. */
export function parseColor(value: string): Rgba {
  const input = value.trim();
  if (input.startsWith("#")) {
    const hex = input.slice(1);
    if (hex.length === 3) {
      const [r, g, b] = hex.split("").map((part) => Number.parseInt(`${part}${part}`, 16));
      return { r: r ?? 0, g: g ?? 0, b: b ?? 0, a: 1 };
    }
    if (hex.length === 6) {
      const r = Number.parseInt(hex.slice(0, 2), 16);
      const g = Number.parseInt(hex.slice(2, 4), 16);
      const b = Number.parseInt(hex.slice(4, 6), 16);
      return { r, g, b, a: 1 };
    }
    throw new Error(`unsupported hex colour: ${value}`);
  }

  const match = /^rgba?\(([^)]+)\)$/i.exec(input);
  if (match === null) throw new Error(`unsupported colour: ${value}`);
  const parts = (match[1] ?? "").split(",").map((part) => part.trim());
  const channel = (part: string | undefined): number => {
    const parsed = Number(part);
    if (!Number.isFinite(parsed)) throw new Error(`invalid colour channel: ${value}`);
    return parsed;
  };
  const alpha = parts.length >= 4 ? Number(parts[3]) : 1;
  return {
    r: channel(parts[0]),
    g: channel(parts[1]),
    b: channel(parts[2]),
    a: Number.isFinite(alpha) ? Math.min(1, Math.max(0, alpha)) : 1,
  };
}

/** Alpha-composite `fill` over `backdrop` and return the opaque result. */
export function composite(fill: Rgba, backdrop: Rgba): Rgba {
  const alpha = fill.a + backdrop.a * (1 - fill.a);
  if (alpha <= 0) return { r: 0, g: 0, b: 0, a: 0 };
  const mix = (front: number, back: number): number =>
    (front * fill.a + back * backdrop.a * (1 - fill.a)) / alpha;
  return {
    r: mix(fill.r, backdrop.r),
    g: mix(fill.g, backdrop.g),
    b: mix(fill.b, backdrop.b),
    a: alpha,
  };
}

function linearChannel(channel: number): number {
  const value = Math.min(255, Math.max(0, channel)) / 255;
  return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
}

/** WCAG relative luminance. */
export function relativeLuminance(color: Rgba): number {
  return (
    0.2126 * linearChannel(color.r) +
    0.7152 * linearChannel(color.g) +
    0.0722 * linearChannel(color.b)
  );
}

/** WCAG contrast ratio between two colours (order independent, 1–21). */
export function contrastRatio(a: Rgba, b: Rgba): number {
  const first = relativeLuminance(a);
  const second = relativeLuminance(b);
  const lighter = Math.max(first, second);
  const darker = Math.min(first, second);
  return (lighter + 0.05) / (darker + 0.05);
}

/** Composite a token's surface over the base and return its effective colour. */
export function compositedSurface(
  surface: keyof typeof DARK_THEME,
  base: keyof typeof DARK_THEME,
): Rgba {
  return composite(parseColor(DARK_THEME[surface]), parseColor(DARK_THEME[base]));
}

/** Measure one contrast pair over its composited surface. */
export function measureContrast(pair: ContrastPair): number {
  const surface = compositedSurface(pair.surface, pair.base);
  const foreground = composite(parseColor(DARK_THEME[pair.foreground]), surface);
  return contrastRatio(foreground, surface);
}
