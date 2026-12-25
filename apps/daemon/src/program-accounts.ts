/**
 * The accounts of the outside programs: what the user set for each, kept in the database, and their
 * secrets, kept in the encrypted store. A first account that was never changed has no row.
 */
import { createHash, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import {
  accountColorProblem,
  accountFields,
  accountNameProblem,
  accountSettingKey,
  ADDRESS_FIELD,
  ARGUMENTS_FIELD,
  COMPACT_FIELD,
  DRIVER_IDS,
  fieldProblem,
  FIRST_ACCOUNT,
  isAccountOn,
  MAX_ACCOUNT_VALUE_CHARS,
  MAX_ACCOUNT_VARIABLES,
  MAX_OWN_MODELS,
  modelSettingKey,
  optionsSettingKey,
  PASSWORD_FIELD,
  PATH_FIELD,
  PROGRAM_NAMES,
  programKey,
  sameAccount,
  shownFields,
  splitArguments,
  variableNameProblem,
  type AccountChange,
  type AccountModels,
  type AccountRef,
  type AccountVariable,
  type DriverId,
  type ProgramAccountSettings,
  type VariableChange,
} from '@goodvibes/contracts';
import { claudeCompaction } from '@goodvibes/driver-claude-code';
import { accountEnv, AccountUnavailableError, expandHome, type AccountStart, type ProgramAccount } from '@goodvibes/driver-core';
import type { EventSink } from '@goodvibes/kernel';
import type { EncryptedSecretsStore } from '@goodvibes/secrets';
import { accountFolders, conversationPlace, type AccountFolders, type AccountPlace } from './account-folders.ts';
import { programProfileId } from './turn-driver.ts';

interface Stored {
  readonly name?: string | undefined;
  readonly color?: string | undefined;
  readonly isOff?: boolean | undefined;
  readonly projects?: Readonly<Record<string, boolean>> | undefined;
  readonly fields?: Readonly<Record<string, string>> | undefined;
  readonly variables?: readonly StoredVariable[] | undefined;
  /** The secret fields with a value in the encrypted store, and when it was put there. */
  readonly storedFields?: Readonly<Record<string, number>> | undefined;
  readonly models?: AccountModels | undefined;
}

interface StoredVariable extends AccountVariable {
  readonly storedAt?: number | undefined;
}

type SecretChange = { readonly name: string;readonly value: string | undefined };

export interface KnownAccount extends ProgramAccount {
  readonly name: string;
  readonly isOn: boolean;
  /** The server of the user that it runs on. */
  readonly server: string | undefined;
}

export interface ProgramAccountsDeps {
  readonly sink: EventSink;
  readonly secrets: EncryptedSecretsStore;
  readonly dataDir: string;
  /** The outside programs there are, without ACP. */
  readonly programs: () => readonly DriverId[];
  /** The ACP agents there are. */
  readonly agents: () => readonly { readonly id: string; readonly displayName: string }[];
  /** Conversations in which the program of an account is replying. */
  readonly running: (account: AccountRef) => number;
  /** The user changed something that every client shows. */
  readonly changed: () => void;
  /** Its program has to start anew for a change to count. */
  readonly setAnew: (account: AccountRef) => void;
  /** Turned off or removed: its conversations stop. */
  readonly stop: (account: AccountRef) => Promise<void>;
}

export class ProgramAccounts {
  private readonly rows = new Map<string, { readonly ref: AccountRef; readonly stored: Stored }>();
  /** What references into a password manager led to when they were last read. What runs goes on with it. */
  private readonly resolved = new Map<string, string>();
  /** Those that could not be read the last time. */
  private readonly unread = new Set<string>();
  /** What stood in the way when a program was last started for an account. */
  private readonly startWarnings = new Map<string, string>();

  constructor(private readonly deps: ProgramAccountsDeps) {
    const rows = deps.sink.db
      .query<{ driver_id: string; acp_agent_id: string; account_id: string; account_json: string }, []>(
        'SELECT driver_id, acp_agent_id, account_id, account_json FROM daemon_program_accounts ORDER BY created_at, account_id',
      )
      .all();
    for (const row of rows) {
      const driverId = DRIVER_IDS.find((id) => id === row.driver_id);
      // Of a program this version does not know: the row stays for the version that does.
      if (!driverId) continue;
      const ref = { driverId, ...(row.acp_agent_id ? { acpAgentId: row.acp_agent_id } : {}), id: row.account_id };
      try {
        this.rows.set(keyOf(ref), { ref, stored: JSON.parse(row.account_json) as Stored });
      } catch {
        console.warn(`[goodvibes-daemon] The settings of an account of ${driverId} cannot be read and are left out.`);
      }
    }
    this.takeOverNamedAccounts();
  }

  /** Before there was a list of accounts, a setting could name the one of all conversations of a program. */
  private takeOverNamedAccounts(): void {
    const { sink } = this.deps;
    for (const driverId of ['claude-code', 'antigravity'] as const) {
      const own = sink.getSetting<unknown>(`drivers.${driverId}.profileId`, undefined);
      const all = sink.getSetting<unknown>('drivers.profiles', undefined);
      const named = own ?? (all && typeof all === 'object' ? (all as Readonly<Record<string, unknown>>)[driverId] : undefined);
      const id = typeof named === 'string' ? named.trim() : '';
      if (own !== undefined) sink.deleteSetting(`drivers.${driverId}.profileId`);
      if (!id || id === FIRST_ACCOUNT || sink.getSetting<unknown>(accountSettingKey(driverId), undefined) !== undefined) continue;
      const ref = { driverId, id };
      if (!this.rows.has(keyOf(ref))) this.save(ref, {}, []);
      sink.setSetting(accountSettingKey(driverId), id);
      sink.db.query('UPDATE sessions SET account_id = ? WHERE driver_id = ? AND account_id IS NULL').run(id, driverId);
    }
    sink.deleteSetting('drivers.profiles');
  }

  // --- What there is ---------------------------------------------------------------------------------

  /** All accounts, the first one of each program in front of its others. */
  list(): readonly ProgramAccountSettings[] {
    return this.refs().map((ref) => this.view(ref));
  }

  private refs(): readonly AccountRef[] {
    const programs: readonly Omit<AccountRef, 'id'>[] = [
      ...this.deps.programs().map((driverId) => ({ driverId })),
      ...this.deps.agents().map(({ id }) => ({ driverId: 'acp' as const, acpAgentId: id })),
    ];
    return programs.flatMap((program): readonly AccountRef[] => {
      const key = programKey(program.driverId, program.acpAgentId);
      const others = [...this.rows.values()].map(({ ref }) => ref)
        .filter((ref) => programKey(ref.driverId, ref.acpAgentId) === key && ref.id !== FIRST_ACCOUNT);
      return [{ ...program, id: FIRST_ACCOUNT }, ...others];
    });
  }

  /** The accounts of one program, as its driver takes them, the first one in front. */
  of(driverId: DriverId, acpAgentId?: string): readonly KnownAccount[] {
    const key = programKey(driverId, acpAgentId);
    return this.refs().filter((ref) => programKey(ref.driverId, ref.acpAgentId) === key).map((ref) => ({
      acpAgentId,
      profileId: ref.id === FIRST_ACCOUNT ? undefined : ref.id,
      name: this.nameOf(ref),
      isOn: this.stored(ref).isOff !== true,
      server: serverOf(this.stored(ref).fields?.[ADDRESS_FIELD]) || undefined,
    }));
  }

  private stored(ref: AccountRef): Stored {
    return this.rows.get(keyOf(ref))?.stored ?? {};
  }

  private programName({ driverId, acpAgentId }: Omit<AccountRef, 'id'>): string {
    if (driverId !== 'acp' || !acpAgentId) return PROGRAM_NAMES[driverId];
    return this.deps.agents().find(({ id }) => id === acpAgentId)?.displayName ?? acpAgentId;
  }

  private nameOf(ref: AccountRef): string {
    return this.stored(ref).name ?? (ref.id === FIRST_ACCOUNT ? this.programName(ref) : ref.id);
  }

  accountName(driverId: DriverId, account: ProgramAccount): string | undefined {
    const ref = refOf(driverId, account);
    return this.refs().some((known) => sameAccount(known, ref)) ? this.nameOf(ref) : undefined;
  }

  private view(ref: AccountRef): ProgramAccountSettings {
    const { color, isOff, projects, fields, variables, storedFields, models } = this.stored(ref);
    const { problem } = this.readNow(ref);
    const warning = this.warningFor(ref);
    const folders = this.folders(ref);
    const { own } = folders;
    const conversations = conversationPlace(ref.driverId, folders);
    return {
      ...ref,
      name: this.nameOf(ref),
      ...(color ? { color } : {}),
      isOn: isOff !== true,
      ...((programProfileId(this.deps.sink, ref.driverId, ref.acpAgentId) ?? FIRST_ACCOUNT) === ref.id ? { isInUse: true } : {}),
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
      ...(this.references(ref).some((reference) => this.unread.has(reference)) ? { canReadAgain: true } : {}),
      ...(warning ? { warning } : {}),
      ...(own ? { folder: own } : {}),
      ...(conversations ? { conversations } : {}),
      running: this.deps.running(ref),
    };
  }

  /** Another account was picked for new conversations. */
  announce(): void {
    this.deps.changed();
  }

  noteWarnings(ref: AccountRef, warnings: readonly string[]): void {
    const key = keyOf(ref);
    const text = warnings.join(' ');
    if ((this.startWarnings.get(key) ?? '') === text) return;
    if (text) this.startWarnings.set(key, text);
    else this.startWarnings.delete(key);
    this.deps.changed();
  }

  private warningFor(ref: AccountRef): string | undefined {
    const atStart = this.startWarnings.get(keyOf(ref));
    if (atStart) return atStart;
    if (ref.id === FIRST_ACCOUNT) return undefined;
    const program = this.programName(ref);
    if (ref.driverId === 'muse') {
      return this.stored(ref).variables?.some(({ name }) => name === 'META_API_KEY')
        ? undefined
        : `It shares the sign-in of your first ${program}. For another account, add the variable META_API_KEY with its key.`;
    }
    if (ref.driverId === 'opencode') {
      return this.stored(ref).fields?.[ADDRESS_FIELD]
        ? undefined
        : `It uses the providers your first ${program} is signed in to. Variables with other keys go before them.`;
    }
    if (ref.driverId === 'acp') return `It uses the files of ${program}, as your first one does. Variables can give it other keys or folders.`;
    const { own } = this.folders(ref);
    const twin = this.refs().find((other) => other.id !== ref.id && other.driverId === ref.driverId
      && conversationPlace(ref.driverId, { own: this.folders(other).own }) === conversationPlace(ref.driverId, { own }) && own !== undefined);
    return twin && ref.driverId !== 'antigravity'
      ? `It has the same folder as ${this.nameOf(twin)}, so both have one sign-in.`
      : undefined;
  }

  // --- How a program is started ----------------------------------------------------------------------

  /** For the drivers. Reads references into a password manager again. */
  async start(account: ProgramAccount, driverId: DriverId): Promise<AccountStart | undefined> {
    const ref = refOf(driverId, account);
    if (!this.rows.has(keyOf(ref))) return undefined;
    const problem = await this.problem(driverId, account);
    if (problem) throw new AccountUnavailableError(problem);
    return this.readNow(ref).start;
  }

  /** The same from what is known now, for a look that starts nothing. */
  startNow(account: ProgramAccount, driverId: DriverId): AccountStart | undefined {
    return this.readNow(refOf(driverId, account)).start;
  }

  /** Reads the references of all accounts into a password manager. `again`: also those read a moment ago. */
  async readReferences(again: boolean): Promise<void> {
    await Promise.all([...this.rows.values()].map(({ ref }) => this.readReferencesOf(ref, again)));
  }

  private references(ref: AccountRef): readonly string[] {
    const { fields, variables } = this.stored(ref);
    const secretFields = accountFields(ref).filter(({ kind }) => kind === 'secret').map(({ id }) => fields?.[id]);
    return [...secretFields, ...(variables ?? []).map(({ value }) => value)]
      .filter((value): value is string => value !== undefined && this.isReference(value));
  }

  private async readReferencesOf(ref: AccountRef, bypassCache = false): Promise<void> {
    await Promise.all(this.references(ref).map(async (reference) => {
      const value = await this.deps.secrets.resolveRefAsync(reference, {}, { bypassCache }).catch(() => undefined);
      if (value) {
        this.resolved.set(reference, value);
        this.unread.delete(reference);
      } else {
        this.unread.add(reference);
      }
    }));
  }

  private isReference(value: string): boolean {
    const scheme = /^([a-z][a-z0-9+.-]*):\/\//i.exec(value.trim())?.[1]?.toLowerCase();
    return scheme !== undefined && (scheme === 'op' || this.deps.secrets.hasExternalRefResolver(scheme));
  }

  private readNow(ref: AccountRef): { readonly start?: AccountStart | undefined; readonly problem?: string | undefined } {
    if (!this.rows.has(keyOf(ref))) return {};
    const { driverId } = ref;
    const { fields = {}, storedFields = {}, variables = [] } = this.stored(ref);
    let problem: string | undefined;
    const values: Record<string, string> = {};
    for (const field of shownFields(ref, fields)) {
      const text = fields[field.id];
      if (field.kind === 'secret') {
        if (!text && storedFields[field.id] === undefined) continue;
        const value = text ? this.resolved.get(text) : this.secret(secretName(ref, 'field', field.id));
        if (value) values[field.id] = value;
        if (text ? this.unread.has(text) : !value) problem ??= unreadable(field.label, text);
      } else if (text?.trim()) {
        const wrong = fieldProblem(driverId, field, text);
        if (wrong) problem ??= `${field.label}: ${wrong}`;
        else values[field.id] = text;
      }
    }
    const env: Record<string, string | undefined> = {};
    for (const { name, value, isStored } of variables) {
      const isReference = value !== undefined && this.isReference(value);
      const read = isStored ? this.secret(secretName(ref, 'variable', name)) : isReference ? this.resolved.get(value) : value;
      env[name] = read || undefined;
      if (isReference ? this.unread.has(value) : !read) problem ??= unreadable(name, value);
    }
    const { [PATH_FIELD]: typedPath, [ARGUMENTS_FIELD]: typedArguments, ...own } = values;
    const path = typedPath === undefined ? undefined : expandHome(typedPath.trim());
    if (path !== undefined && !existsSync(path)) problem ??= `There is no program at ${path}.`;
    const args = typedArguments === undefined ? undefined
      : driverId === 'acp' ? typedArguments.split(/\r?\n/).filter((line) => line !== '')
        : splitArguments(typedArguments).arguments;
    const folders = this.folders(ref, env);
    const start = {
      ...(path === undefined ? {} : { path }),
      ...(args === undefined ? {} : { arguments: args }),
      variables: env,
      fields: own,
      ...(folders.shared !== undefined || own['home'] !== undefined || (driverId === 'codex' && ref.id !== FIRST_ACCOUNT) ? { folder: folders.own } : {}),
      ...(folders.shared === undefined ? {} : { sharedFolder: folders.shared }),
    };
    const isPlain = path === undefined && args === undefined && variables.length === 0 && Object.keys(own).length === 0 && start.folder === undefined;
    const fingerprint = createHash('sha256').update(JSON.stringify([start, Object.keys(env)])).digest('hex');
    return { ...(isPlain ? {} : { start: { ...start, fingerprint } }), ...(problem ? { problem } : {}) };
  }

  private place(ref: AccountRef, known?: Readonly<Record<string, string | undefined>>): AccountPlace {
    const variables = known ?? Object.fromEntries((this.stored(ref).variables ?? []).map(({ name, value }) => [name, value]));
    return { driverId: ref.driverId, id: ref.id, fields: this.stored(ref).fields ?? {}, env: accountEnv(process.env, variables) };
  }

  private folders(ref: AccountRef, variables?: Readonly<Record<string, string | undefined>>): AccountFolders {
    return accountFolders(this.place(ref, variables), this.place({ ...ref, id: FIRST_ACCOUNT }), this.deps.dataDir);
  }

  /** Where the conversations of an account lie: an account with the same place can go on with them. */
  conversationPlace(driverId: DriverId, account: ProgramAccount): string {
    const ref = refOf(driverId, account);
    return conversationPlace(driverId, this.folders(ref)) ?? `${ref.id} ${serverOf(this.stored(ref).fields?.[ADDRESS_FIELD])}`;
  }

  /** What keeps an account from working, with references into a password manager read again. */
  async problem(driverId: DriverId, account: ProgramAccount): Promise<string | undefined> {
    const ref = refOf(driverId, account);
    await this.readReferencesOf(ref);
    const { problem } = this.readNow(ref);
    return problem && `${this.nameOf(ref)} cannot be used. ${problem}`;
  }

  /** Why no message can go to an account, by what the user has set. */
  refusal(driverId: DriverId, account: ProgramAccount, projectId: string | undefined): string | undefined {
    const ref = refOf(driverId, account);
    if (!this.refs().some((known) => sameAccount(known, ref))) {
      if (ref.id === FIRST_ACCOUNT) return undefined;
      return `The ${this.programName(ref)} account of this conversation was removed.`;
    }
    const { isOff, projects } = this.stored(ref);
    if (isOff) return `${this.nameOf(ref)} is off.`;
    if (!isAccountOn({ isOn: true, projects }, projectId)) return `${this.nameOf(ref)} is off in this project.`;
    return undefined;
  }

  /** At how many tokens each Claude Code account shortens a conversation as everything is set now. */
  shortening(): Readonly<Record<string, number | 'off'>> {
    return Object.fromEntries(this.refs().filter(({ driverId }) => driverId === 'claude-code').flatMap((ref) => {
      const start = this.readNow(ref).start;
      const { own } = this.folders(ref);
      const env = { ...accountEnv(process.env, start?.variables ?? {}), ...(own ? { CLAUDE_CONFIG_DIR: own } : {}) };
      const model = this.deps.sink.getSetting<unknown>(modelSettingKey('claude-code', undefined, ref.id), undefined);
      const typed = start?.fields[COMPACT_FIELD];
      const at = claudeCompaction(env, typed === undefined ? undefined : Number(typed), typeof model === 'string' ? model : undefined);
      return at === undefined ? [] : [[ref.id, at]];
    }));
  }

  models(driverId: DriverId, account: ProgramAccount): AccountModels {
    return this.stored(refOf(driverId, account)).models ?? {};
  }

  // --- Changing it -----------------------------------------------------------------------------------

  add(program: Omit<AccountRef, 'id'>, change: AccountChange): ProgramAccountSettings {
    const isKnown = program.driverId === 'acp'
      ? this.deps.agents().some(({ id }) => id === program.acpAgentId)
      : this.deps.programs().includes(program.driverId);
    if (!isKnown) throw new Error('There is no such program to add an account to.');
    const ref: AccountRef = { ...program, id: `a${randomUUID().replaceAll('-', '').slice(0, 10)}` };
    if (change.name === undefined) throw new Error('Give the account a name.');
    this.write(ref, change);
    this.deps.changed();
    return this.view(ref);
  }

  async change(asked: AccountRef, change: AccountChange): Promise<ProgramAccountSettings> {
    const ref = this.refs().find((known) => sameAccount(known, asked));
    if (!ref) throw new Error('This account was removed.');
    const before = this.readNow(ref).start?.fingerprint;
    this.write(ref, change);
    if (this.readNow(ref).start?.fingerprint !== before) this.deps.setAnew(ref);
    this.deps.changed();
    if (change.isOn === false) {
      this.letGo(ref);
      await this.deps.stop(ref);
    }
    return this.view(ref);
  }

  /** The first account only goes back to how it was. */
  async remove(asked: AccountRef): Promise<void> {
    const ref = this.refs().find((known) => sameAccount(known, asked));
    if (!ref) return;
    if (ref.id !== FIRST_ACCOUNT) await this.deps.stop(ref);
    this.forget(ref);
    this.deps.setAnew(ref);
    this.deps.changed();
  }

  /** An ACP agent was removed: what is kept for its accounts goes with it. */
  forgetAgent(acpAgentId: string): void {
    for (const { ref } of [...this.rows.values()]) if (ref.acpAgentId === acpAgentId) this.forget(ref);
    this.deps.changed();
  }

  private forget(ref: AccountRef): void {
    const { sink } = this.deps;
    const { variables = [], storedFields = {} } = this.stored(ref);
    const { driverId, acpAgentId, id } = ref;
    this.startWarnings.delete(keyOf(ref));
    this.save(ref, undefined, [
      ...variables.filter(({ isStored }) => isStored).map(({ name }) => ({ name: secretName(ref, 'variable', name), value: undefined })),
      ...Object.keys(storedFields).map((field) => ({ name: secretName(ref, 'field', field), value: undefined })),
    ]);
    if (id === FIRST_ACCOUNT) return;
    sink.deleteSetting(optionsSettingKey(driverId, acpAgentId, id));
    sink.deleteSetting(modelSettingKey(driverId, acpAgentId, id));
    this.letGo(ref);
  }

  /** New conversations no longer begin with it. */
  private letGo({ driverId, acpAgentId, id }: AccountRef): void {
    const { sink } = this.deps;
    const inUse = accountSettingKey(driverId, acpAgentId);
    if (sink.getSetting<unknown>(inUse, null) === id) sink.deleteSetting(inUse);
  }

  private write(ref: AccountRef, change: AccountChange): void {
    const before = this.stored(ref);
    const secrets: SecretChange[] = [];
    const { name, color, isOn, project, models } = change;
    if (name !== undefined) refuse(accountNameProblem(ref, name, this.list()));
    if (color) refuse(accountColorProblem(color));
    if (models) refuse(modelsProblem(models));
    const projects = { ...before.projects };
    if (project) {
      if (project.isOn === null) delete projects[project.id];
      else projects[project.id] = project.isOn;
    }
    const isOwnName = name === undefined || (ref.id === FIRST_ACCOUNT && name.trim() === this.programName(ref));
    this.save(ref, {
      ...before,
      ...(name === undefined ? {} : { name: isOwnName ? undefined : name.trim() }),
      ...(color === undefined ? {} : { color: color ?? undefined }),
      ...(isOn === undefined ? {} : { isOff: isOn ? undefined : true }),
      ...(project ? { projects } : {}),
      ...(models ? { models: { ...before.models, ...models } } : {}),
      ...(change.fields ? this.withFields(ref, before, change.fields, secrets) : {}),
      ...(change.variables ? { variables: this.withVariables(ref, before.variables ?? [], change.variables, secrets) } : {}),
    }, secrets);
  }

  private withFields(
    ref: AccountRef,
    before: Stored,
    changed: Readonly<Record<string, string | null>>,
    secrets: SecretChange[],
  ): Pick<Stored, 'fields' | 'storedFields'> {
    const fields: Record<string, string> = { ...before.fields };
    const storedFields: Record<string, number> = { ...before.storedFields };
    const forgetSecret = (id: string): void => {
      if (storedFields[id] !== undefined) secrets.push({ name: secretName(ref, 'field', id), value: undefined });
      delete storedFields[id];
    };
    const known = accountFields(ref);
    for (const [id, value] of Object.entries(changed)) {
      const field = known.find((candidate) => candidate.id === id);
      if (!field) throw new Error(`${PROGRAM_NAMES[ref.driverId]} has no field "${id}".`);
      if (value) {
        const wrong = fieldProblem(ref.driverId, field, value);
        if (wrong) throw new Error(`${field.label}: ${wrong}`);
      }
      delete fields[id];
      if (field.kind === 'secret') forgetSecret(id);
      if (!value?.trim()) continue;
      if (field.kind === 'secret' && !this.isReference(value)) {
        secrets.push({ name: secretName(ref, 'field', id), value: value.trim() });
        storedFields[id] = Date.now();
      } else {
        fields[id] = value;
      }
    }
    // A password is for one server, and no other one is told it.
    const isElsewhere = serverOf(before.fields?.[ADDRESS_FIELD]) !== serverOf(fields[ADDRESS_FIELD]);
    if (isElsewhere && changed[PASSWORD_FIELD] === undefined) {
      forgetSecret(PASSWORD_FIELD);
      delete fields[PASSWORD_FIELD];
    }
    return { fields, storedFields };
  }

  private withVariables(
    ref: AccountRef,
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
      if (known?.isStored) secrets.push({ name: secretName(ref, 'variable', name), value: undefined });
      const next = value === undefined ? known?.value : value;
      if (!next) {
        all.delete(name);
      } else if (isSecret && !this.isReference(next)) {
        secrets.push({ name: secretName(ref, 'variable', name), value: next });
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

  /** The secrets and the row change together or not at all. */
  private save(ref: AccountRef, stored: Stored | undefined, changes: readonly SecretChange[]): void {
    const { secrets, sink } = this.deps;
    const before = changes.map(({ name }) => ({ name, value: this.secret(name) }));
    const put = ({ name, value }: SecretChange): void => {
      if (value) secrets.set(`drivers.account.${name}`, value, 'daemon-needed');
      else secrets.delete(`drivers.account.${name}`);
    };
    try {
      changes.forEach(put);
      const { driverId, acpAgentId = '', id } = ref;
      if (stored) {
        sink.db.query(
          `INSERT INTO daemon_program_accounts (driver_id, acp_agent_id, account_id, account_json, created_at)
           VALUES (?, ?, ?, ?, ?)
           ON CONFLICT (driver_id, acp_agent_id, account_id) DO UPDATE SET account_json = excluded.account_json`,
        ).run(driverId, acpAgentId, id, JSON.stringify(stored), Date.now());
        this.rows.set(keyOf(ref), { ref, stored });
      } else {
        sink.db.query('DELETE FROM daemon_program_accounts WHERE driver_id = ? AND acp_agent_id = ? AND account_id = ?').run(driverId, acpAgentId, id);
        this.rows.delete(keyOf(ref));
      }
    } catch (err) {
      before.reverse().forEach(put);
      throw err;
    }
  }
}

function keyOf(ref: AccountRef): string {
  return `${programKey(ref.driverId, ref.acpAgentId)} ${ref.id}`;
}

function refOf(driverId: DriverId, { acpAgentId, profileId }: ProgramAccount): AccountRef {
  return { driverId, ...(driverId === 'acp' && acpAgentId ? { acpAgentId } : {}), id: profileId ?? FIRST_ACCOUNT };
}

/** What follows `drivers.account.` in the store. A digest where the whole would be longer than the 128 characters it takes. */
function secretName(ref: AccountRef, kind: 'field' | 'variable', of: string): string {
  const name = `${programKey(ref.driverId, ref.acpAgentId)}.${ref.id}.${kind}.${of}`;
  return name.length <= 112 ? name : createHash('sha256').update(name).digest('hex');
}

function unreadable(name: string, reference: string | undefined): string {
  return reference === undefined
    ? `The stored value of ${name} cannot be read. Type it again.`
    : `${name} cannot be read from the password manager. Unlock it, then read again.`;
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
