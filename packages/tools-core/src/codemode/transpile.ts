import { assertNoPluginImportMacros, transpilerFor } from '../plugins/bundler.ts';
import { ownAsyncFunctions } from './async-functions.ts';

/**
 * Transpile TypeScript codemode source into an async IIFE while rejecting any `import`, `export`,
 * or Bun import attribute macro declarations BEFORE `Bun.Transpiler` ever parses the code.
 * For a long script a thread does it ("transpile-worker-entry.ts").
 */
export function transpileCodemodeTypeScript(source: string): string {
  const wrapped = `async function __codemode_main__() {\n${source}\n}\n__codemode_main__();\n`;
  // Triple-parser validation (TypeScript ECMA-262 AST + Bun.Transpiler.scanImports + tree-sitter)
  // MUST run before Bun.Transpiler.scan()/transformSync(), which otherwise evaluates Bun
  // `with { type: "macro" }` / `assert { type: "macro" }` imports directly in the host process.
  assertNoPluginImportMacros(wrapped, '.ts', 'codemode.ts', { forbidAllImportsAndExports: true });
  const transpiler = transpilerFor('ts');
  const scanned = transpiler.scan(wrapped);
  if (scanned.imports.length > 0 || scanned.exports.length > 0) {
    throw new Error('Codemode scripts cannot contain import or export declarations.');
  }
  try {
    return transpiler.transformSync(ownAsyncFunctions(wrapped, '__codemode_main__'));
  } catch {
    // The script runs as it is, or the mistake is its own.
    return transpiler.transformSync(wrapped);
  }
}
