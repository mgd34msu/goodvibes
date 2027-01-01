/**
 * What one command of the agent may do on servers with the sign-in of the person, for as long as it runs. The sign-in itself stays
 * out here: a command only sees what a server answers.
 */
import { randomBytes } from 'node:crypto';
import { mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { redactKnownValues } from '@goodvibes/redaction';
import { environmentOfPerson, noSignIn, refusedSignIn, signInFromFile } from './git-host-run.ts';
import { forgetGitSettings } from './git-identity.ts';
import { addressOf, type CommandRepositories, type ServerRepository } from './git-remotes.ts';
import { personIn } from './git-remote-config.ts';
import type { HeaderLines } from './http-passthrough.ts';
import { makeWorkFolder } from './private-folder.ts';
import type { AskProgram } from './ssh-keys.ts';

/** Where a server wants the files of Git LFS to be sent to, or has them, and what it wants to see there. */
export interface FilesPlace {
  readonly url: URL;
  readonly headers: HeaderLines;
  /** The address is that of the whole service, and what is asked for stands behind it. */
  readonly isService: boolean;
  readonly mayWrite: boolean;
  readonly repository: ServerRepository;
}

interface SignIn {
  readonly headers: HeaderLines;
  /** What the person's Git has said about it. It wants to hear whether the server has taken it. */
  readonly given?: string | undefined;
}

/** Who a sign-in is for: a repository, or a proxy on the way there. */
export type SignInFor = Pick<ServerRepository, 'host' | 'path' | 'user' | 'password' | 'folder'> & { readonly protocol: string };

const nameOf = ({ protocol, host, path }: SignInFor): string => `${protocol}://${host}${path}`;

export const ONLY_NAMED = 'GoodVibes signs in for a command only to the repositories that the remotes of this project name, and to read also to its submodules on the same server and to what "git clone" or "git submodule add" in the command names.';

const start = (argv: readonly string[], env: Readonly<Record<string, string>>, input: string): Bun.Subprocess<Uint8Array, 'pipe', 'pipe'> =>
  Bun.spawn([...argv], { cwd: '/', env: { ...env }, stdin: Buffer.from(input), stdout: 'pipe', stderr: 'pipe', detached: true });

const end = (proc: Bun.Subprocess): void => { try { process.kill(-proc.pid, 'SIGKILL'); } catch { /* It has ended. */ } };

/** For questions to programs of the person that they use from this folder. */
export async function askAsPerson<T>(folder: string, signal: AbortSignal | undefined, use: (ask: AskProgram) => Promise<T>): Promise<T> {
  const work = makeWorkFolder();
  try {
    const env = environmentOfPerson(personIn(folder), work);
    return await use(async (argv) => {
      signal?.throwIfAborted();
      const proc = start(argv, env, '');
      const stop = (): void => end(proc);
      signal?.addEventListener('abort', stop, { once: true });
      try {
        const [out, , code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
        signal?.throwIfAborted();
        return code === 0 ? out : '';
      } finally {
        signal?.removeEventListener('abort', stop);
      }
    });
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

export class CommandAccess {
  /** Whoever has it speaks for the command. */
  readonly token = randomBytes(32).toString('hex');
  private readonly over = new AbortController();
  readonly signal = this.over.signal;
  /** By the name that the command has for it. */
  readonly files = new Map<string, FilesPlace>();
  /** The repositories of which files of Git LFS are on a server where GoodVibes doesn't go, with the server. */
  readonly refusals = new Set<string>();
  private readonly moved: ServerRepository[] = [];
  private readonly otherServers = new Set<string>();
  private submodules: readonly ServerRepository[] | undefined;
  private readonly signIns = new Map<string, Promise<SignIn | string>>();
  private readonly secrets = new Set<string>();
  /** For the person or the agent, for the end of the command. */
  readonly said = new Set<string>();
  private readonly pushes = new Map<string, ServerRepository>();
  private readonly environments = new Map<string, Record<string, string>>();
  private folder: string | undefined;
  private readonly underWay = new Set<Promise<unknown>>();

  constructor(
    readonly repositories: CommandRepositories,
    /** The permission check has seen a push in the command. */
    readonly mayPush: boolean,
    /** GoodVibes has started it for itself, and not for an agent. */
    readonly isOwn = false,
    /** A folder that it doesn't see: see `GitServersFor`. */
    readonly actionsAt?: string | undefined,
  ) {}

  /** The first repository that fits, and rather one that can be pushed to. */
  find(isIt: (repository: ServerRepository) => boolean): ServerRepository | undefined {
    const among = (repositories: readonly ServerRepository[]): ServerRepository | undefined => {
      const all = repositories.filter(isIt);
      return all.find(({ canPush }) => canPush) ?? all[0];
    };
    return among(this.repositories.known) ?? among(this.moved) ?? among(this.submodules ??= this.repositories.submodules());
  }

  /** Why nothing may be written to this repository. Undefined when it may. */
  whyNotWritten(repository: ServerRepository): string | undefined {
    const address = addressOf(repository);
    if (!repository.canPush) {
      return `GoodVibes signs in to ${address} only to read. It pushes only to the repositories that the remotes of this project name: to push there, add the folder of that repository to the project.`;
    }
    return this.mayPush ? undefined : `GoodVibes signs in to ${address} only to read for this command, because it doesn't say that it pushes. Write "git push" in the command itself, or in a script that it starts.`;
  }

  /** The server says that a repository has another address there. */
  hasMoved(repository: ServerRepository, to: Pick<ServerRepository, 'protocol' | 'host' | 'path'>): void {
    if (addressOf(to) !== addressOf(repository)) this.moved.push({ ...repository, ...to });
  }

  /** A server has sent the command there. */
  leadsTo(server: URL): void {
    this.otherServers.add(server.origin);
  }

  /** Whether the command has a reason to go there by way of GoodVibes. */
  goesTo(server: URL): boolean {
    return this.otherServers.has(server.origin) || this.repositories.known.some(({ protocol, host }) => `${protocol}://${host}` === server.origin);
  }

  /** For the end of the command, in case nothing it started has shown it. */
  tell(why: string): string {
    this.said.add(why);
    return why;
  }

  /** What the command has sent there with the sign-in is to be written. */
  hasPushedTo(repository: ServerRepository): void {
    this.pushes.set(addressOf(repository), repository);
  }

  notes(shown: string): readonly string[] {
    // Git says "To <address>", unless it was told to say nothing. A remote can lead somewhere else than before.
    const isNamed = ({ host, path }: ServerRepository): boolean => shown.includes(host) && shown.includes(path.replace(/^\//, ''));
    return [
      ...[...this.said].filter((why) => !shown.includes(why)),
      ...[...this.pushes].flatMap(([address, repository]) => (isNamed(repository) ? [] : [`Git pushed to ${address}.`])),
    ];
  }

  /** Without what the person signs in with, in the text and in base64. */
  hide(text: string): string {
    return redactKnownValues(text, [...this.secrets]);
  }

  keepSecret(...values: readonly string[]): void {
    for (const value of values) if (value !== '') for (const form of [value, encodeURIComponent(value)]) this.secrets.add(form);
  }

  /** What a program of the person gets that is started for a repository of this folder. */
  environmentFor(folder: string): Record<string, string> {
    let env = this.environments.get(folder);
    if (!env) {
      this.folder ??= makeWorkFolder();
      const own = join(this.folder, String(this.environments.size));
      mkdirSync(own, { mode: 0o700 });
      env = environmentOfPerson(personIn(folder), own);
      this.environments.set(folder, env);
    }
    return env;
  }

  /** Starts a program of the person outside of the sandbox. Which one is never up to the command. */
  start(argv: readonly string[], folder: string, input: string, env: Readonly<Record<string, string>> = {}): Bun.Subprocess<Uint8Array, 'pipe', 'pipe'> {
    return start(argv, { ...this.environmentFor(folder), ...env }, input);
  }

  private async askGit(what: 'fill' | 'approve' | 'reject', folder: string, about: string): Promise<{ readonly out: string; readonly said: string; readonly isDone: boolean }> {
    const proc = this.start(['git', 'credential', what], folder, about);
    // Only the question has to end with the command.
    const stop = (): void => end(proc);
    if (what === 'fill') this.signal.addEventListener('abort', stop, { once: true });
    try {
      const [out, said, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
      return { out, said, isDone: code === 0 };
    } finally {
      this.signal.removeEventListener('abort', stop);
    }
  }

  private async look(about: SignInFor, challenges: readonly string[]): Promise<SignIn | string> {
    const { protocol, host, path, user, password, folder } = about;
    const basic = (name: string, secret: string, given?: string): SignIn => {
      const both = Buffer.from(`${name}:${secret}`).toString('base64');
      this.keepSecret(secret, both);
      return { headers: [['authorization', `Basic ${both}`]], given };
    };
    if (password !== undefined) return basic(user ?? '', password);
    const known = signInFromFile(host.replace(/:\d+$/, ''));
    if (known && (user === undefined || user === known.user)) return basic(known.user, known.password);
    // It can say how else it signs in than with a name and a password.
    const lines = [`protocol=${protocol}`, `host=${host}`, ...(path ? [`path=${path.slice(1)}`] : []), ...(user === undefined ? [] : [`username=${user}`]), 'capability[]=authtype', ...challenges.map((one) => `wwwauth[]=${one}`)];
    if (lines.some((line) => /[\r\n\0]/.test(line))) return noSignIn(`${protocol}://${host}`);
    const { out, said, isDone } = await this.askGit('fill', folder, `${lines.join('\n')}\n\n`);
    const answer = new Map(out.split('\n').map((line) => [line.split('=', 1)[0] ?? '', line.slice(line.indexOf('=') + 1)]));
    const [type, credential, name = '', secret] = ['authtype', 'credential', 'username', 'password'].map((key) => answer.get(key));
    if (isDone && type && credential) {
      this.keepSecret(credential);
      return { headers: [['authorization', `${type} ${credential}`]], given: out };
    }
    if (isDone && secret !== undefined) return basic(name, secret, out);
    const onlyOther = challenges.length > 0 && challenges.every((one) => /^(?:Negotiate|NTLM|Kerberos)\b/i.test(one));
    return onlyOther
      ? `${protocol}://${host} only takes a sign-in of the kind ${challenges.map((one) => one.split(' ')[0]).join(' or ')}, which GoodVibes can't give for a command. Do this in a terminal of your own.`
      : noSignIn(`${protocol}://${host}`, this.hide(said));
  }

  /** The headers that sign in, or why there are none. The same ones for the whole command, once a server has asked. */
  async signInTo(about: SignInFor, challenges: readonly string[] = []): Promise<HeaderLines | string> {
    const name = nameOf(about);
    let looking = this.signIns.get(name);
    if (!looking) {
      looking = this.look(about, challenges).catch((err: unknown) => noSignIn(`${about.protocol}://${about.host}`, err instanceof Error ? err.message : String(err)));
      this.signIns.set(name, looking);
    }
    const found = await looking;
    return typeof found === 'string' ? found : found.headers;
  }

  /** What the command has signed in with there already. */
  async knownFor(about: SignInFor): Promise<HeaderLines> {
    const found = await this.signIns.get(nameOf(about));
    return found === undefined || typeof found === 'string' ? [] : found.headers;
  }

  /** Whether the server has taken the sign-in. The person's Git forgets one that it hasn't, or keeps it. */
  async wasTaken(about: SignInFor, isTaken: boolean): Promise<void> {
    const name = nameOf(about);
    const found = await this.signIns.get(name);
    if (found === undefined || typeof found === 'string') return;
    this.signIns.set(name, Promise.resolve(isTaken ? { headers: found.headers } : refusedSignIn(`${about.protocol}://${about.host}`)));
    if (!isTaken) forgetGitSettings();
    if (found.given === undefined) return;
    const telling = this.askGit(isTaken ? 'approve' : 'reject', about.folder, `${found.given.trimEnd()}\n\n`).catch(() => {}).finally(() => this.underWay.delete(telling));
    this.underWay.add(telling);
  }

  end(): void {
    if (this.signal.aborted) return;
    this.over.abort();
    this.files.clear();
    const { folder } = this;
    if (folder === undefined) return;
    void Promise.allSettled([...this.underWay]).then(() => rmSync(folder, { recursive: true, force: true })).catch(() => {});
  }
}
