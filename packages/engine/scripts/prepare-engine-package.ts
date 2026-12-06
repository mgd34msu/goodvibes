import {
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  rmSync,
} from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { AMBIENT_DECLARATIONS, RUNTIME_ASSETS } from './engine-package-lists.ts';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ENGINE_ROOT = resolve(__dirname, '..');
const PLATFORM_DIST = resolve(ENGINE_ROOT, 'platform/dist');
const SOURCE_ARTIFACTS = resolve(
  ENGINE_ROOT,
  'contracts/artifacts',
);
const DIST_ARTIFACTS = resolve(
  PLATFORM_DIST,
  'contracts/artifacts',
);

/**
 * Ambient module declarations that must reach dist so CONSUMERS can use them.
 *
 * `sql-js.d.ts` declares the shape of `sql.js`, which ships no types of its
 * own. tsc treats an ambient .d.ts as an input, never an output, so it never
 * appeared under dist and never reached the published package, and every
 * surface that imports `sql.js` (the daemon's sqlite store, the TUI's
 * dependency probe) had to keep its own byte-identical copy of the declaration
 * to typecheck at all. Copying it here makes the engine the one place the shape
 * is written; consumers reach it through the `./sql-js` export with a single
 * `/// <reference types="@goodvibes/engine/platform/sql-js" />`.
 *
 * Ambient declarations are global by nature, so this list stays deliberately
 * short: only declarations a consumer genuinely needs. The other files in
 * `platform/types/` (peer-deps, vendor-deps, wasm-files, pdfjs-dist) describe
 * the engine's own build inputs and are not shipped.
 */

function ensureExists(path: string): void {
  if (!existsSync(path)) {
    throw new Error(`Expected path to exist: ${path}`);
  }
}

ensureExists(PLATFORM_DIST);
ensureExists(SOURCE_ARTIFACTS);

rmSync(DIST_ARTIFACTS, { recursive: true, force: true });
mkdirSync(resolve(PLATFORM_DIST, 'contracts'), { recursive: true });
cpSync(SOURCE_ARTIFACTS, DIST_ARTIFACTS, { recursive: true });

for (const asset of [...RUNTIME_ASSETS, ...AMBIENT_DECLARATIONS]) {
  const source = resolve(ENGINE_ROOT, 'platform/src', asset);
  ensureExists(source);
  const target = resolve(PLATFORM_DIST, asset);
  mkdirSync(dirname(target), { recursive: true });
  copyFileSync(source, target);
}

console.log('prepared engine package');
