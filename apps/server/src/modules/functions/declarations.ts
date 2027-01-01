// Track L Task 9 (docs/reference/features/functions.md; 02 §3 FunctionsModule):
// `declarationsFor` -- the TypeScript declarations a function version's "Types" view shows and
// `GET /v1/function-versions/:id/types` serves (`{declarations}`).
import { HELPERS_DTS } from '@wb/functions';
import { toTypeScript, type FunctionVersion } from '@wb/types';

/**
 * `Input`/`Output` interfaces from the version's schemas, the `h` helper library's editor typings (`HELPERS_DTS`,
 * Task 2), then `main`'s own declared shape -- everything a function's code editor (or `tsc`, `tscDiagnostics` in
 * tests) needs to type-check a call against this version.
 */
export function declarationsFor(version: Pick<FunctionVersion, 'inputSchema' | 'outputSchema'>): string {
  return (
    toTypeScript(version.inputSchema, 'Input') +
    toTypeScript(version.outputSchema, 'Output') +
    HELPERS_DTS +
    'declare function main(input: Input, h: Helpers): Output;\n'
  );
}
