import { defineConfig, globalIgnores } from "eslint/config";
import { fixupPluginRules } from "@eslint/compat";
import nextVitals from "eslint-config-next/core-web-vitals";
import nextTs from "eslint-config-next/typescript";

// eslint-plugin-react, -import and -jsx-a11y still use APIs ESLint 10 removed; fixupPluginRules shims them.
const FIX = ["react", "import", "jsx-a11y"];
const shimmed = [...nextVitals, ...nextTs].map((c) =>
  c.plugins ? { ...c, plugins: Object.fromEntries(Object.entries(c.plugins).map(([k, p]) => [k, FIX.includes(k) ? fixupPluginRules(p) : p])) } : c,
);

const eslintConfig = defineConfig([
  ...shimmed,
  globalIgnores([".next/**", "out/**", "build/**", "next-env.d.ts"]),
]);

export default eslintConfig;
