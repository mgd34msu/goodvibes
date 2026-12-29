/** Bun's advice for its programmers, at the end of what the service passes on. */
const BUN_ADVICE = / For more information, pass `verbose: true`.*$/;

export function errMsg(err: unknown): string {
  return (err instanceof Error ? err.message : String(err)).replace(BUN_ADVICE, '');
}

export { isUnknownMethod as isRpcNotFound } from '@goodvibes/client-runtime';
