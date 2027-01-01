import { ServerScript } from "./server-script";
import { INIT_SCRIPT } from "./init-model";

/** Render in the root layout, first child of `<body>`: applies the saved light/dark choice and the Violet palette to `<html>` before first paint, in one script. */
export function InitScripts() {
  return <ServerScript code={INIT_SCRIPT} />;
}
