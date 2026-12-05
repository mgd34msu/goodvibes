/**
 * Test whether a single granted scope string covers the required scope.
 * Supports exact match, wildcard `'*'`, and prefix wildcard (e.g. `'sessions:*'`).
 *
 * @param granted - A scope string held by the caller.
 * @param required - The scope the operation requires.
 * @returns `true` if `granted` covers `required`.
 */
export function scopeMatches(granted: string, required: string): boolean {
  if (granted === '*' || granted === required) return true;
  if (granted.endsWith(':*')) {
    return required.startsWith(granted.slice(0, -1));
  }
  return false;
}

/**
 * Return `true` if the caller holds at least one of the required scopes.
 *
 * @param grantedScopes - Scopes held by the caller (or `undefined` for no scopes).
 * @param requiredScopes - Scopes to check against.
 */
export function hasAnyScope(grantedScopes: readonly string[] | undefined, requiredScopes: readonly string[]): boolean {
  const granted = grantedScopes ?? [];
  return requiredScopes.some((required) => granted.some((entry) => scopeMatches(entry, required)));
}

/**
 * Return the subset of `requiredScopes` not covered by `grantedScopes`.
 *
 * @param grantedScopes - Scopes held by the caller (or `undefined` for no scopes).
 * @param requiredScopes - The full set of required scopes.
 * @returns An array of scope strings that are missing; empty if all are satisfied.
 */
export function missingScopes(grantedScopes: readonly string[] | undefined, requiredScopes: readonly string[]): string[] {
  const granted = grantedScopes ?? [];
  return requiredScopes.filter((required) => !granted.some((entry) => scopeMatches(entry, required)));
}
