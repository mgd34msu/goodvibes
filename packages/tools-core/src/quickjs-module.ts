import { readFileSync } from 'node:fs';
import { inBackground } from '@goodvibes/sandbox/worker-thread-state';
import RELEASE_SYNC from '@jitl/quickjs-wasmfile-release-sync';
import quickjsWasmPath from '@jitl/quickjs-wasmfile-release-sync/wasm' with { type: 'file' };
import {
  newQuickJSWASMModuleFromVariant,
  newVariant,
  type QuickJSWASMModule,
} from 'quickjs-emscripten-core';

let compiledWasmPromise: Promise<WebAssembly.Module> | undefined;

async function getCompiledQuickJsWasmModule(): Promise<WebAssembly.Module> {
  if (!compiledWasmPromise) {
    compiledWasmPromise = inBackground(async () => {
      const bytes =
        typeof Bun !== 'undefined'
          ? await Bun.file(quickjsWasmPath).arrayBuffer()
          : readFileSync(quickjsWasmPath);
      return WebAssembly.compile(bytes);
    }).catch((err) => {
      compiledWasmPromise = undefined;
      throw err;
    });
  }
  return compiledWasmPromise;
}

/**
 * Return the resolved path of the bundled QuickJS WASM binary (a real filesystem
 * path in source mode, or `/$bunfs/root/emscripten-module-*.wasm` in compiled binaries).
 */
export function getEmbeddedQuickJsWasmPath(): string {
  return quickjsWasmPath;
}

/**
 * Instantiate a fresh QuickJS WASM module with isolated linear memory from the
 * statically embedded WASM asset so both source checkouts and `bun build --compile`
 * single-file release binaries load QuickJS cleanly without external `node_modules`.
 */
export async function createIsolatedQuickJsModule(): Promise<QuickJSWASMModule> {
  const wasmModule = await getCompiledQuickJsWasmModule();
  const embeddedVariant = newVariant(RELEASE_SYNC, { wasmModule });
  return newQuickJSWASMModuleFromVariant(embeddedVariant);
}
