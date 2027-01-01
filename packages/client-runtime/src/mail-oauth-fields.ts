/** What a person fills in to sign GoodVibes in to a mailbox or calendar at Google or Microsoft. */
export interface AccountTokens {
  readonly refreshToken: string;
  readonly clientId: string;
  readonly clientSecret: string;
  readonly tenantId: string;
  readonly accessToken: string;
}

export const NO_TOKENS: AccountTokens = { refreshToken: '', clientId: '', clientSecret: '', tenantId: '', accessToken: '' };

/** Below the password of a mailbox or calendar with a server of its own. */
export const passwordHelp = (isConnected: boolean): string =>
  `${isConnected ? 'Leave it empty to keep the saved one. ' : ''}It can also be where it is kept, such as op://Private/Mail/password.`;

export interface TokenField {
  readonly part: keyof AccountTokens;
  readonly name: string;
  readonly help: string;
  readonly isSecret: boolean;
}

const TOKEN_FIELDS: readonly TokenField[] = [
  { part: 'refreshToken', name: 'Refresh token', help: 'keeps it signed in', isSecret: true },
  { part: 'clientId', name: 'Client ID', help: 'of the app the refresh token was made for', isSecret: false },
  { part: 'clientSecret', name: 'Client secret', help: 'if that app has one', isSecret: true },
  { part: 'tenantId', name: 'Tenant ID', help: 'if that app is for one organization only', isSecret: false },
  { part: 'accessToken', name: 'Access token', help: 'only without a refresh token; it runs out after about an hour', isSecret: true },
];

/** The fields for a mailbox or calendar at Google or Microsoft. Only Microsoft has tenants. */
export const tokenFieldsFor = (provider: string): readonly TokenField[] =>
  TOKEN_FIELDS.filter(({ part }) => part !== 'tenantId' || provider === 'msgraph-oauth');

/** What is missing before Google or Microsoft can be asked with them. */
export function tokensProblem(tokens: AccountTokens): string | undefined {
  const has = (part: keyof AccountTokens): boolean => tokens[part].trim() !== '';
  if (has('refreshToken')) return has('clientId') ? undefined : 'Enter the client ID that belongs to the refresh token';
  if (has('clientId') || has('clientSecret')) return 'Enter the refresh token that belongs to the client';
  return has('accessToken') ? undefined : 'Enter a refresh token with its client ID, or an access token';
}

/** Those that are filled in, as the service takes them. */
export function signInWith(provider: string, tokens: AccountTokens): { readonly tenantId?: string; readonly credentials: Partial<AccountTokens> } {
  const { tenantId, ...credentials }: Partial<AccountTokens> = Object.fromEntries(
    tokenFieldsFor(provider).map(({ part }) => [part, tokens[part].trim()] as const).filter(([, value]) => value),
  );
  return { ...(tenantId ? { tenantId } : {}), credentials };
}
