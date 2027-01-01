/** The speech servers the user runs themselves: which there are, what each can do, and whether it answers right now. */
import { randomBytes } from 'node:crypto';
import {
  SpeechServerSchema,
  speechServerAddress,
  type KnownSpeechServer,
  type SpeechServer,
  type SpeechVoice,
  type SpeechVoices,
} from '@goodvibes/contracts';
import { voiceForLanguage } from '@goodvibes/contracts/text-language';
import { lookAt, SERVER_KINDS, type ServerAt, type ServerKind } from './server-kinds.ts';

/** Where they and their keys are stored. */
export interface KeepsServers {
  readonly read: () => unknown;
  readonly write: (servers: readonly SpeechServer[]) => void;
  readonly hasKey: (id: string) => boolean;
  readonly key: (id: string) => Promise<string | undefined>;
  /** Null removes it. */
  readonly setKey: (id: string, key: string | null) => Promise<void>;
  /** No part of speech is done by it any more. `isElsewhere`: it was removed on another machine. */
  readonly unchoose: (id: string, isElsewhere: boolean) => void;
}

/** For a service that stores nothing. */
export const KEEPS_NO_SERVERS: KeepsServers = {
  read: () => [],
  write: () => { throw new Error('Speech servers can\'t be stored here'); },
  hasKey: () => false,
  key: async () => undefined,
  setKey: async () => {},
  unchoose: () => {},
};

/** One that can be asked for something. */
export interface OpenServer {
  readonly server: SpeechServer;
  readonly at: ServerAt;
  readonly kind: ServerKind;
}

const reasonOf = (err: unknown): string => (err instanceof Error ? err.message : String(err));
const isGone = (): Error => new Error('It isn\'t set up on this computer');

/** A key can stand in the address itself, as in "?token=…" or "user:password@". */
function withoutKeyInAddress({ address, problem, ...server }: KnownSpeechServer): KnownSpeechServer {
  const url = new URL(address);
  for (const part of ['username', 'password', 'search', 'hash'] as const) url[part] = '';
  const rest = speechServerAddress(url.href);
  return { ...server, address: rest, problem: problem?.replaceAll(address, rest) };
}

export class OwnServers {
  /** Why a server can't be used, until it answers again. */
  private readonly problems = new Map<string, string>();
  private readonly looks = new Map<string, Promise<void>>();
  private readonly voiceLists = new Map<string, Promise<SpeechVoices>>();

  constructor(
    private readonly kept: KeepsServers,
    private readonly open: (server: SpeechServer, key: string | undefined, signal: AbortSignal | undefined) => Promise<ServerAt>,
    /** Whether a device without full rights asks. */
    private readonly isLimited: () => boolean = () => false,
  ) {}

  /** Something about them is new. */
  onChange: () => void = () => {};

  all(): readonly SpeechServer[] {
    const stored = this.kept.read();
    return Array.isArray(stored) ? stored.flatMap((one: unknown) => SpeechServerSchema.safeParse(one).data ?? []) : [];
  }

  find(id: string): SpeechServer | undefined {
    return this.all().find((one) => one.id === id);
  }

  hasKey(id: string): boolean {
    return this.kept.hasKey(id);
  }

  nameOf(id: string): string {
    return this.find(id)?.name ?? 'your speech server';
  }

  /** With `isWhole` each has been asked before, however long that takes. */
  async known(isWhole: boolean): Promise<readonly KnownSpeechServer[]> {
    if (isWhole) await Promise.all(this.all().map(({ id }) => this.look(id)));
    return this.told();
  }

  /** What a device gets to read of them. */
  told(): readonly KnownSpeechServer[] {
    return this.isLimited() ? this.listed().map(withoutKeyInAddress) : this.listed();
  }

  listed(): readonly KnownSpeechServer[] {
    return this.all().map((one) => ({ ...one, hasKey: this.kept.hasKey(one.id), problem: this.problems.get(one.id) }));
  }

  /** Stores it at once, and asks it afterwards what it can do. Without a key it keeps the one it has. */
  async save({ id = `server-${randomBytes(5).toString('hex')}`, name, address: typed, key }: {
    readonly id?: string | undefined;
    readonly name?: string | undefined;
    readonly address: string;
    readonly key?: string | null | undefined;
  }): Promise<string> {
    const address = speechServerAddress(typed);
    if (!URL.canParse(address)) throw new Error('This is no address. Write it like 192.168.1.20:8000 or https://speech.example.com.');
    const before = this.find(id);
    const isSame = before?.address === address;
    const server: SpeechServer = {
      id,
      name: (name ?? before?.name)?.trim() || new URL(address).hostname,
      address,
      ...(isSame && before.can ? { can: before.can } : {}),
    };
    const write = (as: SpeechServer): void => this.store(this.find(id) ? this.all().map((one) => (one.id === id ? as : one)) : [...this.all(), as]);
    if (before && key !== undefined) {
      // The address first: it decides whether the other machines get the key too.
      write(server);
      try {
        await this.kept.setKey(id, key);
      } catch (err) {
        write(before);
        throw err;
      }
    } else {
      if (key !== undefined) await this.kept.setKey(id, key);
      write(server);
    }
    if (!isSame || key !== undefined) {
      this.problems.delete(id);
      this.looks.delete(id);
    }
    void this.look(id);
    return id;
  }

  async remove(id: string, isElsewhere = false): Promise<boolean> {
    if (!this.find(id)) return false;
    this.kept.unchoose(id, isElsewhere);
    this.store(this.all().filter((one) => one.id !== id));
    await this.kept.setKey(id, null);
    this.problems.delete(id);
    this.voiceLists.delete(id);
    return true;
  }

  private store(servers: readonly SpeechServer[]): void {
    this.kept.write(servers);
    this.onChange();
  }

  /** Asks a server what it can do. Whoever asks in the meantime waits for the same answer. */
  look(id: string): Promise<void> {
    const running = this.looks.get(id);
    if (running) return running;
    let look: Promise<void> | undefined;
    const ask = async (): Promise<void> => {
      const server = this.find(id);
      if (!server) return;
      const wasFine = !this.problems.has(id);
      let isNew = !wasFine;
      try {
        const can = await lookAt(await this.open(server, await this.kept.key(id), undefined));
        if (this.looks.get(id) !== look) return;
        this.problems.delete(id);
        this.voiceLists.delete(id);
        if (JSON.stringify(can) !== JSON.stringify(server.can)) {
          this.kept.write(this.all().map((one) => (one.id === id ? { ...one, can } : one)));
          isNew = true;
        }
      } catch (err) {
        if (this.looks.get(id) !== look) return;
        isNew = this.problems.get(id) !== reasonOf(err);
        this.problems.set(id, reasonOf(err));
      }
      if (isNew) this.onChange();
    };
    look = ask().finally(() => { if (this.looks.get(id) === look) this.looks.delete(id); });
    this.looks.set(id, look);
    return look;
  }

  /** Why it can't be used right now. It is asked again then, so that it is used once it answers. */
  problemOf(id: string): string | undefined {
    const problem = this.problems.get(id);
    if (problem !== undefined) void this.look(id);
    return problem;
  }

  /** It did not do what it was asked. */
  failed(id: string, why: string): void {
    if (this.problems.get(id) === why) return;
    this.problems.set(id, why);
    this.onChange();
  }

  async use(id: string, signal: AbortSignal | undefined): Promise<OpenServer> {
    const server = this.find(id);
    if (!server) throw isGone();
    if (!server.can) await this.look(id);
    const now = this.find(id);
    if (!now?.can) throw new Error(this.problems.get(id) ?? `${server.name} did not say what it can do`);
    return { server: now, at: await this.open(now, await this.kept.key(id), signal), kind: SERVER_KINDS[now.can.kind] };
  }

  /** The voices of a server. They are read once, and again after it was asked what it can do. */
  async voices(id: string): Promise<SpeechVoices> {
    const known = this.voiceLists.get(id);
    if (known) return known;
    const list = this.use(id, undefined).then(({ at, kind, server }) => kind.voices?.(at, server.can?.speakingModels[0]) ?? { voices: [], areAll: false });
    this.voiceLists.set(id, list);
    list.catch(() => this.voiceLists.delete(id));
    return list;
  }

  /** The voice for a language. Nothing when all it has are for others, and without a name when it doesn't say which it has. */
  async voiceFor(id: string, tag: string): Promise<{ readonly name?: string | undefined } | undefined> {
    const { voices } = await this.voices(id);
    const forAll = voices.find(({ isForAll }) => isForAll);
    if (voices.length === 0 || forAll) return { name: forAll?.voice };
    const found = voiceForLanguage(voices, (voice: SpeechVoice) => voice.languages[0], tag);
    return found && { name: found.voice };
  }
}
