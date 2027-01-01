/** What the card for a Codex approval request shows. */
import type { ApprovalDetailKind, ToolOutput } from '@goodvibes/contracts';
import { list, record, words, type Fields } from './fields.ts';
import { codexItemOutput } from './tool-display.ts';

export interface CodexCard {
  readonly summary: string;
  readonly detail?: string | undefined;
  readonly detailKind?: ApprovalDetailKind | undefined;
  readonly change?: ToolOutput | undefined;
  readonly folder?: string | undefined;
  readonly reason?: string | undefined;
}

/** What a `fileChange` item is about to do. */
export interface CodexFileChange {
  /** The files, one line each. */
  readonly files: string;
  readonly change: ToolOutput | undefined;
}

/** Undefined when it names no files. */
export function codexFileChange(item: Fields, cwd: string): CodexFileChange | undefined {
  const files = changedFiles(item);
  return files === undefined ? undefined : { files, change: codexItemOutput(item, cwd) };
}

function changedFiles(item: Fields): string | undefined {
  const lines = list(item['changes']).flatMap((entry) => {
    const { path, kind } = record(entry) ?? {};
    if (!words(path)) return [];
    const { type = kind, move_path: movedTo } = record(kind) ?? {};
    const done = type === 'add' ? 'added' : type === 'delete' ? 'deleted' : 'changed';
    return `${done} ${path}${words(movedTo) ? ` -> ${movedTo}` : ''}`;
  });
  return lines.join('\n') || undefined;
}

export function codexCommandCard(params: Fields, command: string | undefined): CodexCard {
  const { host, protocol } = record(params['networkApprovalContext']) ?? {};
  return {
    summary: words(host) ? `Connect to ${words(protocol) ?? 'https'}://${host}` : 'Run a command',
    ...(command ? { detail: command, detailKind: 'command' } : {}),
    folder: words(params['cwd']),
    reason: words(params['reason']),
  };
}

export function codexFileChangeCard(params: Fields, { files, change }: Partial<CodexFileChange> = {}): CodexCard {
  const folder = words(params['grantRoot']);
  // The change names its files. That one is new, goes or moves stands beside it.
  const named = change ? files?.split('\n').filter((line) => !/^changed (?!.* -> )/.test(line)) ?? [] : [files ?? 'Codex did not name the files'];
  const detail = [...named, ...(folder ? [`write ${folder}`] : [])].join('\n');
  return {
    summary: 'Change files',
    ...(detail ? { detail, detailKind: 'files' } : {}),
    change,
    reason: words(params['reason']),
  };
}

/** Places Codex names by what they are, as the user knows them. */
const NAMED_PLACES: Fields = {
  root: 'every file on this computer',
  minimal: 'the system files that programs need',
  project_roots: 'the folders of this session',
  tmpdir: 'the folder for temporary files',
  slash_tmp: '/tmp',
};

/** One place of a request: a path, a pattern for paths, or a named place, where `subpath` leads into it. */
function placeName(place: unknown): string {
  const { path, pattern, value } = record(place) ?? {};
  const named = record(value) ?? {};
  const name = [path, pattern, NAMED_PLACES[String(named['kind'])], named['path']].flatMap((each) => words(each) ?? [])[0];
  const inside = words(named['subpath']);
  return `${name ?? 'a place Codex did not name'}${inside ? `, there ${inside}` : ''}`;
}

const ACCESS_WORDS: Fields = { read: 'Read', write: 'Change', deny: 'Keep out of' };

export function codexPermissionsCard(params: Fields): CodexCard {
  const { fileSystem, network } = record(params['permissions']) ?? {};
  const files = record(fileSystem) ?? {};
  const asked = [
    ...list(files['read']).map((path) => ({ access: 'read', path: { path } })),
    ...list(files['write']).map((path) => ({ access: 'write', path: { path } })),
    ...list(files['entries']).map((entry): Fields => record(entry) ?? {}),
  ].map(({ access, path }: Fields) => `${words(ACCESS_WORDS[String(access)]) ?? 'Use'} ${placeName(path)}`);
  if (record(network)?.['enabled'] === true) asked.push('Use the network');
  // The two lists and `entries` can name the same place.
  const detail = [...new Set(asked)].join('\n');
  return {
    summary: 'Allow more permissions',
    ...(detail ? { detail, detailKind: 'permissions' } : {}),
    folder: words(params['cwd']),
    reason: words(params['reason']),
  };
}
