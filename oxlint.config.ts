import { createRequire } from "node:module";
import nkzw from "@nkzw/oxlint-config";
import { defineConfig, type OxlintConfig } from "oxlint";

// landmines ships its presets as JSON only, and a JSON import would type every rule
// level as `string`.
const landmines: OxlintConfig = createRequire(import.meta.url)(
  "@interfere/landmines/configs/recommended.json",
);

export default defineConfig({
  extends: [nkzw, landmines],
  env: nkzw.env,
  ignorePatterns: ["raycast-env.d.ts", "dist"],
  jsPlugins: [{ name: "raycast", specifier: "@raycast/eslint-plugin" }],
  rules: {
    "raycast/prefer-title-case": "error",
    "raycast/prefer-placeholders": "error",
    // False alarm: `armRequest` only sets a body for PUT and PATCH.
    "unicorn/no-invalid-fetch-options": "off",
    // Raycast bundles commands as CommonJS, which has no top-level await; it also
    // mistakes zod's `.catch()` for a promise chain.
    "unicorn/prefer-top-level-await": "off",
  },
});
