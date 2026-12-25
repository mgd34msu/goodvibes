export function errMsg(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** An answer as text, all of it: IDs that the next step needs may stand at its end. */
export function previewJson(value: unknown): string {
  try {
    return JSON.stringify(value, null, 2) ?? String(value);
  } catch {
    return String(value);
  }
}

export function isRpcNotFound(err: unknown): boolean {
  const msg = errMsg(err).toLowerCase();
  return msg.includes('unknown rpc') || msg.includes('unknown method') || msg.includes('method not found');
}

export function isRpcForbidden(err: unknown): boolean {
  const msg = errMsg(err).toLowerCase();
  return (
    /\b403\b/.test(msg)
    || msg.includes('forbidden')
    || msg.includes('permission denied')
    || msg.includes('insufficient scope')
    || msg.includes('access denied')
    || (msg.includes('lacks') && msg.includes('scope'))
    || msg.includes('admin scope')
    || msg.includes('requires admin')
    || msg.includes('owner/admin')
    || msg.includes('is restricted to')
  );
}
