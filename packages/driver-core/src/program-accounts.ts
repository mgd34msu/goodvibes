import { homedir } from 'node:os';
import { join } from 'node:path';
import { FIRST_ACCOUNT, type DriverId, type DriverStatusRecord, type SignInAnswer } from '@goodvibes/contracts';
import type { AgentDriver, DriverAuthStatus, DriverSignInOptions } from './index.ts';
import type { ProgramAccount } from './provider-service.ts';

/**
 * What the user set for an account, as its program is started with it. It holds the secrets in plain
 * text and is never kept or shown.
 */
export interface AccountStart {
  /** The program, when it is not the one from `PATH`. */
  readonly path?: string | undefined;
  readonly arguments?: readonly string[] | undefined;
  /** On top of the machine's variables. `undefined` takes the machine's own away. */
  readonly variables: Readonly<Record<string, string | undefined>>;
  /** The program's own fields by their id, without those above. */
  readonly fields: Readonly<Record<string, string>>;
  /** The folder with the sign-in, where it is not the one the program uses by itself. */
  readonly folder?: string | undefined;
  /** The folder with conversations and settings that the account shares with another one. */
  readonly sharedFolder?: string | undefined;
  /** Another one means that the program has to be started again for the settings to count. */
  readonly fingerprint: string;
}

/** An account the user has added, renamed or changed cannot be used as it is set up. */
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
  /** What is set for the accounts; `undefined` for one with nothing set. */
  readonly accounts: {
    /** Throws `AccountUnavailableError` for an account that cannot be used. */
    readonly start: (account: ProgramAccount, driverId: DriverId) => Promise<AccountStart | undefined>;
    /** For a look that starts nothing, also at an account that cannot be used. */
    readonly startNow: (account: ProgramAccount, driverId: DriverId) => AccountStart | undefined;
  };
  /** The program as this account is set up. */
  readonly create: (settings: AccountStart, account: ProgramAccount) => AgentDriver;
}

/**
 * One program with several accounts. An account with settings of its own has a driver of its own, made
 * again when they change; what still runs keeps the one it began with. All others share the plain one.
 */
export function withAccounts(plain: AgentDriver, { accounts, create }: AccountDriverOptions): AgentDriver {
  const made = new Map<string, { readonly fingerprint: string; readonly driver: AgentDriver }>();
  const flows = new Map<string, AgentDriver>();
  const asKept = ({ acpAgentId, profileId }: ProgramAccount): ProgramAccount =>
    ({ acpAgentId, profileId: profileId === FIRST_ACCOUNT ? undefined : profileId });
  const keyOf = ({ acpAgentId, profileId }: ProgramAccount): string => JSON.stringify([acpAgentId ?? '', profileId ?? '']);

  const of = async (account: ProgramAccount = {}): Promise<AgentDriver> => {
    const wanted = asKept(account);
    const key = keyOf(wanted);
    const set = await accounts.start(wanted, plain.id);
    if (!set) {
      made.delete(key);
      return plain;
    }
    const known = made.get(key);
    if (known?.fingerprint === set.fingerprint) return known.driver;
    const driver = create(set, wanted);
    made.set(key, { fingerprint: set.fingerprint, driver });
    return driver;
  };
  const running = (flowId: string): AgentDriver => flows.get(flowId) ?? plain;
  const firstInUse = (): AgentDriver => made.get(keyOf({}))?.driver ?? plain;
  const asSetNow = (account: ProgramAccount): AgentDriver => {
    const wanted = asKept(account);
    const set = accounts.startNow(wanted, plain.id);
    if (!set) return plain;
    const known = made.get(keyOf(wanted));
    return known?.fingerprint === set.fingerprint ? known.driver : create(set, wanted);
  };

  return {
    id: plain.id,
    displayName: plain.displayName,
    capabilities: plain.capabilities,
    ...(plain.e2eTestingPaused === undefined ? {} : { e2eTestingPaused: plain.e2eTestingPaused }),
    ...(plain.testingNote === undefined ? {} : { testingNote: plain.testingNote }),
    ...(plain.signInHelp === undefined ? {} : { signInHelp: plain.signInHelp }),
    get installer() { return firstInUse().installer; },
    probeStatus: async (options): Promise<DriverStatusRecord> => unlessUnavailable(
      of(options).then(async (driver) => driver.probeStatus(options)),
      async () => ({ ...await plain.probeStatus(options), authenticated: false }),
    ),
    ...(plain.probeAllAgents ? { probeAllAgents: async () => plain.probeAllAgents!() } : {}),
    ...(plain.refreshStatus ? { refreshStatus: async (account) => (await of(account)).refreshStatus?.(account) } : {}),
    ...(plain.probeUsage ? { probeUsage: async (options) => (await of(options)).probeUsage!(options) } : {}),
    ...(plain.probeModels ? { probeModels: async (options) => (await of(options)).probeModels!(options) } : {}),
    ...(plain.authStatus
      ? {
          authStatus: async (options?: ProgramAccount): Promise<DriverAuthStatus> => unlessUnavailable(
            of(options).then(async (driver) => driver.authStatus!(options)),
            (detail) => ({ driverId: plain.id, loggedIn: false, supported: false, isUnknown: true, canSignOut: false, detail }),
          ),
        }
      : {}),
    ...(plain.recordFolders ? { recordFolders: (account: ProgramAccount = {}) => asSetNow(account).recordFolders!(account) } : {}),
    ...(plain.openConversations ? { openConversations: async (options) => (await of(options)).openConversations!(options) } : {}),
    ...(plain.signInMethods
      ? {
          signInMethods: async (account?: ProgramAccount) => unlessUnavailable(
            of(account).then(async (driver) => driver.signInMethods!(account)),
            () => [],
          ),
        }
      : {}),
    ...(plain.startAuthLogin
      ? {
          startAuthLogin: async (options: DriverSignInOptions = {}) => {
            const driver = await of(options);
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
    ...(plain.logoutAuth ? { logoutAuth: async (options) => (await of(options)).logoutAuth!(options) } : {}),
    ...(plain.forgetAccount ? { forgetAccount: (account) => plain.forgetAccount!(account) } : {}),
    ...(plain.signInToServer
      ? {
          signInToServer: (name, options) => async (stage) => (await of(options)).signInToServer!(name, options)(stage),
        }
      : {}),
    dispose() {
      for (const driver of new Set([plain, ...flows.values(), ...[...made.values()].map((entry) => entry.driver)])) driver.dispose?.();
    },
    startSession: async (session) => (await of(session)).startSession(session),
  };
}
