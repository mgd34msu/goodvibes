/**
 * Ambient AsyncLocalStorage scope for captured historical Git analysis.
 * Leaf module shared by captured-input-tools and analyze/captured-git.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import type { ContractInputAuthority } from '../../contract/input-authority.js';

export interface CapturedAnalysis {
  readonly authority: ContractInputAuthority;
  readonly root: string;
  readonly signal?: AbortSignal | undefined;
}

const active = new AsyncLocalStorage<CapturedAnalysis>();

export function withCapturedAnalyzeInput<T>(
  authority: ContractInputAuthority,
  root: string,
  signal: AbortSignal | undefined,
  operation: () => T,
): T {
  return active.run({ authority, root, signal }, operation);
}

export function capturedAnalyzeSignal(): AbortSignal | undefined {
  return active.getStore()?.signal;
}

export function currentCapturedAnalysis(): CapturedAnalysis | undefined {
  return active.getStore();
}
