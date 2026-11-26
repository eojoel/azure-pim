import landmines from "@interfere/landmines/configs/recommended.json" with { type: "json" };
import nkzw from "@nkzw/oxlint-config";
import { defineConfig } from "oxlint";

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
