import js from "@eslint/js";
import globals from "globals";
import { createRequire } from "node:module";

// Directory URL: the trailing slash makes createRequire resolve from that
// directory (a bare path resolves as a file); `npm install` must not drop it.
const require = createRequire(new URL("./tools/lint/", import.meta.url));
const tseslint = require("typescript-eslint");

export default tseslint.config(
  {
    ignores: [
      "node_modules/**",
      "dist/**",
      "dist-*/**",
      "dist-extension/**",
      "extension/dist/**",
      "extension/dist-ui/**",
      "*.vsix",
      "coverage/**",
      ".context/**",
      "plan/**",
      ".opencode/**",
      "site/.astro/**",
      "package-lock.json",
    ],
  },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    files: ["**/*.{js,ts,tsx}"],
    languageOptions: {
      ecmaVersion: "latest",
      sourceType: "module",
      globals: { ...globals.node },
    },
    rules: {
      "@typescript-eslint/no-unused-vars": [
        "error",
        { argsIgnorePattern: "^_", varsIgnorePattern: "^_" },
      ],
    },
  },
  {
    files: ["src/web/**/*.{ts,tsx}"],
    languageOptions: {
      globals: { ...globals.browser },
    },
  },
);
