export function errMsg(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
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
