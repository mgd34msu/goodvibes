export function errMsg(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export function isRpcNotFound(err: unknown): boolean {
  const msg = errMsg(err).toLowerCase();
  return msg.includes('unknown rpc') || msg.includes('unknown method') || msg.includes('method not found');
}
