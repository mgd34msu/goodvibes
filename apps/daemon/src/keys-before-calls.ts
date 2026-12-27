/**
 * Some modules read their keys without waiting. What 1Password and the like hold for these is fetched before their
 * calls, and nothing else: 1Password asks the user to unlock it, and until then only what needs one of its keys waits.
 */
import type { GoodVibesModule, ModuleContext } from '@goodvibes/contracts';
import { SEARCH_KEYS } from '@goodvibes/tools-core';

interface KeyStore {
  readonly list?: (() => readonly { readonly key: string }[]) | undefined;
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

/** Fetches what is kept elsewhere for the stored keys and variables that `names` takes in. What can't be fetched is told by the call that needs it. */
export async function fetchKeys(store: KeyStore | undefined, names: RegExp): Promise<void> {
  try {
    const mine = new Set([...(store?.list?.() ?? []).map(({ key }) => key), ...Object.keys(process.env)].filter((name) => names.test(name)));
    if (mine.size > 0) await store?.warmExternalRefsAsync?.([...mine], process.env);
  } catch {
    // Told by the call that needs it.
  }
}

/** `module`, whose calls and tools begin once `fetched` is done. */
export const afterKeys = (module: GoodVibesModule, fetched: () => Promise<void>): GoodVibesModule => ({
  manifest: module.manifest,
  setup: (ctx: ModuleContext) => module.setup({
    ...ctx,
    registerRpc: (reg) => {
      ctx.registerRpc({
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
