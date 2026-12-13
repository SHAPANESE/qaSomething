import js from "@eslint/js";
import tseslint from "typescript-eslint";

export default tseslint.config(
  { ignores: ["dist/**", "node_modules/**", "coverage/**", "fixtures/**"] },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    files: [".claude/skills/qa-explain/assets/annotate.js"],
    languageOptions: { globals: { document: "readonly", Node: "readonly" } },
    // The browser evaluates this file as a function expression.
    rules: { "@typescript-eslint/no-unused-expressions": "off" },
  },
  {
    rules: {
      "@typescript-eslint/no-unused-vars": ["error", { argsIgnorePattern: "^_", varsIgnorePattern: "^_" }],
    },
  },
);
