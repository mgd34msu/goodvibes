import { cliCommandDone, cliCommandRefusal, yesNo, formatJsonOrText, type CliCommandOutput } from './cli-output.js';
import {
  getSubscriptionProviderConfig,
  listAvailableSubscriptionProviders,
  readAuthorizationInput,
  type SubscriptionManager,
  type ServiceRegistry,
  type SecretsManager,
  type OAuthProviderConfig,
} from '@goodvibes/engine/platform/platform/config';
import { inspectProviderAuth } from '@goodvibes/engine/platform/platform/runtime/security';
import {
  pollCopilotDeviceToken,
  startCopilotDeviceFlow,
} from '@goodvibes/engine/platform/platform/providers';
import { hasCommandFlag, readOptionValue, splitCommandOption } from './cli-arguments.js';
import { openBrowser } from './cli-environment.js';
import { optionArgsOf } from './cli-parser-engine.js';

const SUBSCRIPTION_BOOLEAN_FLAGS = new Set(['--no-wait', '--open']);
const SUBSCRIPTION_VALUED_FLAGS = new Set(['--domain']);
const SUBSCRIPTION_COPILOT_FLAGS = new Set(['--domain', '--no-wait', '--open']);
const SUBSCRIPTION_OPEN_ONLY_FLAGS = new Set(['--open']);

function parseSubscriptionOptions(optionArgs: readonly string[]): {
  readonly positionals: readonly string[];
  readonly usedFlags: ReadonlySet<string>;
  readonly invalidFlag: string | null;
} {
  const positionals: string[] = [];
  const usedFlags = new Set<string>();
  for (let i = 0; i < optionArgs.length; i += 1) {
    const token = optionArgs[i]!;
    if (!token.startsWith('--')) {
      positionals.push(token);
      continue;
    }
    const { name, value } = splitCommandOption(token);
    if (SUBSCRIPTION_BOOLEAN_FLAGS.has(name)) {
      if (value !== undefined) return { positionals, usedFlags, invalidFlag: token };
      usedFlags.add(name);
      continue;
    }
    if (SUBSCRIPTION_VALUED_FLAGS.has(name)) {
      if (value !== undefined) {
        if (value.trim().length === 0) return { positionals, usedFlags, invalidFlag: token };
        usedFlags.add(name);
        continue;
      }
      const next = optionArgs[i + 1];
      if (next === undefined || next.startsWith('--') || next.trim().length === 0) {
        return { positionals, usedFlags, invalidFlag: token };
      }
      usedFlags.add(name);
      i += 1;
      continue;
    }
    return { positionals, usedFlags, invalidFlag: token };
  }
  return { positionals, usedFlags, invalidFlag: null };
}

function hasDisallowedSubscriptionFlag(usedFlags: ReadonlySet<string>, allowedFlags: ReadonlySet<string>): boolean {
  for (const flag of usedFlags) {
    if (!allowedFlags.has(flag)) return true;
  }
  return false;
}

interface SubscriptionRuntime {
  readonly cli: {
    readonly commandArgs: readonly string[];
    readonly literalArgs?: readonly string[] | undefined;
    readonly flags: { readonly outputFormat?: string | undefined; readonly open?: boolean | undefined };
  };
}
interface SubscriptionServices {
  readonly subscriptionManager: SubscriptionManager;
  readonly serviceRegistry: ServiceRegistry;
  readonly secretsManager: SecretsManager;
}

/**
 * What `subscription inspect --output json` prints of a stored sign-in: the
 * facts of the record, never a token. The tokens are Secrets on the record;
 * this projection names each field it shows, so no later field of the record
 * reaches the output without being chosen here.
 */
function storedSubscriptionView(stored: NonNullable<ReturnType<SubscriptionManager['get']>>) {
  return {
    configured: true,
    tokenType: stored.tokenType,
    expiresAt: stored.expiresAt ?? null,
    refreshToken: stored.refreshToken ? 'present' : 'absent',
    scopes: stored.scopes ?? [],
    overrideAmbientApiKeys: stored.overrideAmbientApiKeys,
    createdAt: stored.createdAt,
    updatedAt: stored.updatedAt,
    ...(stored.revokedAt !== undefined ? { revokedAt: stored.revokedAt } : {}),
  };
}

/** CLI subscription actions share their OAuth/state mechanics; explicit manual completion remains a product policy. */
export function createCliSubscriptionView<Runtime extends SubscriptionRuntime, Services extends SubscriptionServices>(
  withRuntimeServices: <T>(runtime: Runtime, fn: (services: Services) => Promise<T> | T) => Promise<T>,
  policy: {
    readonly inline: boolean;
    readonly manualOnly: boolean;
    readonly binary: (runtime: Runtime) => string;
    readonly source: (source: string) => string;
    readonly time: (timestamp: number) => string;
  },
) {
  const separator = policy.inline ? ': ' : ' ';
  const labels: Readonly<Record<string, string>> = {
    configured: 'configured',
    freshness: 'freshness',
    source: 'origin',
    redirectUri: 'redirect URI',
    tokenType: 'token type',
    expiresAt: 'expires',
    refreshToken: 'refresh token',
    overrideAmbient: 'override ambient',
    stored: 'stored',
    issue: 'issue',
    next: 'next',
    state: 'state',
    open: 'open',
  };
  const field = (key: string, value: string): string => '  ' + (policy.inline ? key : (Object.hasOwn(labels, key) ? labels[key]! : key)) + separator + value;
  const oauthForSurface = (config: OAuthProviderConfig): OAuthProviderConfig =>
    policy.manualOnly && config.manualRedirectUri ? { ...config, redirectUri: config.manualRedirectUri } : config;
  const storedReceipt = (provider: string, record: NonNullable<ReturnType<SubscriptionManager['get']>>): string =>
    policy.inline
      ? 'Subscription stored: ' +
        provider +
        ' token=' +
        record.tokenType +
        ' expires=' +
        (record.expiresAt ? policy.time(record.expiresAt) : 'n/a')
      : [
          'Subscription stored ' + provider,
          field('tokenType', record.tokenType),
          field('expiresAt', record.expiresAt ? policy.time(record.expiresAt) : 'n/a'),
        ].join('\n');
  async function renderSubscriptions(runtime: Runtime): Promise<CliCommandOutput> {
    const usage = (text: string): CliCommandOutput => cliCommandRefusal(runtime.cli, 'usage', text);
    const noProvider = (provider: string): CliCommandOutput => cliCommandRefusal(runtime.cli, 'subscription_provider_not_found',
      `No subscription provider found${separator}${provider}`, [`${policy.binary(runtime)} subscription providers`]);
    const optionArgs = optionArgsOf(runtime.cli);
    const literalArgs = runtime.cli.literalArgs ?? [];
    const topUsage = `Usage: ${policy.binary(runtime)} subscription [list|providers|inspect <provider>|login <provider> start|finish <code-or-url>|refresh <provider>|logout <provider>]`;
    const parsedOptions = parseSubscriptionOptions(optionArgs);
    if (parsedOptions.invalidFlag !== null) {
      return usage(topUsage);
    }
    const usedFlags = new Set(parsedOptions.usedFlags);
    if (runtime.cli.flags.open) usedFlags.add('--open');
    const preLiteralPositionals = parsedOptions.positionals;
    if (preLiteralPositionals.length === 0 && (literalArgs.length > 0 || usedFlags.size > 0)) {
      return usage(topUsage);
    }
    const [sub = 'list', ...restBeforeLiteral] = preLiteralPositionals;
    const rest = [...restBeforeLiteral, ...literalArgs];

    if (sub === 'providers') {
      if (usedFlags.size > 0 || rest.length > 0) return usage(`Usage: ${policy.binary(runtime)} subscription providers`);
    } else if (sub === 'inspect' || sub === 'show') {
      if (usedFlags.size > 0 || rest.length !== 1 || !rest[0]!.trim()) return usage(`Usage: ${policy.binary(runtime)} subscription inspect <provider>`);
    } else if (sub === 'refresh') {
      if (usedFlags.size > 0 || rest.length !== 1 || !rest[0]!.trim()) return usage(`Usage: ${policy.binary(runtime)} subscription refresh <provider>`);
    } else if (sub === 'logout' || sub === 'remove') {
      if (usedFlags.size > 0 || rest.length !== 1 || !rest[0]!.trim()) return usage(`Usage: ${policy.binary(runtime)} subscription logout <provider>`);
    } else if (sub === 'list' || sub === 'status' || sub === 'review') {
      if (usedFlags.size > 0 || rest.length > 0) return usage(`Usage: ${policy.binary(runtime)} subscription list`);
    } else if (sub === 'finish' || (sub === 'login' && rest[1]?.toLowerCase() === 'finish')) {
      if (hasDisallowedSubscriptionFlag(usedFlags, SUBSCRIPTION_OPEN_ONLY_FLAGS)) {
        return usage(`Usage: ${policy.binary(runtime)} subscription login <provider> finish <code-or-url>`);
      }
      const normalizedFinishProvider = rest[0]?.toLowerCase() ?? '';
      const isCopilotFinish = normalizedFinishProvider === 'github-copilot' || normalizedFinishProvider === 'copilot';
      const expectedLength = sub === 'finish' ? 2 : 3;
      if (!isCopilotFinish && rest.length !== expectedLength) {
        return usage(`Usage: ${policy.binary(runtime)} subscription login <provider> finish <code-or-url>`);
      }
      if (isCopilotFinish && rest.length > expectedLength) {
        return usage(`Usage: ${policy.binary(runtime)} subscription login <provider> finish <code-or-url>`);
      }
    } else if (sub === 'login' || sub === 'start') {
      const normalizedProvider = rest[0]?.toLowerCase() ?? '';
      const isCopilot = normalizedProvider === 'github-copilot' || normalizedProvider === 'copilot';
      if (isCopilot) {
        if (hasDisallowedSubscriptionFlag(usedFlags, SUBSCRIPTION_COPILOT_FLAGS)) {
          return usage(`Usage: ${policy.binary(runtime)} subscription login github-copilot [--domain <host>] [--open]`);
        }
        const validCopilotArity = rest.length === 1 || (sub === 'login' && rest.length === 2 && rest[1]?.toLowerCase() === 'start');
        if (!validCopilotArity) {
          return usage(`Usage: ${policy.binary(runtime)} subscription login github-copilot [--domain <host>] [--open]`);
        }
      } else {
        if (hasDisallowedSubscriptionFlag(usedFlags, SUBSCRIPTION_OPEN_ONLY_FLAGS)) {
          return usage(`Usage: ${policy.binary(runtime)} subscription login <provider> start [--open]`);
        }
        const validOAuthStartArity = sub === 'start'
          ? rest.length === 1
          : rest.length === 2 && rest[1]?.toLowerCase() === 'start';
        if (!rest[0] || !validOAuthStartArity) {
          return usage(`Usage: ${policy.binary(runtime)} subscription login <provider> start [--open]`);
        }
      }
    } else {
      return usage(topUsage);
    }
    return await withRuntimeServices(runtime, async (services): Promise<CliCommandOutput> => {
      const subscriptions = services.subscriptionManager.list();
      const pending = services.subscriptionManager.listPending();
      const available = listAvailableSubscriptionProviders(services.serviceRegistry.getAll());
      if (sub === 'providers') {
        const listed = [
          ...available,
          ...(available.some((entry) => entry.provider === 'github-copilot')
            ? []
            : [{
                provider: 'github-copilot',
                source: 'builtin' as const,
                oauth: {
                  redirectUri: 'https://github.com/login/device (RFC 8628 device flow)',
                },
              }]),
        ];
        return cliCommandDone(formatJsonOrText(runtime.cli)(
          listed,
          [
            'GoodVibes subscription providers',
            ...listed.map((provider) =>
              policy.inline
                ? `  ${provider.provider} source=${provider.source} redirect=${provider.oauth.redirectUri}`
                : `  ${provider.provider}  origin ${provider.source}  redirect ${provider.oauth.redirectUri}`,
            ),
          ].join('\n'),
        ));
      }
      if (sub === 'inspect' || sub === 'show') {
        const provider = rest[0];
        if (!provider) return usage(`Usage: ${policy.binary(runtime)} subscription inspect <provider>`);
        const resolved = getSubscriptionProviderConfig(provider, services.serviceRegistry.get(provider));
        if (!resolved && !services.subscriptionManager.get(provider) && !services.subscriptionManager.getPending(provider)) {
          return cliCommandRefusal(runtime.cli, 'subscription_provider_not_found', `No stored or available subscription provider named ${provider}.`,
            [`${policy.binary(runtime)} subscription providers`]);
        }
        const inspection = await inspectProviderAuth(provider, {
          serviceRegistry: services.serviceRegistry,
          subscriptionManager: services.subscriptionManager,
          secretsManager: services.secretsManager,
        });
        const stored = services.subscriptionManager.get(provider);
        return cliCommandDone(formatJsonOrText(runtime.cli)(
          { provider, resolved, inspection, stored: stored ? storedSubscriptionView(stored) : { configured: false } },
          [
            `GoodVibes subscription ${provider}`,
            field('configured', String(yesNo(inspection.configured))),
            field('freshness', String(inspection.freshness)),
            policy.manualOnly ? '  finish mode explicit manual' : field('callbackMode', inspection.callbackMode),
            ...(resolved
              ? [field('source', policy.source(resolved.source)), field('redirectUri', String(resolved.oauth.redirectUri))]
              : []),
            ...(stored
              ? [
                  field('tokenType', String(stored.tokenType)),
                  field('expiresAt', String(stored.expiresAt ? policy.time(stored.expiresAt) : 'n/a')),
                  field('refreshToken', String(stored.refreshToken ? 'present' : 'absent')),
                  field('overrideAmbient', String(yesNo(stored.overrideAmbientApiKeys))),
                ]
              : [field('stored', 'no')]),
            ...inspection.issues.map((issue) => field('issue', String(issue))),
            ...inspection.nextActions.map((action) => field('next', String(action))),
          ].join('\n'),
        ));
      }
      if ((sub === 'login' && rest[1]?.toLowerCase() !== 'finish') || sub === 'start') {
        const provider = rest[0];
        const normalizedProvider = provider?.toLowerCase() ?? '';
        if (normalizedProvider === 'github-copilot' || normalizedProvider === 'copilot') {
          const domain = readOptionValue(optionArgs, '--domain');
          if (hasCommandFlag(optionArgs, '--no-wait')) {
            const domainFlag = domain ? ` --domain ${domain}` : '';
            return cliCommandRefusal(
              runtime.cli,
              'copilot_device_flow_requires_wait',
              'GitHub Copilot device-code login polls GitHub interactively and does not support --no-wait (there is no manual PKCE finish step).',
              [
                `${policy.binary(runtime)} subscription login github-copilot${domainFlag}`,
                'For non-interactive environments, store COPILOT_GITHUB_TOKEN directly in secrets or the environment.',
              ],
            );
          }
          const challenge = await startCopilotDeviceFlow(domain ? { domain } : {});
          let verificationOriginValid = false;
          try {
            verificationOriginValid = new URL(challenge.verificationUri).origin === `https://${challenge.domain}`;
          } catch {
            verificationOriginValid = false;
          }
          if (!verificationOriginValid) {
            return cliCommandRefusal(
              runtime.cli,
              'invalid_verification_uri',
              `Refusing to open or use GitHub Copilot verification URL "${challenge.verificationUri}" because its origin does not match https://${challenge.domain}.`,
            );
          }
          const openResult = runtime.cli.flags.open || hasCommandFlag(optionArgs, '--open') ? openBrowser(challenge.verificationUri) : null;
          // Print the device-code prompt immediately to stderr so interactive terminals show it before polling finishes.
          process.stderr.write(
            `Open ${challenge.verificationUri} and enter code: ${challenge.userCode}\nWaiting for GitHub authorization (${challenge.domain})…\n`,
          );
          const token = await pollCopilotDeviceToken(challenge);
          // Persist the GHE domain alongside the token inside COPILOT_GITHUB_TOKEN (already classified daemon-needed)
          // while keeping plain github.com tokens stored verbatim for backward compatibility.
          const persistedCredential = token.domain !== 'github.com'
            ? JSON.stringify({ token: token.accessToken, domain: token.domain })
            : token.accessToken;
          await services.secretsManager.set('COPILOT_GITHUB_TOKEN', persistedCredential);
          return cliCommandDone(formatJsonOrText(runtime.cli)(
            {
              ok: true,
              action: 'login',
              provider: 'github-copilot',
              domain: token.domain,
              tokenType: token.tokenType,
              scope: token.scope,
              stored: true,
              ...(openResult ? { open: openResult } : {}),
            },
            [
              `GitHub Copilot signed in${separator}${token.domain}`,
              field('tokenType', token.tokenType),
              field('stored', 'COPILOT_GITHUB_TOKEN'),
              ...(openResult ? [field('open', String(openResult))] : []),
            ].join('\n'),
          ));
        }
        const mode = sub === 'start' ? 'start' : rest[1]?.toLowerCase();
        if (!provider || mode !== 'start') return usage(`Usage: ${policy.binary(runtime)} subscription login <provider> start [--open]`);
        const resolved = getSubscriptionProviderConfig(provider, services.serviceRegistry.get(provider));
        if (!resolved) return noProvider(provider);
        const started = await services.subscriptionManager.beginOAuthLogin(provider, oauthForSurface(resolved.oauth));
        const openResult = runtime.cli.flags.open || hasCommandFlag(optionArgs, '--open') ? openBrowser(started.authorizationUrl) : null;
        return cliCommandDone(formatJsonOrText(runtime.cli)(
          {
            ok: true,
            action: 'start',
            provider,
            source: resolved.source,
            state: started.pending.state,
            redirectUri: started.pending.redirectUri,
            authorizationUrl: started.authorizationUrl,
            ...(openResult ? { open: openResult } : {}),
          },
          [
            `Subscription OAuth started${separator}${provider}`,
            field('source', policy.source(resolved.source)),
            field('state', String(started.pending.state)),
            field('redirectUri', String(started.pending.redirectUri)),
            ...(openResult ? [field('open', String(openResult))] : []),
            ...(policy.manualOnly ? ['  completion paste the callback code or redirect URL into the finish command'] : []),
            `  next${separator}${policy.binary(runtime)} subscription login ${provider} finish <code-or-url>`,
            policy.inline ? '  authorizationUrl:' : '  authorization URL',
            `  ${started.authorizationUrl}`,
          ].join('\n'),
        ));
      }
      if (sub === 'finish' || (sub === 'login' && rest[1]?.toLowerCase() === 'finish')) {
        const provider = sub === 'finish' ? rest[0] : rest[0];
        const normalizedFinishProvider = provider?.toLowerCase() ?? '';
        if (normalizedFinishProvider === 'github-copilot' || normalizedFinishProvider === 'copilot') {
          return cliCommandRefusal(
            runtime.cli,
            'copilot_device_flow_no_finish',
            'GitHub Copilot uses RFC 8628 device-code polling and completes directly during login rather than via a manual PKCE finish step.',
            [`${policy.binary(runtime)} subscription login github-copilot`],
          );
        }
        const codeInput = sub === 'finish' ? rest[1] : rest[2];
        if (!provider || !codeInput) return usage(`Usage: ${policy.binary(runtime)} subscription login <provider> finish <code-or-url>`);
        const resolved = getSubscriptionProviderConfig(provider, services.serviceRegistry.get(provider));
        if (!resolved) return noProvider(provider);
        const authorization = readAuthorizationInput(codeInput, services.subscriptionManager.getPending(provider)?.state);
        if (!authorization.ok) {
          return cliCommandRefusal(runtime.cli, 'authorization_not_accepted', authorization.reason,
            [`${policy.binary(runtime)} subscription login ${provider} start`]);
        }
        const code = authorization.code;
        const record = await services.subscriptionManager.completeOAuthLogin(provider, oauthForSurface(resolved.oauth), code, {
          ...(authorization.iss !== undefined ? { callbackIss: authorization.iss } : {}),
        });
        return cliCommandDone(formatJsonOrText(runtime.cli)(
          {
            ok: true,
            action: 'finish',
            provider,
            tokenType: record.tokenType,
            expiresAt: record.expiresAt ?? null,
          },
          storedReceipt(provider, record),
        ));
      }
      if (sub === 'refresh') {
        const provider = rest[0]!;
        const resolved = getSubscriptionProviderConfig(provider, services.serviceRegistry.get(provider));
        if (!resolved) return noProvider(provider);
        const record = await services.subscriptionManager.refreshOAuthToken(provider, resolved.oauth);
        return cliCommandDone(formatJsonOrText(runtime.cli)(
          {
            ok: true,
            action: 'refresh',
            provider,
            expiresAt: record.expiresAt ?? null,
          },
          policy.inline
            ? `Subscription refreshed: ${provider} expires=${record.expiresAt ? policy.time(record.expiresAt) : 'n/a'}`
            : ['Subscription refreshed ' + provider, field('expiresAt', record.expiresAt ? policy.time(record.expiresAt) : 'n/a')].join('\n'),
        ));
      }
      if (sub === 'logout' || sub === 'remove') {
        const provider = rest[0]!;
        const normalizedLogoutProvider = provider.toLowerCase();
        if (normalizedLogoutProvider === 'github-copilot' || normalizedLogoutProvider === 'copilot') {
          let removedSecret = false;
          if (typeof services.secretsManager.deleteWithReceipt === 'function') {
            const deletions = await services.secretsManager.deleteWithReceipt('COPILOT_GITHUB_TOKEN');
            removedSecret = deletions.length > 0;
          } else {
            const existing = typeof services.secretsManager.list === 'function'
              ? (await services.secretsManager.list()).includes('COPILOT_GITHUB_TOKEN')
              : Boolean(await services.secretsManager.get('COPILOT_GITHUB_TOKEN'));
            if (existing) {
              await services.secretsManager.delete('COPILOT_GITHUB_TOKEN');
              removedSecret = true;
            }
          }
          const removedSub = await services.subscriptionManager.logout('github-copilot');
          return removedSecret || removedSub
            ? cliCommandDone(formatJsonOrText(runtime.cli)(
              { ok: true, action: 'logout', provider: 'github-copilot', removed: true },
              `Subscription removed${separator}github-copilot`,
            ))
            : cliCommandRefusal(
              runtime.cli,
              'subscription_not_stored',
              'No stored subscription session existed for github-copilot.',
              [`${policy.binary(runtime)} subscription list`],
            );
        }
        const removed = await services.subscriptionManager.logout(provider);
        return removed
          ? cliCommandDone(formatJsonOrText(runtime.cli)(
            { ok: true, action: 'logout', provider, removed: true },
            `Subscription removed${separator}${provider}`,
          ))
          : cliCommandRefusal(runtime.cli, 'subscription_not_stored', `No stored subscription session existed for ${provider}.`,
            [`${policy.binary(runtime)} subscription list`]);
      }
      if (sub !== 'list' && sub !== 'status' && sub !== 'review') {
        return usage(`Usage: ${policy.binary(runtime)} subscription [list|providers|inspect <provider>|login <provider> start|finish <code-or-url>|refresh <provider>|logout <provider>]`);
      }
      const value = {
        subscriptions: subscriptions.map((sub) => ({
          provider: sub.provider,
          tokenType: sub.tokenType,
          expiresAt: sub.expiresAt ?? null,
          overrideAmbientApiKeys: sub.overrideAmbientApiKeys,
        })),
        pending: pending.map((sub) => ({ provider: sub.provider, createdAt: sub.createdAt })),
      };
      return cliCommandDone(formatJsonOrText(runtime.cli)(
        value,
        [
          'GoodVibes subscriptions',
          subscriptions.length === 0 ? field('active', 'none') : '  active' + (policy.inline ? ':' : ''),
          ...subscriptions.map(
            (sub) =>
              `    ${sub.provider} token${policy.inline ? '=' : ' '}${sub.tokenType} expires${policy.inline ? '=' : ' '}${sub.expiresAt ? policy.time(sub.expiresAt) : 'n/a'} ${policy.inline ? 'overrideAmbient=' : 'override ambient '}${yesNo(sub.overrideAmbientApiKeys)}`,
          ),
          pending.length === 0 ? field('pending', 'none') : '  pending' + (policy.inline ? ':' : ''),
          ...pending.map((sub) => `    ${sub.provider} created${policy.inline ? '=' : ' '}${policy.time(sub.createdAt)}`),
        ].join('\n'),
      ));
    });
  }
  return { renderSubscriptions };
}
