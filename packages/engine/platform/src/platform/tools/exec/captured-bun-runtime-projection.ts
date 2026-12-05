/**
 * Projection state and mount-argv builder for pinned captured Bun runtime inputs.
 * Leaf module so captured-exec.ts can project admitted runtimes without cycling
 * back into captured-bun-runtime-input.ts (which probes via captured-exec.ts).
 */
import { existsSync, realpathSync } from 'node:fs';
import { chmod, writeFile } from 'node:fs/promises';
import { isAbsolute, join, relative, sep } from 'node:path';
import { resolveProcessCapturedBunRuntimeExecutable } from '../../runtime/captured-bun-runtime.js';
import type { CapturedExecAuthority } from './captured-exec.js';

export type CapturedExecBunRuntimeBinding = Pick<
  CapturedExecAuthority,
  'authority' | 'root' | 'readAccessFilter' | 'signal' | 'retainInputResource'
>;
export interface CapturedExecBunRuntimeDeclaration { readonly bunExecutable: string }
export interface CapturedExecBunRuntimeInput { readonly kind: 'captured-exec-bun-runtime' }

export interface CapturedExecBunRuntimeState {
  readonly binding: CapturedExecBunRuntimeBinding;
  readonly canonical: string;
  readonly check: (signal?: AbortSignal) => Promise<void>;
}

const TARGET = '/captured-runtime/bin/bun';
const states = new WeakMap<CapturedExecBunRuntimeInput, CapturedExecBunRuntimeState>();

export function registerCapturedExecBunRuntimeState(
  token: CapturedExecBunRuntimeInput,
  state: CapturedExecBunRuntimeState,
): void {
  states.set(token, state);
}

export async function projectCapturedExecBunRuntime(binding: CapturedExecAuthority, temporary: string, signal?: AbortSignal): Promise<{
  argv: string[]; check: (signal?: AbortSignal) => Promise<void>;
}> {
  if (!binding.bunRuntimeInput && !binding.bunRuntimeAdmission && resolveProcessCapturedBunRuntimeExecutable() === process.execPath)
    return { argv: [], check: async () => {} };
  signal = binding.signal && signal ? AbortSignal.any([binding.signal, signal]) : binding.signal ?? signal;
  signal?.throwIfAborted();
  const state = binding.bunRuntimeInput ? states.get(binding.bunRuntimeInput) : undefined;
  if (binding.bunRuntimeInput && (!state || state.binding.authority !== binding.authority || state.binding.root !== binding.root || state.binding.readAccessFilter !== binding.readAccessFilter))
    throw new Error('Bun runtime has no matching construction-owned admission');
  await state?.check(signal);
  signal?.throwIfAborted();
  // Only the pinned /captured-runtime alias carries Bun authority. An absent
  // or denied runtime leaves shell/Node usable, without invoking the compiled
  // product or another interpreter supplied by the OS substrate.
  const refusal = join(temporary, 'bun-runtime-unavailable');
  await writeFile(refusal, '#!/bin/sh\nprintf "%s\\n" "Captured Bun runtime is unavailable or access-restricted." >&2\nexit 126\n', { mode: 0o755 });
  await chmod(refusal, 0o755);
  signal?.throwIfAborted();
  const aliases: string[] = [];
  const targets = new Set<string>();
  for (const name of ['bun', 'bunx']) {
    const alias = `/usr/bin/${name}`;
    if (!existsSync(alias)) continue;
    const target = realpathSync(alias);
    if (!['/usr/bin', '/usr/lib', '/usr/lib64'].some((root) => {
      const path = relative(root, target);
      return !isAbsolute(path) && path !== '..' && !path.startsWith(`..${sep}`);
    }) || targets.has(target)) continue;
    targets.add(target);
    aliases.push('--ro-bind', refusal, target);
  }
  if (!state) return { argv: ['--ro-bind', refusal, TARGET, ...aliases], check: async () => {} };
  return { check: () => state.check(signal), argv: ['--ro-bind', state.canonical, TARGET, ...aliases] };
}
