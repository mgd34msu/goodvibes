import { isAbsolute, relative, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { realpathSync, statSync } from 'node:fs';
import type { HookDefinition, HookResult, HookEvent } from '../types.js';
import { logger } from '../../utils/logger.js';
import { summarizeError } from '../../utils/error-display.js';
import { createHookExecution, hookTimeoutSeconds, type HookExecutionOptions } from '../execution.js';
import { VALID_HOOK_DECISIONS } from '../validation.js';

/** Expected shape of a TypeScript hook module's default export */
type TsHookHandler = (event: HookEvent, execution?: HookExecutionOptions) => Promise<HookResult | void | undefined> | HookResult | void | undefined;

/**
 * TypeScript hook runner.
 * Dynamically imports the module at hook.path and calls its default export with the event.
 */
export async function run(
  hook: HookDefinition,
  event: HookEvent,
  projectRoot: string,
  options?: HookExecutionOptions & { readonly strictJson?: boolean | undefined },
  strictJson?: boolean,
): Promise<HookResult> {
  const path = hook.path;
  if (!path) {
    return { ok: false, error: 'ts hook missing "path" field' };
  }
  const strict = strictJson ?? options?.strictJson ?? false;

  // The module must live inside the project directory. Compared on real paths,
  // so a symlink inside the project that points outside it is refused too.
  let resolvedPath: string;
  let realRoot: string;
  try {
    resolvedPath = realpathSync(resolve(projectRoot, path));
    realRoot = realpathSync(projectRoot);
  } catch {
    return { ok: false, error: `ts hook path '${path}' does not exist` };
  }
  const fromRoot = relative(realRoot, resolvedPath);
  if (fromRoot === '' || fromRoot === '..' || fromRoot.startsWith('../') || fromRoot.startsWith('..\\') || isAbsolute(fromRoot)) {
    return { ok: false, error: `ts hook path '${path}' is outside the project directory` };
  }

  // The deadline applies to an unowned run too; the handler is asked to stop through its signal.
  const execution = createHookExecution(options ?? {}, hookTimeoutSeconds(hook, 'ts'), 'ts');
  try {
    execution.signal.throwIfAborted();
    let moduleUrl = pathToFileURL(resolvedPath).href;
    try {
      const { mtimeMs } = statSync(resolvedPath);
      moduleUrl += `?mtime=${mtimeMs}`;
    } catch {
      // Ignore stat failures and fall back to the bare file URL so import can surface the real error.
    }

    const mod = await import(moduleUrl);
    execution.signal.throwIfAborted();
    const handler = mod.default as TsHookHandler | undefined;

    if (typeof handler !== 'function') {
      return { ok: false, error: `ts hook at ${path} does not export a default function` };
    }

    // An in-process handler cannot be forced to stop; it is asked through its
    // signal, and the dispatcher's join stops waiting after the stop grace.
    const result: unknown = await handler(event, { signal: execution.signal });
    execution.signal.throwIfAborted();
    // A handler with no return value succeeds; otherwise enforce the same JSON
    // shape, decision, and ok-boolean validation as the callback/command runners.
    if (result === undefined) return { ok: true };
    if (typeof result !== 'object' || result === null || Array.isArray(result)) {
      return strict ? { ok: false, error: 'invalid hook JSON response' } : { ok: true };
    }
    const rec = result as Record<string, unknown>;
    const decisionInvalid = rec['decision'] !== undefined
      && (typeof rec['decision'] !== 'string' || !VALID_HOOK_DECISIONS.has(rec['decision']));
    if (decisionInvalid && strict) {
      return { ok: false, error: 'invalid hook JSON response' };
    }
    if (rec['ok'] !== undefined && typeof rec['ok'] !== 'boolean' && strict) {
      return { ok: false, error: 'invalid hook JSON response' };
    }
    const normalized: HookResult = {
      ...(result as HookResult),
      ok: typeof rec['ok'] === 'boolean' ? rec['ok'] : true,
    };
    if (decisionInvalid) delete normalized.decision;
    return normalized;
  } catch (err) {
    const message = summarizeError(err);
    logger.error('ts hook error', { path, error: message });
    return { ok: false, error: message };
  } finally {
    execution.dispose();
  }
}
