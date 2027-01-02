/**
 * Signing in to ACP agents. An agent says itself which ways it has: it signs the user in, asks in a
 * terminal, or reads variables. The protocol has no question for whether it is signed in, so a
 * sign-in counts once the agent has opened a conversation.
 */
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import {
  firstChars,
  lastChars,
  MAX_SIGN_IN_FIELDS,
  type SignInAnswer,
  type SignInField,
  type SignInMethod,
} from '@goodvibes/contracts';
import {
  orAborted,
  programIdentity,
  ProgramSignInNeededError,
  resolveSafeProbeCwd,
  saveJsonFile,
  sanitizeDriverErrorText,
  SharedQuestion,
  SignInFlows,
  type DriverAuthFlowSnapshot,
  type DriverAuthStatus,
  type DriverSignInOptions,
  type ProgramAccount,
  type ProgramQuestion,
  type SignInRun,
  type SignInStage,
} from '@goodvibes/driver-core';
import type { AcpAgentDriver } from './index.ts';
import { asRecord } from './protocol.ts';
import { AcpShortRun } from './one-shot-run.ts';

const MAX_METHODS = 32;
const SIGN_OUT_LIMIT_MS = 5 * 60_000;
/** Of what a program printed in its terminal before it gave up. */
const TOLD_LINES = 5;
const TOLD_CHARS = 500;
/** More than this a terminal does not take in one line. */
const MAX_TERMINAL_LINE_CHARS = 4_095;
/** Where an agent keeps its sign-in depends on these. */
const PLACE_VARIABLES = /^(?:HOME|USERPROFILE|APPDATA|LOCALAPPDATA)$|_HOME$|_CONFIG_DIR$/i;

type AcpSignInMethod =
  | (SignInMethod & { readonly type: 'agent' })
  | (SignInMethod & { readonly type: 'terminal'; readonly args: readonly string[]; readonly env: Readonly<Record<string, string>> })
  | (SignInMethod & { readonly type: 'env_var'; readonly fields: readonly SignInField[] });

/** What is known of the sign-in of one agent. It is kept as a file, without any secret. */
interface AgentRecord {
  /** The program these methods were read from. */
  readonly program?: string | undefined;
  readonly version?: string | undefined;
  readonly authMethods?: unknown;
  readonly canLogOut?: boolean | undefined;
  /** The command for which GoodVibes stores values the user entered. */
  readonly hasValuesFor?: string | undefined;
  /** What the agent showed last, and what that held for. */
  readonly signIn?: { readonly setup: string; readonly isSignedIn: boolean } | undefined;
}

export interface AcpAccountsOptions {
  readonly file?: string | undefined;
  /** The agent as the account is set up, which is given these variables besides the user's own. */
  readonly driverFor: (account: ProgramAccount, env: Record<string, string>) => AcpAgentDriver;
  /** The way to sign in the user wants for an account, by its id. */
  readonly firstMethod?: ((account: ProgramAccount) => string | undefined) | undefined;
  readonly secrets: {
    get(key: string): string | undefined;
    set(key: string, value: string, scope: 'daemon-needed'): unknown;
    delete(key: string): unknown;
  };
  readonly onChanged: (account: ProgramAccount) => void;
}

const words = (value: unknown): string | undefined => (typeof value === 'string' && value.trim() ? value.trim() : undefined);
const texts = (value: unknown): readonly string[] => (Array.isArray(value) ? value.filter((item) => typeof item === 'string') : []);
const textValues = (value: unknown): Record<string, string> =>
  Object.fromEntries(Object.entries(asRecord(value) ?? {}).filter((entry): entry is [string, string] => typeof entry[1] === 'string'));

function digest(...parts: readonly unknown[]): string {
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex');
}

function readFields(method: Readonly<Record<string, unknown>>): readonly SignInField[] {
  const listed = Array.isArray(method['vars']) ? method['vars'] : [{ name: method['varName'] }];
  return listed.slice(0, MAX_SIGN_IN_FIELDS).flatMap((raw): SignInField[] => {
    const variable = asRecord(raw);
    const name = words(variable?.['name']);
    if (!name || name.length > 256 || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) return [];
    return [{
      name,
      label: firstChars(words(variable?.['label']) ?? name, 200),
      isSecret: variable?.['secret'] !== false,
      ...(variable?.['optional'] === true ? { isOptional: true } : {}),
    }];
  });
}

/** The agent's ways to sign in, those it carries out itself first. */
export function readAcpSignInMethods(raw: unknown): readonly AcpSignInMethod[] {
  const methods = (Array.isArray(raw) ? raw : []).slice(0, MAX_METHODS).flatMap((entry): AcpSignInMethod[] => {
    const method = asRecord(entry);
    const id = words(method?.['id']);
    if (!method || !id || id.length > 128) return [];
    const description = firstChars(words(method['description']) ?? '', 500);
    const shown = { id, label: firstChars(words(method['name']) ?? id, 200), ...(description ? { description } : {}) };
    switch (method['type'] ?? 'agent') {
      case 'agent':
        return [{ ...shown, type: 'agent' }];
      case 'terminal':
        return [{ ...shown, type: 'terminal', args: texts(method['args']), env: textValues(method['env']) }];
      case 'env_var': {
        const fields = readFields(method);
        return fields.length > 0 ? [{ ...shown, type: 'env_var', fields }] : [];
      }
      default:
        return [];
    }
  });
  return [...methods.filter(({ type }) => type === 'agent'), ...methods.filter(({ type }) => type !== 'agent')];
}

function lastWords(printed: string): string {
  return lastChars(printed.split('\n').map((line) => line.trim()).filter(Boolean).slice(-TOLD_LINES).join('\n'), TOLD_CHARS);
}

export class AcpAccounts {
  private readonly records = new Map<string, AgentRecord>();
  /** The agents that are being started for what they say about themselves. */
  private readonly openings = new Map<string, SharedQuestion<AgentRecord>>();
  private readonly signIns = new SignInFlows();

  constructor(private readonly options: AcpAccountsOptions) {
    if (!options.file) return;
    let stored: Readonly<Record<string, unknown>> | null;
    try {
      stored = asRecord(JSON.parse(readFileSync(options.file, 'utf8')));
    } catch {
      return;
    }
    for (const [key, raw] of Object.entries(stored ?? {})) {
      const { program, version, authMethods, canLogOut, hasValuesFor, signIn } = asRecord(raw) ?? {};
      const { setup, isSignedIn } = asRecord(signIn) ?? {};
      this.records.set(key, {
        program: words(program),
        version: words(version),
        authMethods,
        canLogOut: canLogOut === true,
        hasValuesFor: words(hasValuesFor),
        ...(typeof setup === 'string' && typeof isSignedIn === 'boolean' ? { signIn: { setup, isSignedIn } } : {}),
      });
    }
  }

  private key({ acpAgentId = 'default' }: ProgramAccount): string {
    return acpAgentId;
  }

  private secretKey(account: ProgramAccount): string {
    return `acp.agent.${this.key(account)}`;
  }

  private update(account: ProgramAccount, change: Partial<AgentRecord>): void {
    const key = this.key(account);
    this.records.set(key, { ...this.records.get(key), ...change });
    this.save();
  }

  private save(): void {
    if (this.options.file) saveJsonFile(this.options.file, Object.fromEntries(this.records), "what is known of the ACP agents' sign-ins");
  }

  /** The agent with the values the user entered for it, which no other program gets. */
  driver(account: ProgramAccount): AcpAgentDriver {
    const { driverFor } = this.options;
    const plain = driverFor(account, {});
    // The same name can stand for another program by now.
    if (this.records.get(this.key(account))?.hasValuesFor !== digest(plain.command())) return plain;
    return driverFor(account, this.storedValues(account));
  }

  private methodsOf(account: ProgramAccount, about: AgentRecord | undefined): readonly AcpSignInMethod[] {
    const methods = readAcpSignInMethods(about?.authMethods);
    const first = this.options.firstMethod?.(account);
    return [...methods.filter(({ id }) => id === first), ...methods.filter(({ id }) => id !== first)];
  }

  private storedValues(account: ProgramAccount): Record<string, string> {
    try {
      return textValues(JSON.parse(this.options.secrets.get(this.secretKey(account)) ?? '{}'));
    } catch {
      return {};
    }
  }

  private forgetValues(account: ProgramAccount): void {
    this.options.secrets.delete(this.secretKey(account));
    this.update(account, { hasValuesFor: undefined });
  }

  /** What a sign-in that was seen holds for: it no longer counts once one of these is different. */
  private setupOf(driver: AcpAgentDriver): string {
    const env = driver.environment();
    const places = Object.entries(env).filter(([name]) => PLACE_VARIABLES.test(name)).sort();
    return digest(driver.command(), places, Object.entries(driver.ownVariables()).sort());
  }

  /** Whether the agent was signed in when it last showed it, set up as it is now. This starts nothing. */
  seenSignIn(account: ProgramAccount, driver = this.driver(account)): boolean | undefined {
    const seen = this.records.get(this.key(account))?.signIn;
    return seen?.setup === this.setupOf(driver) ? seen.isSignedIn : undefined;
  }

  /** The agent has opened a conversation, or has said that it needs a sign-in for one. */
  noteSignIn(account: ProgramAccount, isSignedIn: boolean): void {
    const setup = this.setupOf(this.driver(account));
    const known = this.records.get(this.key(account))?.signIn;
    if (known?.setup !== setup || known.isSignedIn !== isSignedIn) this.update(account, { signIn: { setup, isSignedIn } });
  }

  /** What the agent answered when a conversation began: another version can have other ways to sign in. */
  noteOpening(account: ProgramAccount, answer: Readonly<Record<string, unknown>>): void {
    const version = words(asRecord(answer['agentInfo'])?.['version']);
    const known = this.records.get(this.key(account));
    if (known?.program && version && known.version !== version) this.update(account, { program: undefined });
  }

  /** Starts the agent for its ways to sign in, unless they are known of this program already. */
  private async about(account: ProgramAccount, driver: AcpAgentDriver, signal?: AbortSignal): Promise<AgentRecord> {
    const key = this.key(account);
    const program = digest(driver.command(), await programIdentity(driver.program()));
    const known = this.records.get(key);
    if (known?.program === program) return known;
    const asked = `${key} ${program}`;
    const opening = this.openings.get(asked) ?? new SharedQuestion(async (stopped) => this.shortly(driver, async (run) => {
      const answer = await orAborted(run.open(), stopped);
      const auth = asRecord(asRecord(answer['agentCapabilities'])?.['auth']);
      this.update(account, {
        program,
        version: words(asRecord(answer['agentInfo'])?.['version']),
        authMethods: Array.isArray(answer['authMethods']) ? answer['authMethods'].slice(0, MAX_METHODS) : [],
        canLogOut: Boolean(auth?.['logout']),
      });
      return this.records.get(key) ?? {};
    }).finally(() => this.openings.delete(asked)));
    this.openings.set(asked, opening);
    return opening.answered(signal);
  }

  private async shortly<T>(
    driver: AcpAgentDriver,
    work: (run: AcpShortRun) => Promise<T>,
    onRequest?: ConstructorParameters<typeof AcpShortRun>[2],
  ): Promise<T> {
    const run = new AcpShortRun(driver.startProgram(), driver.displayName, onRequest);
    try {
      return await work(run);
    } finally {
      await run.end();
    }
  }

  async authStatus(account: ProgramAccount & ProgramQuestion): Promise<DriverAuthStatus> {
    const driver = this.driver(account);
    const name = driver.displayName;
    let about: AgentRecord;
    try {
      about = await this.about(account, driver, account.signal);
    } catch (err) {
      return {
        driverId: 'acp',
        loggedIn: false,
        supported: false,
        isUnknown: true,
        canSignOut: false,
        detail: `${name} did not start: ${sanitizeDriverErrorText(err)}`,
      };
    }
    const seen = this.seenSignIn(account, driver);
    const values = Object.keys(driver.ownVariables());
    const canSignOut = seen !== false && (about.canLogOut === true || values.length > 0);
    const hasMethods = readAcpSignInMethods(about.authMethods).length > 0;
    return {
      driverId: 'acp',
      loggedIn: seen === true,
      supported: true,
      isUnknown: seen === undefined,
      canSignOut,
      ...(seen === undefined ? { detail: `Not known until a conversation with ${name} has begun` } : {}),
      ...(seen && values.length > 0 ? { detail: `with ${values.join(', ')}` } : {}),
      ...(!hasMethods ? { help: `${name} names no way to sign in from here. If it needs a sign-in, do that with it in a terminal.` }
        : seen && !canSignOut ? { help: `Sign out with ${name} itself, in a terminal.` } : {}),
    };
  }

  async signInMethods(account: ProgramAccount): Promise<readonly SignInMethod[]> {
    const about = await this.about(account, this.driver(account)).catch(() => undefined);
    return this.methodsOf(account, about).map(({ id, label, description, type }) => ({
      id,
      label,
      ...(description ? { description } : {}),
      ...(type === 'terminal' ? { isInTerminal: true } : {}),
    }));
  }

  async start(options: DriverSignInOptions): Promise<DriverAuthFlowSnapshot> {
    const driver = this.driver(options);
    const methods = this.methodsOf(options, await this.about(options, driver));
    const method = options.method ? methods.find(({ id }) => id === options.method) : methods[0];
    if (!method) {
      throw new Error(options.method
        ? `${driver.displayName} has no sign-in "${options.method}".`
        : `${driver.displayName} names no way to sign in.`);
    }
    return this.signIns.start(method.id, `Starting ${driver.displayName}…`, this.signIn(driver, method, options));
  }

  private signIn(driver: AcpAgentDriver, method: AcpSignInMethod, options: DriverSignInOptions): SignInRun {
    return async (stage) => {
      await orAborted(Promise.resolve(options.stopSessions?.()), stage.signal);
      if (method.type === 'env_var') await this.takeValues(driver, method.fields, stage, options);
      else {
        // With the values of an earlier sign-in the agent would stay with that account.
        const plain = this.options.driverFor(options, {});
        if (method.type === 'agent') await this.signInItself(plain, method.id, stage, options.remote === true);
        else await this.signInInTerminal(plain, method, stage, options);
        stage.checking(`${driver.displayName} opens a conversation to see whether the sign-in worked…`);
        await this.check(plain, stage.signal);
        this.forgetValues(options);
      }
      this.noteSignIn(options, true);
      this.options.onChanged({ acpAgentId: options.acpAgentId });
    };
  }

  private async check(driver: AcpAgentDriver, signal: AbortSignal): Promise<void> {
    await orAborted(driver.openConversation(signal), signal).catch((err: unknown) => {
      signal.throwIfAborted();
      throw err instanceof ProgramSignInNeededError
        ? new Error(`${driver.displayName} says that it is still not signed in.`)
        : new Error(`${driver.displayName} opened no conversation after the sign-in: ${sanitizeDriverErrorText(err)}`);
    });
  }

  /** The agent usually opens the browser of its own machine; it can also ask for a page to be opened. */
  private async signInItself(driver: AcpAgentDriver, methodId: string, stage: SignInStage, isRemote: boolean): Promise<void> {
    const name = driver.displayName;
    const stuck = Promise.withResolvers<never>();
    stuck.promise.catch(() => {});
    const showPage = async (params: Readonly<Record<string, unknown>>): Promise<Readonly<Record<string, unknown>>> => {
      const url = String(params['url']);
      stage.show({ kind: 'page', url, needsConsent: true }, words(params['message']) ?? `${name} asks to open this page.`);
      const agrees = await stage.answer((answer: SignInAnswer) => {
        if (answer.kind !== 'consent') throw new Error('Say whether the page may be opened.');
        return answer.agrees;
      });
      if (agrees) stage.show({ kind: 'page', url }, 'Finish the sign-in on the page. The rest happens by itself.');
      else stage.checking(`${name} was told that the page is not opened…`);
      return { action: agrees ? 'accept' : 'decline' };
    };
    await this.shortly(driver, async (run) => {
      await orAborted(run.open(), stage.signal);
      stage.checking(isRemote
        ? `${name} may open its sign-in page on the computer GoodVibes runs on. Finish it there.`
        : `${name} opens its sign-in page in the browser. Finish it there.`);
      await orAborted(Promise.race([run.request('authenticate', { methodId }), stuck.promise]), stage.signal);
    }, async (method, params) => {
      if (method !== 'elicitation/create') return undefined;
      if (params['mode'] !== 'url') return { action: 'decline' };
      return showPage(params).catch((err: unknown) => {
        stuck.reject(err);
        return { action: 'cancel' };
      });
    });
  }

  private async signInInTerminal(
    driver: AcpAgentDriver,
    method: AcpSignInMethod & { readonly type: 'terminal' },
    stage: SignInStage,
    { openTerminal }: DriverSignInOptions,
  ): Promise<void> {
    if (!openTerminal) throw new Error(`${driver.displayName} signs in in a terminal, and none can be opened here.`);
    const [, ...args] = driver.command();
    const terminal = openTerminal({
      argv: [driver.program(), ...args, ...method.args],
      env: { ...driver.environment(), ...method.env },
      cwd: resolveSafeProbeCwd(),
    });
    const typeAnswers = async (): Promise<never> => {
      for (;;) {
        await stage.answer((answer) => {
          if (answer.kind !== 'text') throw new Error(`Type an answer for ${driver.displayName}.`);
          if (answer.text.length > MAX_TERMINAL_LINE_CHARS) throw new Error('That is too long for one line of a terminal.');
          terminal.write(`${answer.text}\r`);
        });
      }
    };
    try {
      stage.show({ kind: 'terminal', ptyId: terminal.ptyId }, `Answer ${driver.displayName} in its terminal.`);
      const exitCode = await orAborted(Promise.race([terminal.exited, typeAnswers()]), stage.signal);
      if (exitCode !== 0) throw new Error(lastWords(terminal.printed()) || `${driver.displayName} ended with exit code ${exitCode}.`);
    } finally {
      await terminal.close();
    }
  }

  private async takeValues(
    driver: AcpAgentDriver,
    fields: readonly SignInField[],
    stage: SignInStage,
    account: ProgramAccount,
  ): Promise<void> {
    const name = driver.displayName;
    const stored = driver.ownVariables();
    stage.show({
      kind: 'form',
      fields: fields.map((field) => (stored[field.name] ? { ...field, isStored: true } : field)),
    }, `GoodVibes stores this encrypted and gives it to ${name} only.`);
    const values = await stage.answer(async (answer) => {
      const typed = answer.kind === 'form' ? answer.values : {};
      const entered = { ...stored };
      for (const field of fields) {
        const value = typed[field.name]?.trim();
        if (value) entered[field.name] = value;
        else if (!stored[field.name] && !field.isOptional) throw new Error(`Enter ${field.label}.`);
      }
      await this.check(this.options.driverFor(account, entered), stage.signal);
      return entered;
    });
    this.options.secrets.set(`acp.agent.${this.key(account)}`, JSON.stringify(values), 'daemon-needed');
    this.update(account, { hasValuesFor: digest(driver.command()) });
  }

  getFlow(flowId: string): DriverAuthFlowSnapshot | undefined {
    return this.signIns.get(flowId);
  }

  answer(flowId: string, answer: SignInAnswer): Promise<DriverAuthFlowSnapshot> {
    return this.signIns.answer(flowId, answer);
  }

  cancel(flowId: string): Promise<boolean> {
    return this.signIns.cancel(flowId);
  }

  async signOut(account: ProgramAccount & Pick<DriverSignInOptions, 'stopSessions'>): Promise<{ readonly ok: boolean; readonly detail?: string | undefined }> {
    await account.stopSessions?.();
    const driver = this.driver(account);
    const limit = new AbortController();
    const timer = setTimeout(() => limit.abort(), SIGN_OUT_LIMIT_MS);
    try {
      if ((await this.about(account, driver, limit.signal)).canLogOut) {
        await this.shortly(driver, async (run) => {
          await orAborted(run.open(), limit.signal);
          await orAborted(run.request('logout', {}), limit.signal);
        });
      }
    } catch (err) {
      return {
        ok: false,
        detail: limit.signal.aborted
          ? `${driver.displayName} did not finish signing out within ${SIGN_OUT_LIMIT_MS / 60_000} minutes.`
          : sanitizeDriverErrorText(err),
      };
    } finally {
      clearTimeout(timer);
    }
    this.forgetValues(account);
    this.noteSignIn(account, false);
    return { ok: true };
  }

  /** Whether something that was entered in a sign-in is kept for the agent. */
  hasValues(account: ProgramAccount): boolean {
    return Object.keys(this.storedValues(account)).length > 0;
  }

  /** The agent was removed from GoodVibes: what was entered for it goes too. */
  remove(account: ProgramAccount): void {
    this.options.secrets.delete(this.secretKey(account));
    if (this.records.delete(this.key(account))) this.save();
  }

  dispose(): void {
    for (const opening of this.openings.values()) opening.stop();
    void this.signIns.dispose();
  }
}
