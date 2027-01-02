import { homedir } from 'node:os';
import { join } from 'node:path';
import type { DriverStatusRecord, ProgramRef, SignInAnswer } from '@goodvibes/contracts';
import type { AgentDriver, DriverAuthStatus, DriverSignInOptions } from './index.ts';
import type { ProgramAccount } from './provider-service.ts';

/**
 * What the user set for the account of a program, as the program is started with it. It holds the secrets
 * in plain text and is never kept or shown.
 */
export interface AccountStart {
  /** The program, when it is not the one from `PATH`. */
  readonly path?: string | undefined;
  readonly arguments?: readonly string[] | undefined;
  /** On top of the machine's variables. `undefined` takes the machine's own away. */
  readonly variables: Readonly<Record<string, string | undefined>>;
  /** The program's own fields by their id, without those above. */
  readonly fields: Readonly<Record<string, string>>;
  /** The folder with the sign-in and conversations, where the user has set another one than the program's own. */
  readonly folder?: string | undefined;
  /** The profile of Antigravity that a setting named up to 4.3. */
  readonly profile?: string | undefined;
  /** Another one means that the program has to be started again for the settings to count. */
  readonly fingerprint: string;
}

/** An account the user has changed cannot be used as it is set up. */
export class AccountUnavailableError extends Error {
  override readonly name = 'AccountUnavailableError';
}

export function expandHome(path: string, home = homedir()): string {
  return path === '~' ? home : /^~[\\/]/.test(path) ? join(home, path.slice(2)) : path;
}

/** The machine's variables with those of an account. On Windows a name counts without regard to case. */
export function accountEnv(
  machine: Readonly<Record<string, string | undefined>>,
  variables: AccountStart['variables'],
): Record<string, string | undefined> {
  const named = Object.entries(variables);
  const sameName = process.platform === 'win32'
    ? (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase()
    : (a: string, b: string): boolean => a === b;
  return {
    ...Object.fromEntries(Object.entries(machine).filter(([name]) => !named.some(([own]) => sameName(name, own)))),
    ...Object.fromEntries(named.filter(([, value]) => value !== undefined)),
  };
}

/** What a look at an account gives when the account cannot be used as it is set up. */
async function unlessUnavailable<T>(look: Promise<T>, instead: (reason: string) => T | Promise<T>): Promise<T> {
  try {
    return await look;
  } catch (err) {
    if (err instanceof AccountUnavailableError) return instead(err.message);
    throw err;
  }
}

export interface AccountDriverOptions {
  /** What is set for the account of each program; `undefined` for one with nothing set. */
  readonly accounts: {
    /** Throws `AccountUnavailableError` for an account that cannot be used. */
    readonly start: (program: ProgramRef) => Promise<AccountStart | undefined>;
    /** For a look that starts nothing, also at an account that cannot be used. */
    readonly startNow: (program: ProgramRef) => AccountStart | undefined;
  };
  /** The program as its account is set up. */
  readonly create: (settings: AccountStart) => AgentDriver;
}

/**
 * A program with what the user set for its account. The driver is made again when that changes; what still
 * runs keeps the one it began with. With nothing set it is the plain one.
 */
export function withAccount(plain: AgentDriver, { accounts, create }: AccountDriverOptions): AgentDriver {
  let made: { readonly fingerprint: string; readonly driver: AgentDriver } | undefined;
  const flows = new Map<string, AgentDriver>();
  const program = (account?: ProgramAccount): ProgramRef => ({ driverId: plain.id, acpAgentId: account?.acpAgentId });

  const asSet = async (account?: ProgramAccount): Promise<AgentDriver> => {
    const set = await accounts.start(program(account));
    if (!set) made = undefined;
    else if (made?.fingerprint !== set.fingerprint) made = { fingerprint: set.fingerprint, driver: create(set) };
    return made?.driver ?? plain;
  };
  const running = (flowId: string): AgentDriver => flows.get(flowId) ?? plain;
  const asSetNow = (): AgentDriver => {
    const set = accounts.startNow(program());
    if (!set) return plain;
    return made?.fingerprint === set.fingerprint ? made.driver : create(set);
  };

  return {
    id: plain.id,
    displayName: plain.displayName,
    capabilities: plain.capabilities,
    ...(plain.signInHelp === undefined ? {} : { signInHelp: plain.signInHelp }),
    get installer() { return (made?.driver ?? plain).installer; },
    probeStatus: async (options): Promise<DriverStatusRecord> => unlessUnavailable(
      asSet(options).then(async (driver) => driver.probeStatus(options)),
      async () => ({ ...await plain.probeStatus(options), authenticated: false }),
    ),
    ...(plain.probeAllAgents ? { probeAllAgents: async () => plain.probeAllAgents!() } : {}),
    ...(plain.refreshStatus ? { refreshStatus: async (account) => (await asSet(account)).refreshStatus?.(account) } : {}),
    ...(plain.probeUsage ? { probeUsage: async (options) => (await asSet()).probeUsage!(options) } : {}),
    ...(plain.probeModels ? { probeModels: async (options) => (await asSet(options)).probeModels!(options) } : {}),
    ...(plain.authStatus
      ? {
          authStatus: async (options): Promise<DriverAuthStatus> => unlessUnavailable(
            asSet(options).then(async (driver) => driver.authStatus!(options)),
            (detail) => ({ driverId: plain.id, loggedIn: false, supported: false, isUnknown: true, canSignOut: false, detail }),
          ),
        }
      : {}),
    ...(plain.recordFolders ? { recordFolders: () => asSetNow().recordFolders!() } : {}),
    ...(plain.openConversations ? { openConversations: async (options) => (await asSet(options)).openConversations!(options) } : {}),
    ...(plain.mayHaveAdded ? { mayHaveAdded: async (question) => (await asSet(question)).mayHaveAdded!(question) } : {}),
    ...(plain.signInMethods
      ? {
          signInMethods: async (account?: ProgramAccount) => unlessUnavailable(
            asSet(account).then(async (driver) => driver.signInMethods!(account)),
            () => [],
          ),
        }
      : {}),
    ...(plain.startAuthLogin
      ? {
          startAuthLogin: async (options: DriverSignInOptions = {}) => {
            const driver = await asSet(options);
            const flow = await driver.startAuthLogin!(options);
            flows.set(flow.flowId, driver);
            return flow;
          },
        }
      : {}),
    ...(plain.getAuthFlow ? { getAuthFlow: (flowId: string) => running(flowId).getAuthFlow!(flowId) } : {}),
    ...(plain.answerAuthLogin
      ? { answerAuthLogin: async (flowId: string, answer: SignInAnswer) => running(flowId).answerAuthLogin!(flowId, answer) }
      : {}),
    ...(plain.cancelAuthLogin ? { cancelAuthLogin: async (flowId: string) => running(flowId).cancelAuthLogin!(flowId) } : {}),
    ...(plain.logoutAuth ? { logoutAuth: async (options) => (await asSet(options)).logoutAuth!(options) } : {}),
    ...(plain.forgetAccount ? { forgetAccount: (account) => plain.forgetAccount!(account) } : {}),
    ...(plain.hasStoredValues ? { hasStoredValues: (account) => plain.hasStoredValues!(account) } : {}),
    ...(plain.signInToServer
      ? {
          signInToServer: (name, options) => async (stage) => (await asSet(options)).signInToServer!(name, options)(stage),
        }
      : {}),
    dispose() {
      for (const driver of new Set([plain, ...flows.values(), ...(made ? [made.driver] : [])])) driver.dispose?.();
    },
    startSession: async (session) => (await asSet(session)).startSession(session),
  };
}
