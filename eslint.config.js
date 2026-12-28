import js from "@eslint/js";
import tseslint from "typescript-eslint";

const nodeGlobals = {
  process: "readonly",
  console: "readonly",
};

export default tseslint.config(
  { ignores: ["dist/", "node_modules/", "coverage/"] },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    files: ["bin/**/*.js", "scripts/**/*.mjs"],
    languageOptions: { globals: nodeGlobals },
  },
  {
    // OpenCode loads these as they are, in Bun.
    files: ["assets/opencode/*.js"],
    languageOptions: { globals: { ...nodeGlobals, setTimeout: "readonly", clearTimeout: "readonly", AbortController: "readonly" } },
  },
);
