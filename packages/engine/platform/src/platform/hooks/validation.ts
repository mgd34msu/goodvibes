import { hookPatternProblem, patternReachesDecisionPoint } from './contracts.js';

export { hookPatternProblem, patternReachesDecisionPoint };

export const VALID_HOOK_DECISIONS: ReadonlySet<string> = new Set(['allow', 'deny', 'ask']);
export const VALID_HOOK_TYPES: ReadonlySet<string> = new Set(['command', 'prompt', 'agent', 'http', 'ts']);

/**
 * What is wrong with a hook definition, or null when it is accepted.
 * With `pattern`, the key it is listed under, the key must be able
 * to fire (see hookPatternProblem) and an optional `match` must equal it: the
 * key is the only thing that decides which events the hook runs on.
 * Programmatic callers (such as PluginAPI.registerHook) may pass
 * `{ allowCallback: true }` to also allow `'callback'` hooks with a `handler` function.
 */
export function hookDefinitionProblem(
  def: unknown,
  pattern?: string,
  options?: { readonly allowCallback?: boolean | undefined },
): string | null {
  if (pattern !== undefined) {
    const keyProblem = hookPatternProblem(pattern);
    if (keyProblem !== null) return keyProblem;
  }
  if (typeof def !== 'object' || def === null || Array.isArray(def)) return 'hook definition must be an object';
  const d = def as Record<string, unknown>;
  const allowCallback = options?.allowCallback === true;
  const validType = typeof d.type === 'string' && (VALID_HOOK_TYPES.has(d.type) || (allowCallback && d.type === 'callback'));
  if (!validType) return 'hook is missing a valid "type" field';
  switch (d.type) {
    case 'command':
      if (typeof d.command !== 'string' || d.command.trim().length === 0) return 'command hook is missing a non-empty "command" field';
      break;
    case 'http':
      if (typeof d.url !== 'string' || d.url.trim().length === 0) return 'http hook is missing a non-empty "url" field';
      break;
    case 'ts':
      if (typeof d.path !== 'string' || d.path.trim().length === 0) return 'ts hook is missing a non-empty "path" field';
      break;
    case 'prompt':
    case 'agent':
      if (typeof d.prompt !== 'string' || d.prompt.trim().length === 0) return `${d.type} hook is missing a non-empty "prompt" field`;
      break;
    case 'callback':
      if (typeof d.handler !== 'function') return 'callback hook is missing a "handler" function';
      break;
  }
  if (d.match !== undefined && typeof d.match !== 'string') return 'hook "match" must be a string when present';
  if (pattern !== undefined && typeof d.match === 'string' && d.match !== pattern) {
    return `hook "match" is "${d.match}" but it is listed under "${pattern}", which decides when it fires; move it under "${d.match}" or remove "match"`;
  }
  if (d.timeout !== undefined && (typeof d.timeout !== 'number' || !Number.isFinite(d.timeout) || d.timeout < 0)) {
    return 'hook "timeout" must be a number of seconds, 0 or more';
  }
  if (d.timeout === 0 && d.async !== true) {
    return 'hook "timeout" is 0 (no deadline), which only a background hook may have; give it a timeout in seconds or, at a point that does not wait for its hooks, set "async": true';
  }
  if (d.async === true && pattern !== undefined && patternReachesDecisionPoint(pattern)) {
    return `hook is "async" but "${pattern}" is a point that waits for its hooks to deny, ask or rewrite the call; a background hook's answer would be discarded, so remove "async" (an observer belongs under a Post or Fail point)`;
  }
  return null;
}

/** What is wrong with a chain read from a file, or null when it is accepted. */
export function chainProblem(chain: unknown): string | null {
  if (typeof chain !== 'object' || chain === null || Array.isArray(chain)) return 'chain entry must be an object';
  const c = chain as Record<string, unknown>;
  if (typeof c.name !== 'string' || c.name.trim().length === 0) return 'chain is missing its "name" field';
  if (!Array.isArray(c.steps) || c.steps.length === 0) return `chain "${c.name}" is missing a non-empty "steps" array`;
  for (let i = 0; i < c.steps.length; i++) {
    const step = c.steps[i];
    if (typeof step !== 'object' || step === null || Array.isArray(step)) {
      return `chain "${c.name}" step ${i + 1} must be an object`;
    }
    const stepMatch = (step as Record<string, unknown>).match;
    if (typeof stepMatch !== 'string' || stepMatch.trim().length === 0) {
      return `chain "${c.name}" step ${i + 1} is missing its "match" field`;
    }
    const stepPatternError = hookPatternProblem(stepMatch);
    if (stepPatternError !== null) {
      return `chain "${c.name}" step ${i + 1}: ${stepPatternError}`;
    }
  }
  if (typeof c.action !== 'object' || c.action === null || Array.isArray(c.action)) return `chain "${c.name}" is missing its "action" object`;
  const action = c.action as Record<string, unknown>;
  if (typeof action.match !== 'string' || action.match.trim().length === 0) return `chain "${c.name}" action is missing its "match" field`;
  const actionError = hookDefinitionProblem(action, action.match);
  if (actionError !== null) return `chain "${c.name}" action: ${actionError}`;
  return null;
}
