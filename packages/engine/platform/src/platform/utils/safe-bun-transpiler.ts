/**
 * Safe wrapper around `Bun.Transpiler` that unconditionally disables
 * compile-time macros (`macro: false`) and Bun runtime helpers
 * (`allowBunRuntime: false`).
 *
 * Without `macro: false`, calling `transformSync()` on untrusted TypeScript or
 * JavaScript containing `import ... with { type: "macro" }` executes arbitrary
 * code inside the host Bun process at transpile time.
 */

export type SafeBunTranspilerOptions = Omit<Bun.TranspilerOptions, 'macro' | 'allowBunRuntime'>;

type EnforcedSafeTranspilerOptions = SafeBunTranspilerOptions & {
  readonly macro: false;
  readonly allowBunRuntime: false;
};

/**
 * Create a `Bun.Transpiler` with compile-time macros and Bun runtime helpers
 * unconditionally disabled.
 */
export function createSafeBunTranspiler(options: SafeBunTranspilerOptions = {}): Bun.Transpiler {
  const safeOptions: EnforcedSafeTranspilerOptions = {
    ...options,
    macro: false,
    allowBunRuntime: false,
  };
  return new Bun.Transpiler(safeOptions as unknown as Bun.TranspilerOptions);
}
