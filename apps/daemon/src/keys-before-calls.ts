/**
 * Some modules read their keys without waiting. What 1Password and the like hold for these is fetched before their
 * calls, and nothing else: 1Password asks the user to unlock it, and until then only what needs one of its keys waits.
 */
import { serversIn, type GoodVibesModule, type ModuleContext } from '@goodvibes/contracts';
import { SEARCH_KEYS } from '@goodvibes/tools-core';

interface KeyStore {
  readonly list?: (() => readonly { readonly key: string }[]) | undefined;
  /** The server a key was saved for, which can be a reference as well. */
  readonly savedFor?: ((key: string) => string | undefined) | undefined;
  readonly warmExternalRefsAsync?: ((keys?: readonly string[], env?: Readonly<Record<string, string | undefined>>) => Promise<void>) | undefined;
}

/** The names of the keys that are read without waiting. */
export const READ_AT_ONCE = {
  github: /^(?:GITHUB_TOKEN|GH_TOKEN|GITHUB_API_BASE)$/,
  gitlab: /^GITLAB_/,
  forgejo: /^FORGEJO_/,
  bitbucket: /^BITBUCKET_/,
  azureDevOps: /^AZURE_DEVOPS_/,
  linear: /^LINEAR_/,
  jira: /^JIRA_/,
  channels: /^channels\.target\./,
  search: new RegExp(`^(?:${SEARCH_KEYS.join('|')})$`),
} as const;

/** The calls of these modules that read none of these keys. That includes saving new ones, which never waits for the former. */
const DOES_WITHOUT: ReadonlySet<string> = new Set([
  'github.commit',
  'bitbucket.configure',
  'azdo.configure',
  'channels.extended.configure',
  'channels.listProfiles',
  'channels.removeProfile',
  'channels.createAccountCode',
  'channels.dlq.list',
  'channels.health.list',
  'channels.delegated.list',
  'channels.telegram.stopPolling',
  'channels.slack.stopSocket',
  'channels.discord.stopGateway',
  'channels.ntfy.stopSubscriber',
]);

/** Fetches what is kept elsewhere for the stored keys and variables that `names` takes in. What can't be fetched is told by the call that needs it. */
export async function fetchKeys(store: KeyStore | undefined, names: RegExp): Promise<void> {
  try {
    const stored = (store?.list?.() ?? []).map(({ key }) => key).filter((name) => names.test(name));
    const servers = stored.flatMap((name) => serversIn(store?.savedFor?.(name) ?? ''));
    const mine = new Set([...stored, ...Object.keys(process.env).filter((name) => names.test(name)), ...servers]);
    if (mine.size > 0) await store?.warmExternalRefsAsync?.([...mine], process.env);
  } catch {
    // Told by the call that needs it.
  }
}

/** `module`, whose calls and tools that need its keys begin once `fetched` is done. */
export const afterKeys = (module: GoodVibesModule, fetched: () => Promise<void>): GoodVibesModule => ({
  manifest: module.manifest,
  setup: (ctx: ModuleContext) => module.setup({
    ...ctx,
    registerRpc: (reg) => {
      if (DOES_WITHOUT.has(reg.method)) ctx.registerRpc(reg);
      else ctx.registerRpc({
        ...reg,
        handler: async (input, call) => {
          await fetched();
          return reg.handler(input, call);
        },
      });
    },
    registerTool: (tool) => {
      ctx.registerTool?.({
        ...tool,
        execute: async (input, toolCtx) => {
          await fetched();
          return tool.execute(input, toolCtx);
        },
      });
    },
  }),
  ...(module.dispose ? { dispose: () => module.dispose!() } : {}),
});
