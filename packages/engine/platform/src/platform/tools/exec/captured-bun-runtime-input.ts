/**
 * Ordinary Bun is an explicit, pinned runtime input, never a PATH fallback.
 * The executable is pinned at construction (canonical path and stat identity),
 * proven an ordinary interpreter once in an empty boundary, and mounted
 * read-only at /captured-runtime/bin/bun; nothing is copied. Every command
 * compares the pinned identity again (one `realpath`, one `lstat`).
 */
import { accessSync, constants, lstatSync, realpathSync } from 'node:fs';
import { lstat, realpath } from 'node:fs/promises';
import { isAbsolute, resolve } from 'node:path';
import { assertContractInputAuthority, contractInputAuthorityRoot, registerContractInputReadAssertion } from '../../contract/input-authority.js';
import { executePolicyCheck } from '../../gate/execute-policy-check.js';
import { probeCapturedBunRuntime } from './captured-exec.js';
import {
  projectCapturedExecBunRuntime,
  registerCapturedExecBunRuntimeState,
  type CapturedExecBunRuntimeBinding,
  type CapturedExecBunRuntimeDeclaration,
  type CapturedExecBunRuntimeInput,
} from './captured-bun-runtime-projection.js';

export {
  projectCapturedExecBunRuntime,
  type CapturedExecBunRuntimeDeclaration,
  type CapturedExecBunRuntimeInput,
};

type Binding = CapturedExecBunRuntimeBinding;
const identity = (s: { dev: bigint; ino: bigint; size: bigint; mtimeNs: bigint; ctimeNs: bigint; mode: bigint }): string =>
  `${s.dev}:${s.ino}:${s.size}:${s.mtimeNs}:${s.ctimeNs}:${s.mode}`;

/** Construction only. Source mode admits its running interpreter; compiled
 * products must supply their packaged ordinary Bun executable explicitly.
 * Missing, changed and failed first admissions are terminal for this owner;
 * a caller cancelling its own wait is not one.
 */
export function createCapturedExecBunRuntimeAdmission(
  binding: Binding,
  declaration?: CapturedExecBunRuntimeDeclaration,
): (signal?: AbortSignal) => Promise<CapturedExecBunRuntimeInput> {
  binding = Object.freeze({ ...binding });
  const source = declaration?.bunExecutable ?? process.execPath;
  let pinned: { canonical: string; identity: string } | undefined;
  let initialError: unknown;
  try {
    if (!isAbsolute(source)) throw new Error('Bun runtime declaration must be absolute');
    accessSync(source, constants.X_OK);
    const canonical = realpathSync(source);
    const stat = lstatSync(canonical, { bigint: true });
    if (!stat.isFile()) throw new Error('Bun runtime must be an executable file');
    pinned = { canonical, identity: identity(stat) };
  } catch (error) { initialError = error; }
  let admission: Promise<CapturedExecBunRuntimeInput> | undefined;
  return (signal?: AbortSignal) => {
    signal?.throwIfAborted();
    admission ??= (async () => {
      if (initialError) throw initialError;
      if (!pinned) throw new Error('Bun runtime declaration is unavailable');
      const original = pinned;
      const filter = binding.readAccessFilter;
      if (!filter) throw new Error('Bun runtime requires original-owner read authorization');
      // One admission serves every call of this owner, so it runs under the owner's signal only.
      // A caller's own signal cancels that caller's wait (executePolicyCheck below), never the shared work:
      // otherwise one cancelled first call would leave a rejected promise for every later call.
      const check = async (current: AbortSignal | undefined = binding.signal): Promise<void> => {
        current = binding.signal && current ? AbortSignal.any([binding.signal, current]) : binding.signal ?? current;
        current?.throwIfAborted();
        if (contractInputAuthorityRoot(binding.authority) !== resolve(binding.root)) throw new Error('Bun runtime authority changed');
        if (await realpath(source) !== original.canonical || identity(await lstat(original.canonical, { bigint: true })) !== original.identity)
          throw new Error('Bun runtime executable changed since trusted construction');
        for (const path of [source, original.canonical]) {
          if (!await executePolicyCheck(() => filter(path), current)) throw new Error('Bun runtime input is access-restricted');
        }
        current?.throwIfAborted();
      };
      await assertContractInputAuthority(binding.authority, binding.root, binding.signal);
      await check();
      // This proof sees no project mount or host configuration, and receives
      // no BUN_BE_BUN marker. A product executable is not an interpreter.
      if (!await probeCapturedBunRuntime(original.canonical, binding.signal)) throw new Error('Declared Bun runtime is not an available ordinary interpreter');
      await check();
      const token = Object.freeze({ kind: 'captured-exec-bun-runtime' as const });
      registerCapturedExecBunRuntimeState(token, { binding, canonical: original.canonical, check });
      registerContractInputReadAssertion(binding.authority, check);
      return token;
    })();
    return executePolicyCheck(() => admission!, signal);
  };
}
