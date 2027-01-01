/** The outside programs, each with what the user has set for its account. */
import {
  ADDRESS_FIELD,
  COMPACT_FIELD,
  KEY_FIELD,
  LOCATION_FIELD,
  METHOD_FIELD,
  PASSWORD_FIELD,
  PROJECT_FIELD,
} from '@goodvibes/contracts';
import { countPdfPages } from '@goodvibes/documents/pdf';
import { AntigravityAgentDriver, isAntigravityAuthMethod, type AntigravityDriverOptions } from '@goodvibes/driver-antigravity';
import { ClaudeCodeAgentDriver, type ClaudeCodeDriverOptions } from '@goodvibes/driver-claude-code';
import { CodexAgentDriver, type CodexDriverOptions } from '@goodvibes/driver-codex';
import { accountEnv, withAccount, type AccountStart, type AgentDriver, type HarnessProviderService } from '@goodvibes/driver-core';
import { MuseAgentDriver } from '@goodvibes/driver-muse';
import { OpenCodeAgentDriver, takeLeftServersAway } from '@goodvibes/driver-opencode';
import type { ProgramAccounts } from './program-accounts.ts';

const MUSE_KEY = 'META_API_KEY';

export interface AccountDriversDeps {
  readonly accounts: Pick<ProgramAccounts, 'start' | 'startNow'>;
  readonly harnessProviderService: HarnessProviderService;
  readonly dataDir: string;
  readonly requireOsContainment: () => boolean;
  /** `false` where a managed policy sets a highest level. */
  readonly mayHaveFullAccess: () => boolean;
  readonly readKey: NonNullable<AntigravityDriverOptions['readKey']>;
}

/** `path` and the variables, which every program takes the same way. */
function common({ path, variables }: AccountStart): { readonly binaryPath?: string; readonly env: Record<string, string | undefined> } {
  return { ...(path === undefined ? {} : { binaryPath: path }), env: accountEnv(process.env, variables) };
}

export function claudeCode({ accounts, harnessProviderService, dataDir, requireOsContainment, mayHaveFullAccess }: AccountDriversDeps, plain: ClaudeCodeAgentDriver): AgentDriver {
  return withAccount(plain, {
    accounts,
    create: (set) => {
      const compactAt = set.fields[COMPACT_FIELD];
      const options: ClaudeCodeDriverOptions = {
        stateDir: dataDir,
        requireOsContainment,
        onAuthChanged: () => harnessProviderService.accountChanged('claude-code', {}),
        mayLeaveLevel: mayHaveFullAccess,
        countPdfPages,
        ...common(set),
        ...(set.folder === undefined ? {} : { configDir: set.folder }),
        ...(set.arguments ? { arguments: set.arguments } : {}),
        ...(compactAt === undefined ? {} : { compactAt: Number(compactAt) }),
      };
      return new ClaudeCodeAgentDriver(options);
    },
  });
}

export function codex({ accounts, harnessProviderService, dataDir, requireOsContainment }: AccountDriversDeps): AgentDriver {
  const shared: CodexDriverOptions = {
    stateDir: dataDir,
    requireOsContainment,
    onAuthChanged: () => harnessProviderService.accountChanged('codex', {}),
  };
  return withAccount(new CodexAgentDriver(shared), {
    accounts,
    create: (set) => new CodexAgentDriver({
      ...shared,
      ...common(set),
      ...(set.arguments ? { arguments: set.arguments } : {}),
      ...(set.folder === undefined ? {} : { home: set.folder }),
    }),
  });
}

export function openCode({ accounts, dataDir, requireOsContainment }: AccountDriversDeps): AgentDriver {
  const shared = { stateDir: dataDir, requireOsContainment };
  // One that does not answer now is cleared with the next conversation in it.
  void takeLeftServersAway(dataDir, async () => {
    const set = await accounts.start({ driverId: 'opencode' });
    const address = set?.fields[ADDRESS_FIELD];
    return address === undefined ? undefined : { address, password: set?.fields[PASSWORD_FIELD] };
  }).catch(() => {});
  return withAccount(new OpenCodeAgentDriver(shared), {
    accounts,
    create: (set) => {
      const { [ADDRESS_FIELD]: address, [PASSWORD_FIELD]: password } = set.fields;
      return new OpenCodeAgentDriver({ ...shared, ...common(set), ...(address === undefined ? { password } : { server: { address, password } }) });
    },
  });
}

export function muse({ accounts, dataDir, requireOsContainment }: AccountDriversDeps): AgentDriver {
  const shared = { stateDir: dataDir, requireOsContainment };
  return withAccount(new MuseAgentDriver(shared), {
    accounts,
    create: (set) => new MuseAgentDriver({ ...shared, ...common(set), apiKey: set.variables[MUSE_KEY] }),
  });
}

export function antigravity({ accounts, harnessProviderService, dataDir, requireOsContainment, readKey }: AccountDriversDeps): AgentDriver {
  const shared: AntigravityDriverOptions = {
    baseHome: dataDir,
    stateDir: dataDir,
    requireOsContainment,
    readKey,
    onAuthChanged: () => harnessProviderService.accountChanged('antigravity', {}),
    onModels: (list) => harnessProviderService.noteModels('antigravity', list),
  };
  return withAccount(new AntigravityAgentDriver(shared), {
    accounts,
    create: (set) => {
      const { [METHOD_FIELD]: method, [KEY_FIELD]: apiKey, [PROJECT_FIELD]: project, [LOCATION_FIELD]: location } = set.fields;
      return new AntigravityAgentDriver({
        ...shared,
        ...common(set),
        profile: set.profile,
        account: { ...(isAntigravityAuthMethod(method) ? { method } : {}), apiKey, project, location },
      });
    },
  });
}
