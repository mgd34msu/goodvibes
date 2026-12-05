import type { JsonValue } from '@goodvibes/judgment';
import { snapshotJudgmentInput } from './judgment-input.js';

/** Complete, already inspected JSON; a prefix cannot authorize the full action. */
function completeArguments(value: unknown): JsonValue {
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean' || value === null) return value;
  if (Array.isArray(value)) {
    const projected: JsonValue[] = new Array(value.length);
    for (let index = 0; index < value.length; index++) {
      if (Object.hasOwn(value, index)) projected[index] = completeArguments(value[index]);
    }
    Object.freeze(projected);
    return projected;
  }
  if (typeof value === 'object') {
    return Object.freeze(Object.fromEntries(Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined).map(([k, v]) => [k, completeArguments(v)])));
  }
  return String(value);
}

/** Full owned arguments. Existing input bounds refuse oversize data rather than shortening it. */
export function readingArguments(value: unknown): JsonValue {
  return completeArguments(snapshotJudgmentInput(value));
}

/** The state a gate battery reads: the tool, its arguments and the working directory. */
export function readingState(toolName: string, args: Record<string, unknown>, workingDirectory?: string): { [key: string]: JsonValue } {
  const snapshot = snapshotJudgmentInput({ args, workingDirectory }, toolName) as { args: unknown; workingDirectory?: string };
  return Object.freeze({
    tool: toolName,
    arguments: completeArguments(snapshot.args),
    ...(snapshot.workingDirectory ? { workingDirectory: snapshot.workingDirectory } : {}),
  });
}
