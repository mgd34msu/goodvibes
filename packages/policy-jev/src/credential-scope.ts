/**
 * Credential-scope registry lifted from v3 (`config/credential-scope-registry.ts`).
 *
 * Rule: any credential the daemon executes with is `daemon-needed` regardless of
 * which surface captured it, preventing siloed credentials across CLI/Web/Desktop.
 */

export type CredentialScopeClass = 'daemon-needed' | 'surface-local';

export interface CredentialScopeDeclaration {
  readonly key: string;
  readonly match: 'exact' | 'prefix';
  readonly scope: CredentialScopeClass;
  readonly why: string;
}

export const CREDENTIAL_SCOPE_DECLARATIONS: readonly CredentialScopeDeclaration[] = [
  { key: 'OPENAI_API_KEY', match: 'exact', scope: 'daemon-needed', why: 'Daemon native driver invokes OpenAI.' },
  { key: 'ANTHROPIC_API_KEY', match: 'exact', scope: 'daemon-needed', why: 'Daemon native driver invokes Anthropic.' },
  { key: 'GEMINI_API_KEY', match: 'exact', scope: 'daemon-needed', why: 'Daemon native driver invokes Google Gemini.' },
  { key: 'OPENROUTER_API_KEY', match: 'exact', scope: 'daemon-needed', why: 'Daemon native driver invokes OpenRouter.' },
  { key: 'GITHUB_TOKEN', match: 'exact', scope: 'daemon-needed', why: 'Daemon forge-github module creates/reads PRs.' },
  { key: 'GH_TOKEN', match: 'exact', scope: 'daemon-needed', why: 'Daemon forge-github module creates/reads PRs.' },
  { key: 'SLACK_BOT_TOKEN', match: 'exact', scope: 'daemon-needed', why: 'Daemon channel adapter holds the Slack socket.' },
  { key: 'TELEGRAM_BOT_TOKEN', match: 'exact', scope: 'daemon-needed', why: 'Daemon channel adapter holds Telegram polling.' },
  { key: 'CLOUDFLARE_API_TOKEN', match: 'exact', scope: 'daemon-needed', why: 'Daemon manages remote tunnels.' },
  { key: 'provider.', match: 'prefix', scope: 'daemon-needed', why: 'Provider OAuth/API tokens are used by daemon turns.' },
  { key: 'surfaces.', match: 'prefix', scope: 'daemon-needed', why: 'Channel surface tokens are owned by the daemon.' },
  { key: 'mcp.', match: 'prefix', scope: 'daemon-needed', why: 'MCP server credentials are resolved by the daemon.' },
  { key: 'forge.', match: 'prefix', scope: 'daemon-needed', why: 'Forge credentials are resolved by the daemon.' },
  { key: 'client.sessionToken', match: 'exact', scope: 'surface-local', why: 'Per-client bearer token authenticating to the daemon.' },
];

export function classifyCredentialScope(key: string): CredentialScopeDeclaration | undefined {
  for (const decl of CREDENTIAL_SCOPE_DECLARATIONS) {
    if (decl.match === 'exact' && decl.key === key) return decl;
    if (decl.match === 'prefix' && key.startsWith(decl.key)) return decl;
  }
  return undefined;
}

export function resolveEffectiveCredentialScope(
  key: string,
  requested: CredentialScopeClass,
): { readonly scope: CredentialScopeClass; readonly relocated: boolean } {
  const decl = classifyCredentialScope(key);
  if (decl?.scope === 'daemon-needed' && requested !== 'daemon-needed') {
    return { scope: 'daemon-needed', relocated: true };
  }
  return { scope: decl?.scope ?? requested, relocated: false };
}
