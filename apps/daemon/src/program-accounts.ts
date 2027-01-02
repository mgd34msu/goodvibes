/**
 * The account of each outside program: what the user set for it, kept in the database, and its secrets,
 * kept in the encrypted store. A program for which nothing was changed has no row.
 */
import { createHash } from 'node:crypto';
import { existsSync, realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  accountFields,
  accountNameProblem,
  ADDRESS_FIELD,
  ARGUMENTS_FIELD,
  COMPACT_FIELD,
  DRIVER_IDS,
  fieldProblem,
  holdOfKeys,
  HOME_FIELD,
  isAccountOn,
  keyHoldReason,
  MAX_ACCOUNT_VALUE_CHARS,
  MAX_ACCOUNT_VARIABLES,
  MAX_OWN_MODELS,
  modelSettingKey,
  PATH_FIELD,
  PROGRAM_NAMES,
  programKey,
  sameProgram,
  shownFields,
  splitArguments,
  unrefTimer,
  variableNameProblem,
  type AccountChange,
  type AccountModels,
  type AccountVariable,
  type DriverId,
  type KeyHold,
  type ProgramAccountSettings,
  type ProgramRef,
  type VariableChange,
} from '@goodvibes/contracts';
import { claudeCompaction, claudeConfigDir } from '@goodvibes/driver-claude-code';
import { accountEnv, AccountUnavailableError, codexHomeDir, expandHome, type AccountStart } from '@goodvibes/driver-core';
import type { EventSink } from '@goodvibes/kernel';
import type { EncryptedSecretsStore } from '@goodvibes/secrets';
import { saveWithKeys } from './transactional-key-save.ts';

/** A password manager that is unlocked answers before this, and nothing needs to be said about waiting for it. */
const SAID_AFTER_MS = 2_000;

export interface StoredAccount {
  readonly name?: string | undefined;
  readonly isOff?: boolean | undefined;
  readonly projects?: Readonly<Record<string, boolean>> | undefined;
  readonly fields?: Readonly<Record<string, string>> | undefined;
  readonly variables?: readonly StoredVariable[] | undefined;
  /** The secret fields with a value in the encrypted store, and when it was put there. */
  readonly storedFields?: Readonly<Record<string, number>> | undefined;
  readonly models?: AccountModels | undefined;
  /** What a setting named the account up to 4.3. Antigravity goes on in the profile of that name. */
  readonly profile?: string | undefined;
}

interface StoredVariable extends AccountVariable {
  readonly storedAt?: number | undefined;
}

interface AccountSecret {
  readonly kind: 'field' | 'variable';
  /** The field or the variable. */
  readonly of: string;
}

type SecretChange = AccountSecret & { readonly value: string | undefined };

export interface ProgramAccountsDeps {
  readonly sink: EventSink;
  readonly secrets: EncryptedSecretsStore;
  /** The outside programs there are, without ACP. */
  readonly programs: () => readonly DriverId[];
  /** The ACP agents there are. */
  readonly agents: () => readonly { readonly id: string; readonly displayName: string }[];
  /** Conversations in which the program is replying. */
  readonly running: (program: ProgramRef) => number;
  /** The user changed something that every client shows. */
  readonly changed: () => void;
  /** The program has to start anew for a change to count. */
  readonly setAnew: (program: ProgramRef) => void;
  /** Turned off: its conversations stop. */
  readonly stop: (program: ProgramRef) => Promise<void>;
}

export class ProgramAccounts {
  private readonly rows = new Map<string, { readonly program: ProgramRef; readonly stored: StoredAccount }>();
  private lastChange: Promise<void> = Promise.resolve();
  /** What references into a password manager led to when they were last read. What runs goes on with it. */
  private readonly resolved = new Map<string, string>();
  /** Those that led to nothing, and why. */
  private readonly unread = new Map<string, KeyHold>();
  private lateLook: ReturnType<typeof setTimeout> | undefined;
  private readonly revisions = new Map<string, number>();

  constructor(private readonly deps: ProgramAccountsDeps) {
    const rows = deps.sink.db
      .query<{ driver_id: string; acp_agent_id: string; account_json: string }, []>(
        'SELECT driver_id, acp_agent_id, account_json FROM daemon_program_accounts',
      )
      .all();
    for (const row of rows) {
      const driverId = DRIVER_IDS.find((id) => id === row.driver_id);
      // Of a program this version does not know: the row stays for the version that does.
      if (!driverId) continue;
      const program = asRef({ driverId, acpAgentId: row.acp_agent_id });
      try {
        this.rows.set(keyOf(program), { program, stored: JSON.parse(row.account_json) as StoredAccount });
      } catch {
        console.warn(`[goodvibes-daemon] The settings of ${driverId} cannot be read and are left out.`);
      }
    }
  }

  // --- What there is ---------------------------------------------------------------------------------

  list(): readonly ProgramAccountSettings[] {
    return this.programs().map((program) => this.view(program));
  }

  private programs(): readonly ProgramRef[] {
    return [
      ...this.deps.programs().map((driverId) => ({ driverId })),
      ...this.deps.agents().map(({ id }) => ({ driverId: 'acp' as const, acpAgentId: id })),
    ];
  }

  private isThere(program: ProgramRef): boolean {
    return this.programs().some((known) => sameProgram(known, program));
  }

  private stored(program: ProgramRef): StoredAccount {
    return this.rows.get(keyOf(program))?.stored ?? {};
  }

  private programName({ driverId, acpAgentId }: ProgramRef): string {
    if (driverId !== 'acp' || !acpAgentId) return PROGRAM_NAMES[driverId];
    return this.deps.agents().find(({ id }) => id === acpAgentId)?.displayName ?? acpAgentId;
  }

  private nameOf(program: ProgramRef): string {
    return this.stored(program).name ?? this.programName(program);
  }

  accountName(program: ProgramRef): string | undefined {
    return this.isThere(program) ? this.nameOf(program) : undefined;
  }

  isOn(program: ProgramRef): boolean {
    return this.stored(program).isOff !== true;
  }

  /** Whether the user has set anything for it. */
  hasSettings(program: ProgramRef): boolean {
    const { name, isOff, projects = {}, fields = {}, storedFields = {}, variables = [], models = {} } = this.stored(program);
    return name !== undefined || isOff === true
      || [projects, fields, storedFields, variables, models].some((part) => Object.keys(part).length > 0);
  }

  private view(program: ProgramRef): ProgramAccountSettings {
    const { isOff, projects, fields, variables, storedFields, models } = this.stored(program);
    const { problem } = this.readNow(program);
    const revision = this.revisions.get(keyOf(program));
    return {
      ...program,
      name: this.nameOf(program),
      isOn: isOff !== true,
      ...(projects && Object.keys(projects).length > 0 ? { projects } : {}),
      fields: fields ?? {},
      storedFields: Object.keys(storedFields ?? {}),
      variables: (variables ?? []).map(({ name, isSecret, value, isStored }) => ({
        name,
        isSecret,
        ...(value === undefined ? {} : { value }),
        ...(isStored ? { isStored } : {}),
      })),
      models: models ?? {},
      ...(problem ? { problem } : {}),
      ...(this.references(program).some((reference) => this.unread.get(reference)?.why === 'not-given') ? { canReadAgain: true } : {}),
      running: this.deps.running(program),
      ...(revision === undefined ? {} : { revision }),
    };
  }

  /** Counts on from the time, so that none from before a restart comes again. */
  private noteChange(program: ProgramRef): void {
    this.revisions.set(keyOf(program), (this.revisions.get(keyOf(program)) ?? Date.now()) + 1);
  }

  // --- How a program is started ----------------------------------------------------------------------

  /** For the drivers. Reads references into a password manager again. */
  async start(program: ProgramRef): Promise<AccountStart | undefined> {
    if (!this.rows.has(keyOf(program))) return undefined;
    const problem = await this.problem(program);
    if (problem) throw new AccountUnavailableError(problem);
    return this.readNow(program).start;
  }

  /** The same from what is known now, for a look that starts nothing. */
  startNow(program: ProgramRef): AccountStart | undefined {
    return this.readNow(program).start;
  }

  /**
   * Takes over what is known by now of all references into a password manager, without waiting for that one: it can want
   * to be unlocked first. `again`: those it did not give are asked for once more, and the clients are told what came of it.
   */
  lookAtReferences(again = false): void {
    const references = [...new Set([...this.rows.values()].flatMap(({ program }) => this.references(program)))];
    if (this.look(references) && !this.lateLook) {
      this.lateLook = setTimeout(() => {
        this.lateLook = undefined;
        this.look(references, true);
      }, SAID_AFTER_MS);
      unrefTimer(this.lateLook);
    }
    if (!again) return;
    for (const reference of references) {
      if (this.unread.get(reference)?.why === 'not-given') void this.askFor(reference, true).then(() => this.look([reference]));
    }
  }

  /**
   * The clients are told when something else is to be said now of the accounts that have one of them. Returns whether the
   * answer to one is still to come, which is only said once it takes long.
   */
  private look(references: readonly string[], isLate = false): boolean {
    let isOther = false;
    let isOpen = false;
    for (const reference of references) {
      const key = this.deps.secrets.outsideKey(reference, {});
      const before = this.unread.get(reference);
      if (key?.value) {
        this.resolved.set(reference, key.value);
        isOther = this.unread.delete(reference) || isOther;
        continue;
      }
      const now = holdOfKeys([key]) ?? { why: 'not-given', by: 'The password manager', problem: 'Unlock it, then read again.' };
      if (now.why === 'awaited' && !before && !isLate) {
        isOpen = true;
        continue;
      }
      this.unread.set(reference, now);
      isOther ||= before === undefined || keyHoldReason(before) !== keyHoldReason(now);
    }
    if (isOther) this.deps.changed();
    return isOpen;
  }

  private async askFor(reference: string, bypassCache = false): Promise<void> {
    await this.deps.secrets.resolveRefAsync(reference, {}, { bypassCache }).catch(() => undefined);
  }

  private references(program: ProgramRef): readonly string[] {
    const { fields, variables } = this.stored(program);
    const secretFields = accountFields(program.driverId).filter(({ kind }) => kind === 'secret').map(({ id }) => fields?.[id]);
    return [...secretFields, ...(variables ?? []).map(({ value }) => value)]
      .filter((value): value is string => value !== undefined && this.isReference(value));
  }

  /** Waits for the password manager. When that takes long, the clients say meanwhile what is waited for. */
  private async readReferencesOf(program: ProgramRef): Promise<void> {
    const references = this.references(program);
    if (references.length === 0) return;
    const late = setTimeout(() => this.look(references, true), SAID_AFTER_MS);
    unrefTimer(late);
    await Promise.all(references.map((reference) => this.askFor(reference)));
    clearTimeout(late);
    this.look(references);
  }

  private unreadable(name: string, reference: string | undefined): string {
    if (reference === undefined) return `The stored value of ${name} cannot be read. Type it again.`;
    const hold = this.unread.get(reference);
    const reason = hold && keyHoldReason(hold);
    return hold?.why === 'awaited' && reason ? reason : [`${name} cannot be read from the password manager.`, reason].filter(Boolean).join(' ');
  }

  private isReference(value: string): boolean {
    const scheme = /^([a-z][a-z0-9+.-]*):\/\//i.exec(value.trim())?.[1]?.toLowerCase();
    return scheme !== undefined && (scheme === 'op' || this.deps.secrets.hasExternalRefResolver(scheme));
  }

  private readNow(program: ProgramRef): { readonly start?: AccountStart | undefined; readonly problem?: string | undefined } {
    if (!this.rows.has(keyOf(program))) return {};
    const { driverId } = program;
    const stored = this.stored(program);
    const { fields = {}, storedFields = {}, variables = [], profile } = stored;
    let problem: string | undefined;
    const secret = (kind: AccountSecret['kind'], of: string): string | undefined => this.secret(accountSecretName(program, kind, of));
    const values: Record<string, string> = {};
    for (const field of shownFields(driverId, fields)) {
      const text = fields[field.id];
      if (field.kind === 'secret') {
        if (!text && storedFields[field.id] === undefined) continue;
        const value = text ? this.resolved.get(text) : secret('field', field.id);
        if (value) values[field.id] = value;
        if (text ? this.unread.has(text) : !value) problem ??= this.unreadable(field.label, text);
      } else if (text?.trim()) {
        const wrong = fieldProblem(driverId, field, text, true);
        if (wrong) problem ??= `${field.label}: ${wrong}`;
        else values[field.id] = text;
      }
    }
    const env: Record<string, string | undefined> = {};
    for (const { name, value, isStored } of variables) {
      const isReference = value !== undefined && this.isReference(value);
      const read = isStored ? secret('variable', name) : isReference ? this.resolved.get(value) : value;
      env[name] = read || undefined;
      if (isReference ? this.unread.has(value) : !read) problem ??= this.unreadable(name, value);
    }
    const { [PATH_FIELD]: typedPath, [ARGUMENTS_FIELD]: typedArguments, ...own } = values;
    const path = typedPath === undefined ? undefined : expandHome(typedPath.trim());
    if (path !== undefined && !existsSync(path)) problem ??= `There is no program at ${path}.`;
    const args = typedArguments === undefined ? undefined
      : driverId === 'acp' ? typedArguments.split(/\r?\n/).filter((line) => line !== '')
        : splitArguments(typedArguments).arguments;
    const start = {
      ...(path === undefined ? {} : { path }),
      ...(args === undefined ? {} : { arguments: args }),
      variables: env,
      fields: own,
      ...(own[HOME_FIELD] === undefined ? {} : { folder: this.folder(program, env) }),
      ...(profile === undefined ? {} : { profile }),
    };
    const isPlain = path === undefined && args === undefined && variables.length === 0 && profile === undefined && Object.keys(own).length === 0;
    const fingerprint = createHash('sha256').update(JSON.stringify([start, Object.keys(env)])).digest('hex');
    return { ...(isPlain ? {} : { start: { ...start, fingerprint } }), ...(problem ? { problem } : {}) };
  }

  /** Where Codex or Claude Code keeps its sign-in and conversations. The others have no field for that. */
  private folder(program: ProgramRef, known?: Readonly<Record<string, string | undefined>>): string | undefined {
    const { driverId } = program;
    if (driverId !== 'codex' && driverId !== 'claude-code') return undefined;
    const { fields, variables = [] } = this.stored(program);
    const typed = fields?.[HOME_FIELD]?.trim();
    if (typed) return resolve(expandHome(typed));
    const env = accountEnv(process.env, known ?? Object.fromEntries(variables.map(({ name, value }) => [name, value])));
    return driverId === 'codex' ? resolve(codexHomeDir(env)) : claudeConfigDir(env, process.cwd());
  }

  /** Where the program keeps its conversations now, with links resolved: it only goes on with those from the same place. */
  conversationPlace(program: ProgramRef): string {
    const folder = this.folder(program);
    const { fields, profile = 'default' } = this.stored(program);
    // Conversations are stored with this, also those of versions in which a program could have more accounts.
    if (folder === undefined) return `${profile} ${serverOf(fields?.[ADDRESS_FIELD])}`;
    try {
      return realpathSync(folder);
    } catch {
      return resolve(folder);
    }
  }

  /** Whether such a place was in a server the user runs. What a conversation has started there goes on without GoodVibes. */
  isInOwnServer(program: ProgramRef, place: string | undefined): boolean {
    return place !== undefined && this.folder(program) === undefined && URL.canParse(place.slice(place.lastIndexOf(' ') + 1));
  }

  /** What keeps a program from working, with references into a password manager read again. */
  async problem(program: ProgramRef): Promise<string | undefined> {
    await this.readReferencesOf(program);
    const { problem } = this.readNow(program);
    return problem && `${this.nameOf(program)} cannot be used. ${problem}`;
  }

  /** Why no message can go to a program, by what the user has set. */
  refusal(program: ProgramRef, projectId: string | undefined): string | undefined {
    if (!this.isThere(program)) return undefined;
    const { isOff, projects } = this.stored(program);
    if (isOff) return `${this.nameOf(program)} is off.`;
    if (!isAccountOn({ isOn: true, projects }, projectId)) return `${this.nameOf(program)} is off in this project.`;
    return undefined;
  }

  /** At how many tokens Claude Code shortens a conversation as everything is set now. */
  shortening(): number | 'off' | undefined {
    const program = { driverId: 'claude-code' } as const;
    if (!this.isThere(program)) return undefined;
    const start = this.readNow(program).start;
    const env = { ...accountEnv(process.env, start?.variables ?? {}), CLAUDE_CONFIG_DIR: this.folder(program) };
    const model = this.deps.sink.getSetting<unknown>(modelSettingKey('claude-code'), undefined);
    const typed = start?.fields[COMPACT_FIELD];
    return claudeCompaction(env, typed === undefined ? undefined : Number(typed), typeof model === 'string' ? model : undefined);
  }

  models(program: ProgramRef): AccountModels {
    return this.stored(program).models ?? {};
  }

  // --- Changing it -----------------------------------------------------------------------------------

  async change(asked: ProgramRef, change: AccountChange): Promise<ProgramAccountSettings> {
    const program = asRef(asked);
    if (!this.isThere(program)) throw new Error('There is no such program.');
    await this.inTurn(async () => {
      const before = this.readNow(program).start?.fingerprint;
      await this.write(program, change);
      if (this.readNow(program).start?.fingerprint !== before) this.deps.setAnew(program);
    });
    // Which models are shown says nothing of the account.
    if (!change.models) this.noteChange(program);
    this.deps.changed();
    if (change.isOn === false) await this.deps.stop(program);
    return this.view(program);
  }

  /** Everything the user set for the program goes, with its stored secrets. Its sign-in and conversations stay where they are. */
  reset(asked: ProgramRef): Promise<void> {
    const program = asRef(asked);
    return this.inTurn(async () => {
      if (!this.rows.has(keyOf(program))) return;
      const { profile } = this.stored(program);
      await this.forget(program, profile === undefined ? undefined : { profile });
      this.deps.setAnew(program);
      this.noteChange(program);
      this.deps.changed();
    });
  }

  /** An ACP agent was removed: what is kept for it goes with it. */
  forgetAgent(acpAgentId: string): Promise<void> {
    return this.inTurn(async () => {
      await this.forget({ driverId: 'acp', acpAgentId });
      this.deps.changed();
    });
  }

  /** An ACP agent was added, or got another name. */
  agentsAdded(): void {
    this.deps.changed();
  }

  /** Each change goes by what the one before it has left. */
  private inTurn(job: () => Promise<void>): Promise<void> {
    const done = this.lastChange.then(job);
    this.lastChange = done.catch(() => {});
    return done;
  }

  private forget(program: ProgramRef, left?: StoredAccount): Promise<void> {
    return this.save(program, left, secretsIn(this.stored(program)).map((secret) => ({ ...secret, value: undefined })));
  }

  private async write(program: ProgramRef, change: AccountChange): Promise<void> {
    const before = this.stored(program);
    const secrets: SecretChange[] = [];
    const { name, isOn, project, models } = change;
    if (name !== undefined) refuse(accountNameProblem(name));
    if (models) refuse(modelsProblem(models));
    const projects = { ...before.projects };
    if (project) {
      if (project.isOn === null) delete projects[project.id];
      else projects[project.id] = project.isOn;
    }
    await this.save(program, {
      ...before,
      ...(name === undefined ? {} : { name: name.trim() === this.programName(program) ? undefined : name.trim() }),
      ...(isOn === undefined ? {} : { isOff: isOn ? undefined : true }),
      ...(project ? { projects } : {}),
      ...(models ? { models: { ...before.models, ...models } } : {}),
      ...(change.fields ? this.withFields(program, before, change.fields, secrets) : {}),
      ...(change.variables ? { variables: this.withVariables(before.variables ?? [], change.variables, secrets) } : {}),
    }, secrets);
  }

  private withFields(
    program: ProgramRef,
    before: StoredAccount,
    changed: Readonly<Record<string, string | null>>,
    secrets: SecretChange[],
  ): Pick<StoredAccount, 'fields' | 'storedFields'> {
    const { driverId } = program;
    const fields: Record<string, string> = { ...before.fields };
    const storedFields: Record<string, number> = { ...before.storedFields };
    const known = accountFields(driverId);
    for (const [id, value] of Object.entries(changed)) {
      const field = known.find((candidate) => candidate.id === id);
      if (!field) throw new Error(`${PROGRAM_NAMES[driverId]} has no field "${id}".`);
      if (value) {
        const wrong = fieldProblem(driverId, field, value);
        if (wrong) throw new Error(`${field.label}: ${wrong}`);
      }
      delete fields[id];
      if (storedFields[id] !== undefined) secrets.push({ kind: 'field', of: id, value: undefined });
      delete storedFields[id];
      if (!value?.trim()) continue;
      if (field.kind === 'secret' && !this.isReference(value)) {
        secrets.push({ kind: 'field', of: id, value: value.trim() });
        storedFields[id] = Date.now();
      } else {
        fields[id] = value;
      }
    }
    return { fields, storedFields };
  }

  private withVariables(
    before: readonly StoredVariable[],
    changes: readonly VariableChange[],
    secrets: SecretChange[],
  ): readonly StoredVariable[] {
    const all = new Map(before.map((variable) => [variable.name, variable]));
    for (const { name, value, isSecret: asked } of changes) {
      refuse(variableNameProblem(name));
      const known = all.get(name);
      const isSecret = asked ?? known?.isSecret ?? true;
      if (value === undefined && !known) throw new Error(`${name} has no value.`);
      if (value === undefined && known?.isStored && !isSecret) throw new Error(`Type the value of ${name} again to show it from now on.`);
      if (value !== undefined && value !== null && value.length > MAX_ACCOUNT_VALUE_CHARS) throw new Error(`The value of ${name} is too long.`);
      if (value === undefined && known?.isStored) continue;
      if (known?.isStored) secrets.push({ kind: 'variable', of: name, value: undefined });
      const next = value === undefined ? known?.value : value;
      if (!next) {
        all.delete(name);
      } else if (isSecret && !this.isReference(next)) {
        secrets.push({ kind: 'variable', of: name, value: next });
        all.set(name, { name, isSecret, isStored: true, storedAt: Date.now() });
      } else {
        all.set(name, { name, isSecret, value: next });
      }
    }
    if (all.size > MAX_ACCOUNT_VARIABLES) throw new Error(`An account can have ${MAX_ACCOUNT_VARIABLES} variables.`);
    return [...all.values()];
  }

  private secret(name: string): string | undefined {
    return this.deps.secrets.get(`drivers.account.${name}`);
  }

  /** What this account was called in the version before, while that can come back: it looks for the secrets under that name. */
  private formerIds({ driverId, acpAgentId = '' }: ProgramRef): readonly string[] {
    return this.deps.sink.db
      .query<{ account_id: string }, [string, string]>(`SELECT account_id FROM daemon_former_accounts
        WHERE driver_id = ? AND acp_agent_id = ? AND json_valid(account_json) AND json_extract(account_json, '$.profile') IS NOT NULL`)
      .all(driverId, acpAgentId)
      .map(({ account_id: id }) => id);
  }

  /** The secrets and the row change together or not at all. */
  private async save(program: ProgramRef, stored: StoredAccount | undefined, changes: readonly SecretChange[]): Promise<void> {
    const { secrets, sink } = this.deps;
    const formerIds = changes.length > 0 ? this.formerIds(program) : [];
    const secretChanges = Object.fromEntries(changes.flatMap(({ kind, of, value }) =>
      [undefined, ...formerIds].map((id) => [`drivers.account.${accountSecretName(program, kind, of, id)}`, value || null])));
    const { driverId, acpAgentId = '' } = program;
    await saveWithKeys(sink.db, secrets, secretChanges, () => {
      if (stored) {
        sink.db.query(
          `INSERT INTO daemon_program_accounts (driver_id, acp_agent_id, account_json) VALUES (?, ?, ?)
           ON CONFLICT (driver_id, acp_agent_id) DO UPDATE SET account_json = excluded.account_json`,
        ).run(driverId, acpAgentId, JSON.stringify(stored));
      } else {
        sink.db.query('DELETE FROM daemon_program_accounts WHERE driver_id = ? AND acp_agent_id = ?').run(driverId, acpAgentId);
      }
    });
    if (stored) this.rows.set(keyOf(program), { program, stored });
    else this.rows.delete(keyOf(program));
  }
}

function keyOf({ driverId, acpAgentId }: ProgramRef): string {
  return programKey(driverId, acpAgentId);
}

/** Without an agent where the program is none, and without anything else a client sent along. */
function asRef({ driverId, acpAgentId }: ProgramRef): ProgramRef {
  return { driverId, ...(driverId === 'acp' && acpAgentId ? { acpAgentId } : {}) };
}

/**
 * What follows `drivers.account.` in the store. A digest where the whole would be longer than the 128
 * characters it takes. Up to 4.4 a program could have more accounts, and the one that is left was `default`.
 */
function accountSecretName({ driverId, acpAgentId }: ProgramRef, kind: 'field' | 'variable', of: string, accountId = 'default'): string {
  const name = `${programKey(driverId, acpAgentId)}.${accountId}.${kind}.${of}`;
  return name.length <= 112 ? name : createHash('sha256').update(name).digest('hex');
}

/** What an account has in the store. */
function secretsIn({ variables = [], storedFields = {} }: StoredAccount): readonly AccountSecret[] {
  return [
    ...variables.filter(({ isStored }) => isStored).map(({ name }) => ({ kind: 'variable' as const, of: name })),
    ...Object.keys(storedFields).map((field) => ({ kind: 'field' as const, of: field })),
  ];
}

/** The names of all secrets stored for an account. */
export function accountSecretNames(program: ProgramRef, stored: StoredAccount, accountId?: string): readonly string[] {
  return secretsIn(stored).map(({ kind, of }) => accountSecretName(program, kind, of, accountId));
}

function refuse(problem: string | undefined): void {
  if (problem) throw new Error(problem);
}

function serverOf(address: string | undefined): string {
  return address && URL.canParse(address) ? new URL(address).origin : '';
}

function modelsProblem({ own = [] }: AccountModels): string | undefined {
  if (own.length > MAX_OWN_MODELS) return `An account can have ${MAX_OWN_MODELS} models of your own.`;
  if (own.some(({ id }) => !id.trim())) return 'A model needs a name.';
  return new Set(own.map(({ id }) => id)).size === own.length ? undefined : 'That model is in the list already.';
}
