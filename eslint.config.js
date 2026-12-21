import eslint from "@eslint/js";
import tseslint from "typescript-eslint";

export default tseslint.config(
  {
    ignores: ["dist/**", "node_modules/**", "eslint.config.js"],
  },
  eslint.configs.recommended,
  ...tseslint.configs.strictTypeChecked,
  {
    languageOptions: {
      parserOptions: {
        projectService: true,
        tsconfigRootDir: import.meta.dirname,
      },
    },
    rules: {
      "@typescript-eslint/restrict-template-expressions": [
        "error",
        { allowNumber: true },
      ],
    },
  },
  {
    files: ["src/**/*.ts"],
    rules: {
      "no-restricted-imports": [
        "error",
        {
          patterns: [
            {
              group: ["node:*", "node:*/*"],
              message: "The domain core is pure: no Node-only imports.",
            },
          ],
        },
      ],
      "no-restricted-syntax": [
        "error",
        {
          selector: "MemberExpression[object.name='Date']",
          message:
            "Do not use Date in the domain core. Pass time in and use Instant.",
        },
        {
          selector: "NewExpression[callee.name='Date']",
          message: "Do not use Date in the domain core. Pass time in.",
        },
        {
          selector: "CallExpression[callee.name='fetch']",
          message: "No network in the domain core.",
        },
        {
          selector: "CallExpression[callee.property.name='now'][callee.object.name='Date']",
          message: "Pass time in. Domain logic must not call Date.now.",
        },
        {
          selector: "CallExpression[callee.property.name='random'][callee.object.name='Math']",
          message: "Domain logic must not call Math.random.",
        },
      ],
    },
  },
  {
    files: ["test/**/*.ts"],
    rules: {
      // node:test's describe/it are registered for their side effect.
      "@typescript-eslint/no-floating-promises": "off",
      "@typescript-eslint/no-unnecessary-condition": "off",
    },
  },
);
