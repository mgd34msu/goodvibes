/** The registered SSH hosts and the commands on them. Without zod, so the web app's first load stays small. */
import { sshAddressProblem, sshUserProblem } from './ssh-names.ts';

export interface SshHost {
  readonly id: string;
  /** What the person calls it. */
  readonly label: string;
  readonly host: string;
  readonly port: number;
  readonly username: string;
  readonly identityFile?: string | undefined;
}

/** Who signs in where. An IPv6 address has brackets, or the port would read as its last part. */
export const sshSignInText = ({ username, host, port }: Pick<SshHost, 'username' | 'host' | 'port'>): string =>
  `${username}@${host.includes(':') ? `[${host}]` : host}:${port}`;

/** What is typed about a host. */
export type SshHostDraft = Readonly<Record<'label' | 'host' | 'port' | 'username' | 'identityFile', string>>;

export const EMPTY_SSH_HOST: SshHostDraft = { label: '', host: '', port: '', username: '', identityFile: '' };

export const SSH_HOST_FIELDS: ReadonlyArray<{ readonly id: keyof SshHostDraft; readonly label: string; readonly help?: string; readonly whenEmpty?: string }> = [
  { id: 'label', label: 'Name', help: 'What you call it.' },
  { id: 'host', label: 'Address', help: 'A name such as build.example.com, or an IP address.' },
  { id: 'port', label: 'Port', whenEmpty: '22' },
  { id: 'username', label: 'User' },
  { id: 'identityFile', label: 'Key file', help: 'In ~/.ssh, such as ~/.ssh/id_ed25519. Without one, the usual keys in there are used.', whenEmpty: 'the usual ones' },
];

export const sshHostDraftOf = ({ label, host, port, username, identityFile = '' }: SshHost): SshHostDraft =>
  ({ label, host, port: String(port), username, identityFile });

/** What is filled in about a host that was changed elsewhere meanwhile: what was typed here stays, the rest is as it is now. */
export function sshHostDraftAfter(draft: SshHostDraft, before: SshHostDraft, now: SshHostDraft): SshHostDraft {
  const changed = SSH_HOST_FIELDS.filter(({ id }) => draft[id] === before[id] && draft[id] !== now[id]);
  return changed.length === 0 ? draft : { ...draft, ...Object.fromEntries(changed.map(({ id }) => [id, now[id]])) };
}

export const sshHostRemovedText = (host: string): string =>
  `"${host}" was removed while you were changing it. If you save your changes, it is in the list again.`;

/** What `ssh.hosts.upsert` takes, or what is still wrong with it. */
export function sshHostOf(draft: SshHostDraft): { readonly problem: string; readonly input?: undefined } | { readonly input: Omit<SshHost, 'id'>; readonly problem?: undefined } {
  const [label, host, port, username, identityFile] = [draft.label, draft.host, draft.port, draft.username, draft.identityFile].map((text) => text.trim());
  if (!label || !host || !username) return { problem: `It still needs ${!label ? 'a name' : !host ? 'an address' : 'a user'}.` };
  const wrongName = sshAddressProblem(host) ?? sshUserProblem(username);
  if (wrongName !== undefined) return { problem: wrongName };
  const portNumber = port ? Number(port) : 22;
  if (!Number.isInteger(portNumber) || portNumber < 1 || portNumber > 65_535) return { problem: 'The port is a number from 1 to 65535.' };
  return { input: { label, host, port: portNumber, username, ...(identityFile ? { identityFile } : {}) } };
}

/** What a computer shows to prove that it is the one it was before, as `ssh` writes it. */
export interface SshKey {
  /** Such as ED25519. */
  readonly kind: string;
  readonly fingerprint: string;
}

/** The key of a host that is not the one known for it. Nothing runs there until the person trusts it. */
export interface SshHostKey extends SshKey {
  /** The address it was shown at, as `ssh` keeps it, and the key itself. `ssh.hosts.trust` takes both. */
  readonly name: string;
  readonly key: string;
  /** What is known instead, and where that stands. Empty when the host is new. */
  readonly known: ReadonlyArray<SshKey & { readonly file: string; readonly line: number; readonly isOwn: boolean }>;
}

/** A host as it stands in the list. */
export interface SshHostInList extends SshHost {
  /** The key it has shown and nobody has trusted. */
  readonly hostKey?: SshHostKey | undefined;
}

/** The list after a host was saved. */
export const withSshHost = (hosts: readonly SshHostInList[], saved: SshHostInList): readonly SshHostInList[] =>
  hosts.some(({ id }) => id === saved.id) ? hosts.map((host) => (host.id === saved.id ? saved : host)) : [saved, ...hosts];

/** The list after one of its hosts was connected to: it has shown this key, or, without one, a key that is known. */
export const withShownSshKey = (hosts: readonly SshHostInList[], { host, port }: SshHost, hostKey: SshHostKey | undefined): readonly SshHostInList[] =>
  hosts.map((one) => (one.host === host && one.port === port ? { ...one, hostKey } : one));

/** The list after the key that is shown under this name was trusted, without one then, or the old one there was forgotten. */
export const withSshKey = (hosts: readonly SshHostInList[], name: string, hostKey: SshHostKey | undefined): readonly SshHostInList[] =>
  hosts.map((host) => (host.hostKey?.name === name ? { ...host, hostKey } : host));

const inWords = ({ kind, fingerprint }: SshKey): string => `${kind} ${fingerprint}`;

/** What is the matter with it. */
export const sshHostKeyText = (host: string, key: SshHostKey): string =>
  key.known.length === 0
    ? `${host} shows a key that is not known yet: ${inWords(key)}.`
    : `The key of ${host} has changed. It now shows ${inWords(key)}, but ${key.known.map(inWords).join(' and ')} is known. Either ${host} was set up anew, or another computer answers in its place.`;

/** How somebody finds out whether it is the right one. */
export const sshHostKeyHelp = (host: string, { kind, known }: SshHostKey): string => {
  const there = /^(?:ED25519|RSA|ECDSA)$/.test(kind)
    ? `On ${host} itself, ssh-keygen -lf /etc/ssh/ssh_host_${kind.toLowerCase()}_key.pub shows its key.`
    : `On ${host} itself, ssh-keygen -lf shows the keys in /etc/ssh.`;
  if (known.length === 0) return there;
  const others = known.filter(({ isOwn }) => !isOwn);
  return others.length > 0
    ? `${there} The old key stands in ${others.map(({ file, line }) => `${file}, line ${line}`).join(' and ')}, where only the administrator of the computer with GoodVibes can remove it.`
    : `${there} Forget the old key only when you know why it has changed.`;
};

/** Whether the old key stands where the person can remove it, and nowhere else. */
export const canForgetSshKey = ({ known }: SshHostKey): boolean => known.length > 0 && known.every(({ isOwn }) => isOwn);

export const SSH_FORGET_KEY_HELP = 'Its new key counts as one that is not known yet then, and nothing runs there until you trust it.';

/** What to know before a host is removed. */
export function sshStillRunning(runs: readonly SshRun[], hostId: string): string | undefined {
  const running = runs.filter((run) => run.hostId === hostId && run.state !== 'ended').length;
  if (running === 0) return undefined;
  return running === 1
    ? 'A command still runs there. It goes on, and you can still stop it here.'
    : `${running} commands still run there. They go on, and you can still stop them here.`;
}

/** One of them, running or over. They are known until GoodVibes ends. */
export interface SshRun {
  readonly id: string;
  readonly hostId: string;
  /** The name of the host. */
  readonly host: string;
  readonly command: string;
  /** The conversation whose agent runs it. */
  readonly sessionId?: string | undefined;
  readonly state: 'running' | 'stopping' | 'ended';
  readonly startedAt: number;
  readonly endedAt?: number | undefined;
  /** Missing when it was stopped, and when nobody could learn it. */
  readonly exitCode?: number | undefined;
  /** How it ended, as a sentence. */
  readonly ending?: string | undefined;
  /** GoodVibes has nothing more to do with it, and could not find out whether it has ended on the host. */
  readonly mayStillRun?: true | undefined;
  /** It has not run, because the host shows this key and nobody has trusted it. */
  readonly hostKey?: SshHostKey | undefined;
  /** How much it has written, and how much of that can be read. */
  readonly bytes: number;
  readonly kept: number;
}

/** A part of what a command has written. */
export interface SshRunOutput {
  readonly run: SshRun;
  /** Where this part begins, and where the next one does. */
  readonly from: number;
  readonly next: number;
  /** In the order it came. 1 is what the command writes as errors. */
  readonly pieces: ReadonlyArray<{ readonly stream: 0 | 1; readonly base64: string }>;
}

/** The type of the event that tells the apps that a command has begun, ended, changed or been removed. */
export const SSH_RUNS_CHANGED = 'ssh.runs';
