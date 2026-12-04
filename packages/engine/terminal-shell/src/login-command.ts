import {
  beginSubscriptionSignIn,
  subscriptionState,
  type SecretsManager,
  type SubscriptionManager,
} from '@goodvibes/engine/platform/platform/config';
import {
  normalizeGitHubDomain,
  pollCopilotDeviceToken,
  startCopilotDeviceFlow,
} from '@goodvibes/engine/platform/platform/providers';
import { openExternalUrl } from '@goodvibes/engine/platform/platform/utils';
import { defineCommand, type DescribedCommand } from './command-actions/index.js';
import type { ActionValues } from './command-actions/types.js';

export interface LoginCommandContext {
  readonly platform?: {
    readonly secretsManager?: (
      Pick<SecretsManager, 'get' | 'set' | 'delete'>
      & Partial<Pick<SecretsManager, 'getStored' | 'deleteWithReceipt'>>
    ) | undefined;
    readonly subscriptionManager?: SubscriptionManager | undefined;
  } | undefined;
  readonly print: (text: string) => void;
  readonly renderRequest?: (() => void) | undefined;
}

const LOGIN_TERMINAL_ONLY = 'Provider OAuth and device-code logins require direct owner interaction in the terminal.';
const LOGIN_OWNER_ONLY = {
  reason: 'Signing in or out of provider accounts changes stored credentials.',
  instead: 'Ask the owner to run /login directly in the terminal.',
} as const;

const COPILOT_SECRET_KEY = 'COPILOT_GITHUB_TOKEN';
const MAX_COPILOT_POLL_MS = 15 * 60_000;

function extractStoredCopilotDomain(raw: string): string | undefined {
  const trimmed = raw.trim();
  if (!trimmed.startsWith('{')) return undefined;
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const domain = (parsed as { domain?: unknown }).domain;
      if (typeof domain === 'string' && domain.trim()) return domain.trim();
    }
  } catch {
    // Plain token string
  }
  return undefined;
}

/**
 * `/login` slash command shared between `goodvibes` (TUI) and `goodvibes-agent` (Agent).
 * Supports checking login status, GitHub Copilot device-code OAuth (including GitHub
 * Enterprise domains), OpenAI Codex PKCE OAuth with local callback auto-completion,
 * and signing out.
 */
export function createLoginCommand<Ctx extends LoginCommandContext>(): DescribedCommand<Ctx> {
  let activeOpenAiSignInClose: (() => void) | null = null;
  let openAiSignInGen = 0;
  const closeActiveOpenAiSignIn = (): void => {
    openAiSignInGen++;
    const prev = activeOpenAiSignInClose;
    activeOpenAiSignInClose = null;
    try { prev?.(); } catch { /* best-effort listener close */ }
  };

  return defineCommand<Ctx>({
    name: 'login',
    title: 'Sign in to model providers',
    summary: 'Check provider login status or sign in via OpenAI Codex OAuth or GitHub Copilot device code.',
    group: 'System',
    report: 'login.status',
    actions: [
      {
        id: 'login.status',
        label: 'Show provider login status',
        word: 'status',
        inputs: [],
        sentence: 'Show which OAuth and device-code provider logins are active on this machine.',
        done: 'Showed provider login status.',
        touches: 'this-machine',
        lasts: 'not-a-change',
        risk: 'none',
        operator: { terminalOnly: LOGIN_TERMINAL_ONLY },
        example: {},
        async run(_values: ActionValues, ctx: Ctx) {
          const lines: string[] = ['Provider logins:'];
          const subs = ctx.platform?.subscriptionManager;
          const secrets = ctx.platform?.secretsManager;
          const openaiSub = subs ? await subs.get('openai') : null;
          if (openaiSub) {
            const st = subscriptionState(openaiSub);
            lines.push(`  openai (Codex OAuth): ${st}${openaiSub.expiresAt ? ` (expires ${new Date(openaiSub.expiresAt).toISOString()})` : ''}`);
          } else {
            lines.push('  openai (Codex OAuth): not signed in (run /login openai)');
          }
          const copilotEnv = Boolean(process.env[COPILOT_SECRET_KEY]);
          const copilotSecret = secrets
            ? (secrets.getStored
                ? await secrets.getStored(COPILOT_SECRET_KEY)
                : (copilotEnv ? null : await secrets.get(COPILOT_SECRET_KEY)))
            : null;
          if (copilotSecret && !copilotSecret.empty) {
            const copilotDomain = extractStoredCopilotDomain(copilotSecret.reveal('owner-screen'));
            lines.push(`  github-copilot: signed in via stored credential${copilotDomain ? ` (${copilotDomain})` : ''}`);
          } else if (copilotEnv) {
            lines.push('  github-copilot: active via COPILOT_GITHUB_TOKEN environment variable');
          } else {
            lines.push('  github-copilot: not signed in (run /login copilot)');
          }
          ctx.print(lines.join('\n'));
          ctx.renderRequest?.();
        },
      },
      {
        id: 'login.copilot',
        label: 'Sign in to GitHub Copilot',
        word: 'copilot',
        inputs: [
          {
            id: 'domain',
            label: 'GitHub domain',
            help: 'Optional GitHub Enterprise hostname (defaults to github.com).',
            kind: 'text',
            required: { default: 'github.com', defaultMeans: 'sign in against github.com' },
            freeTextReason: 'GitHub Enterprise hostnames vary by organization.',
            typed: { flag: '--domain' },
          },
        ],
        sentence: 'Sign in to GitHub Copilot on {domain} using GitHub device code and store the credential {lasts}.',
        done: 'Signed in to GitHub Copilot on {domain} {lasts}.',
        touches: 'this-machine',
        lasts: 'kept',
        risk: 'none',
        ownerOnly: LOGIN_OWNER_ONLY,
        operator: { terminalOnly: LOGIN_TERMINAL_ONLY },
        example: { domain: 'github.com' },
        async run(values: ActionValues, ctx: Ctx) {
          const secrets = ctx.platform?.secretsManager;
          if (!secrets) {
            ctx.print('Cannot store GitHub Copilot credentials: no secrets store is available in this session.');
            ctx.renderRequest?.();
            return;
          }
          const domain = normalizeGitHubDomain(String(values['domain'] ?? 'github.com'));
          const challenge = await startCopilotDeviceFlow({ domain });
          let verificationOriginValid = false;
          try {
            verificationOriginValid = new URL(challenge.verificationUri).origin === `https://${challenge.domain}`;
          } catch {
            verificationOriginValid = false;
          }
          if (!verificationOriginValid) {
            ctx.print(`Refusing GitHub Copilot verification URL "${challenge.verificationUri}" because its origin does not match https://${challenge.domain}.`);
            ctx.renderRequest?.();
            return;
          }
          ctx.print([
            `GitHub Copilot sign-in (${challenge.domain}):`,
            `  1. Open: ${challenge.verificationUri}`,
            `  2. Enter code: ${challenge.userCode}`,
            'Waiting for GitHub authorization...',
          ].join('\n'));
          ctx.renderRequest?.();
          void openExternalUrl(challenge.verificationUri).catch(() => { /* headless / no browser */ });
          const pollTimeoutMs = Math.min(Math.max(60_000, (challenge.expiresIn || 900) * 1000), MAX_COPILOT_POLL_MS);
          const token = await pollCopilotDeviceToken(challenge, { signal: AbortSignal.timeout(pollTimeoutMs) });
          // Persist the GHE domain inside COPILOT_GITHUB_TOKEN (classified daemon-needed)
          // while keeping plain github.com tokens stored verbatim for backward compatibility.
          const persistedCredential = token.domain !== 'github.com'
            ? JSON.stringify({ token: token.accessToken, domain: token.domain })
            : token.accessToken;
          await secrets.set(COPILOT_SECRET_KEY, persistedCredential);
          ctx.print(`GitHub Copilot sign-in succeeded for ${token.domain}. Token saved in the encrypted secret store.`);
          ctx.renderRequest?.();
        },
      },
      {
        id: 'login.openai',
        label: 'Sign in to OpenAI Codex',
        word: 'openai',
        inputs: [],
        sentence: 'Start OpenAI Codex PKCE OAuth sign-in in your browser and store the session {lasts}.',
        done: 'Started OpenAI Codex OAuth sign-in {lasts}.',
        touches: 'this-machine',
        lasts: 'kept',
        risk: 'none',
        ownerOnly: LOGIN_OWNER_ONLY,
        operator: { terminalOnly: LOGIN_TERMINAL_ONLY },
        example: {},
        async run(_values: ActionValues, ctx: Ctx) {
          const subs = ctx.platform?.subscriptionManager;
          if (!subs) {
            ctx.print('Cannot start OpenAI Codex OAuth: no subscription manager is available in this session.');
            ctx.renderRequest?.();
            return;
          }
          closeActiveOpenAiSignIn();
          const myGen = openAiSignInGen;
          const started = await beginSubscriptionSignIn(
            { manager: subs, service: () => undefined },
            'openai',
            true,
          );
          if (myGen !== openAiSignInGen) {
            try { started.close(); } catch { /* superseded by another login or logout */ }
            return;
          }
          if (started.completion) {
            activeOpenAiSignInClose = started.close;
          }
          const lines = [
            'OpenAI Codex OAuth sign-in started:',
            `  Open: ${started.authorizationUrl}`,
          ];
          if (started.finishes === 'on-its-own') {
            lines.push('Complete sign-in in your browser; this session is listening for the OAuth callback and will save your login automatically.');
          } else {
            if (started.listenerNote) lines.push(`  Note: ${started.listenerNote}`);
            lines.push('After signing in, run `goodvibes subscription login openai finish <code-or-url>` to complete login.');
          }
          ctx.print(lines.join('\n'));
          ctx.renderRequest?.();
          void openExternalUrl(started.authorizationUrl).catch(() => { /* headless / no browser */ });
          if (started.completion) {
            const closeThis = started.close;
            void started.completion.then(
              () => {
                if (myGen !== openAiSignInGen) return;
                if (activeOpenAiSignInClose === closeThis) activeOpenAiSignInClose = null;
                ctx.print('OpenAI Codex OAuth sign-in completed and saved.');
                ctx.renderRequest?.();
              },
              (err: unknown) => {
                if (myGen !== openAiSignInGen || activeOpenAiSignInClose !== closeThis) return;
                activeOpenAiSignInClose = null;
                const detail = err instanceof Error ? err.message : String(err);
                ctx.print(`OpenAI Codex OAuth callback did not complete (${detail}). Run \`goodvibes subscription login openai finish <code-or-url>\` if you copied the redirect URL.`);
                ctx.renderRequest?.();
              },
            );
          }
        },
      },
      {
        id: 'login.logout',
        label: 'Sign out of a provider',
        word: 'logout',
        inputs: [
          {
            id: 'provider',
            label: 'Provider',
            help: 'Which provider login to clear.',
            kind: 'choice',
            required: true,
            choices: [
              { value: 'openai-codex', label: 'OpenAI Codex OAuth' },
              { value: 'github-copilot', label: 'GitHub Copilot' },
            ],
            typed: { position: 1 },
          },
        ],
        sentence: 'Remove stored {provider} sign-in credentials {lasts}.',
        done: 'Signed out of {provider} {lasts}.',
        touches: 'this-machine',
        lasts: 'kept',
        risk: 'none',
        ownerOnly: LOGIN_OWNER_ONLY,
        operator: { terminalOnly: LOGIN_TERMINAL_ONLY },
        example: { provider: 'github-copilot' },
        async run(values: ActionValues, ctx: Ctx) {
          const provider = String(values['provider'] ?? '').trim().toLowerCase();
          if (provider === 'openai-codex' || provider === 'openai') {
            closeActiveOpenAiSignIn();
            const subs = ctx.platform?.subscriptionManager;
            const removed = subs ? await subs.logout('openai') : false;
            ctx.print(removed ? 'Signed out of OpenAI Codex OAuth.' : 'No OpenAI Codex OAuth login was stored.');
          } else if (provider === 'github-copilot' || provider === 'copilot') {
            const secrets = ctx.platform?.secretsManager;
            if (!secrets) {
              ctx.print('Cannot clear GitHub Copilot credentials: no secrets store is available in this session.');
              ctx.renderRequest?.();
              return;
            }
            let removedStored = false;
            if (secrets.deleteWithReceipt) {
              const primaryReceipts = await secrets.deleteWithReceipt(COPILOT_SECRET_KEY);
              const userReceipts = await secrets.deleteWithReceipt(COPILOT_SECRET_KEY, { scope: 'user' });
              removedStored = primaryReceipts.length > 0 || userReceipts.length > 0;
            } else {
              const copilotEnv = Boolean(process.env[COPILOT_SECRET_KEY]);
              const existing = secrets.getStored
                ? await secrets.getStored(COPILOT_SECRET_KEY)
                : (copilotEnv ? null : await secrets.get(COPILOT_SECRET_KEY));
              await secrets.delete(COPILOT_SECRET_KEY);
              await secrets.delete(COPILOT_SECRET_KEY, { scope: 'user' });
              removedStored = Boolean(existing && !existing.empty);
            }
            const envNote = process.env[COPILOT_SECRET_KEY]
              ? ' Note: COPILOT_GITHUB_TOKEN is still set in your shell environment.'
              : '';
            ctx.print(
              removedStored
                ? `Cleared stored GitHub Copilot credentials.${envNote}`
                : `No stored GitHub Copilot credential was found.${envNote}`,
            );
          } else {
            ctx.print(`Unknown provider "${provider}". Choose "openai-codex" or "github-copilot".`);
          }
          ctx.renderRequest?.();
        },
      },
    ],
  });
}
