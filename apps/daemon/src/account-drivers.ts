/** The outside programs, each with the accounts the user has set up for it. */
import {
  ADDRESS_FIELD,
  COMPACT_FIELD,
  FIRST_ACCOUNT,
  KEY_FIELD,
  LOCATION_FIELD,
  METHOD_FIELD,
  PASSWORD_FIELD,
  PROJECT_FIELD,
} from '@goodvibes/contracts';
import { AntigravityAgentDriver, isAntigravityAuthMethod, type AntigravityDriverOptions } from '@goodvibes/driver-antigravity';
import { ClaudeCodeAgentDriver, type ClaudeCodeDriverOptions } from '@goodvibes/driver-claude-code';
import { CodexAgentDriver, type CodexDriverOptions } from '@goodvibes/driver-codex';
import { accountEnv, withAccounts, type AccountStart, type AgentDriver, type HarnessProviderService } from '@goodvibes/driver-core';
import { MuseAgentDriver } from '@goodvibes/driver-muse';
import { OpenCodeAgentDriver } from '@goodvibes/driver-opencode';
import type { ProgramAccounts } from './program-accounts.ts';

const MUSE_KEY = 'META_API_KEY';

export interface AccountDriversDeps {
  readonly accounts: Pick<ProgramAccounts, 'start' | 'noteWarnings'>;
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
  return withAccounts(plain, {
    settings: (account) => accounts.start(account, 'claude-code'),
    create: (set) => {
      const compactAt = set.fields[COMPACT_FIELD];
      const options: ClaudeCodeDriverOptions = {
        stateDir: dataDir,
        requireOsContainment,
        onAuthChanged: (profileId) => harnessProviderService.accountChanged('claude-code', { profileId }),
        mayLeaveLevel: mayHaveFullAccess,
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
  const shared: CodexDriverOptions = { stateDir: dataDir, requireOsContainment };
  return withAccounts(new CodexAgentDriver({ ...shared, onAuthChanged: () => harnessProviderService.accountChanged('codex', {}) }), {
    settings: (account) => accounts.start(account, 'codex'),
    create: (set, account) => new CodexAgentDriver({
      ...shared,
      ...common(set),
      ...(set.arguments ? { arguments: set.arguments } : {}),
      ...(set.folder === undefined ? {} : { home: { folder: set.folder, ...(set.sharedFolder === undefined ? {} : { shared: set.sharedFolder }) } }),
      onHomePrepared: (warnings) => accounts.noteWarnings({ driverId: 'codex', id: account.profileId ?? FIRST_ACCOUNT }, warnings),
      onAuthChanged: () => harnessProviderService.accountChanged('codex', { profileId: account.profileId }),
    }),
  });
}

export function openCode({ accounts, dataDir, requireOsContainment }: AccountDriversDeps): AgentDriver {
  const shared = { stateDir: dataDir, requireOsContainment };
  return withAccounts(new OpenCodeAgentDriver(shared), {
    settings: (account) => accounts.start(account, 'opencode'),
    create: (set) => {
      const { [ADDRESS_FIELD]: address, [PASSWORD_FIELD]: password } = set.fields;
      return new OpenCodeAgentDriver({ ...shared, ...common(set), ...(address === undefined ? { password } : { server: { address, password } }) });
    },
  });
}

export function muse({ accounts, dataDir, requireOsContainment }: AccountDriversDeps): AgentDriver {
  const shared = { stateDir: dataDir, requireOsContainment };
  return withAccounts(new MuseAgentDriver(shared), {
    settings: (account) => accounts.start(account, 'muse'),
    create: (set) => new MuseAgentDriver({ ...shared, ...common(set), apiKey: set.variables[MUSE_KEY] }),
  });
}

export function antigravity({ accounts, harnessProviderService, dataDir, requireOsContainment, readKey }: AccountDriversDeps): AgentDriver {
  const shared: AntigravityDriverOptions = {
    baseHome: dataDir,
    stateDir: dataDir,
    requireOsContainment,
    readKey,
    onAuthChanged: (profileId) => harnessProviderService.accountChanged('antigravity', { profileId }),
    onModels: (list, profileId) => harnessProviderService.noteModels('antigravity', list, { profileId }),
  };
  return withAccounts(new AntigravityAgentDriver(shared), {
    settings: (account) => accounts.start(account, 'antigravity'),
    create: (set) => {
      const { [METHOD_FIELD]: method, [KEY_FIELD]: apiKey, [PROJECT_FIELD]: project, [LOCATION_FIELD]: location } = set.fields;
      return new AntigravityAgentDriver({
        ...shared,
        ...common(set),
        account: { ...(isAntigravityAuthMethod(method) ? { method } : {}), apiKey, project, location },
      });
    },
  });
}
