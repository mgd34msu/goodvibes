import type { ToolSecretUse } from '@goodvibes/contracts';
import type { CoreToolDefinition } from './index.ts';
import { ONE_USE_SECRET_REF_PREFIX, type OneUseSecretRefStore } from './secret-ref-store.ts';

/** A handle for a typed secret, wherever it stands in an argument. */
const HANDLE_RE = /secret-ref:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g;
const HANDLE_AT_RE = new RegExp(HANDLE_RE.source, 'y');

type Values = ReadonlyMap<string, string>;

export type FilledCall =
  | { readonly ok: true; readonly input: unknown }
  | { readonly ok: false; readonly error: string };

/** Visits every text of a value; `change` can give another text back. */
function mapTexts(value: unknown, change: (text: string) => string): unknown {
  if (typeof value === 'string') return change(value);
  if (Array.isArray(value)) return value.map((item) => mapTexts(item, change));
  if (value === null || typeof value !== 'object') return value;
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, mapTexts(item, change)]));
}

function findHandles(value: unknown): string[] {
  const found = new Set<string>();
  mapTexts(value, (text) => {
    if (text.includes(ONE_USE_SECRET_REF_PREFIX)) for (const [handle] of text.matchAll(HANDLE_RE)) found.add(handle);
    return text;
  });
  return [...found];
}

/**
 * Puts the real values where a call names secrets the person typed. Runs just before the tool does, after
 * the call was approved, so that nothing which shows, stores or judges the call ever has a value in it.
 */
export function fillTypedSecrets(
  tool: Pick<CoreToolDefinition, 'name' | 'riskClass' | 'takesSecrets'>,
  input: unknown,
  store: OneUseSecretRefStore,
  sessionId: string,
): FilledCall {
  const use = tool.takesSecrets;
  // A tool that only reads may well look for the handle itself.
  if (use?.passesOn || (!use && tool.riskClass === 'read')) return { ok: true, input };
  const handles = findHandles(input);
  if (handles.length === 0) return { ok: true, input };
  if (!use) {
    return {
      ok: false,
      error: `${tool.name} can't be given a secret the user typed, so nothing was done. The handle still works: use it in a command, a file, an address to fetch, a field on a browser page, or an MCP tool.`,
    };
  }

  const args = input !== null && typeof input === 'object' && !Array.isArray(input) ? Object.entries(input) : [];
  const elsewhere = use.fields && args.find(([name, value]) => !use.fields?.includes(name) && findHandles(value).length > 0);
  if (elsewhere) {
    return {
      ok: false,
      error: `${tool.name} takes a secret the user typed only in ${use.fields?.map((name) => `\`${name}\``).join(', ')}, not in \`${elsewhere[0]}\`, so nothing was done. The handle still works.`,
    };
  }

  const taken = store.takeForCall(handles, {
    sessionId,
    toolName: tool.name,
    goesTo: (host) => use.goesTo?.(input, host) ?? false,
  });
  if (!taken.ok) {
    const next = taken.reason === 'host-mismatch'
      ? ` This call doesn't go to that host, or doesn't say where it goes. The handle still works.`
      : taken.reason === 'tool-mismatch'
        ? ' The handle still works there.'
        : ' A handle works once and for a few minutes: ask for the secret again with request_user_secret.';
    return { ok: false, error: `${taken.error}${next}` };
  }

  const valueOf = (handle: string): string => taken.values.get(handle) ?? handle;
  const written = {
    asItIs: (text: string) => text.replace(HANDLE_RE, valueOf),
    address: (text: string) => text.replace(HANDLE_RE, (handle) => encodeURIComponent(valueOf(handle))),
    template: (text: string) => text.replace(HANDLE_RE, (handle) => valueOf(handle).replaceAll('$', () => '$$')),
    shell: (text: string) => fillShellCommand(text, taken.values, (handle, form) => store.alsoHide(handle, form)),
  };
  return {
    ok: true,
    input: args.length > 0
      ? Object.fromEntries(args.map(([name, value]) => [name, mapTexts(value, written[use.writtenAs?.(name, input) ?? 'asItIs'])]))
      : mapTexts(input, written.asItIs),
  };
}

/** What the text at some place of a shell command belongs to, which says how a value has to be written there. */
type ShellPlace = 'command' | 'single' | 'double' | 'escaped' | 'comment';

const IN_SHELL: Readonly<Record<ShellPlace, (value: string) => string>> = {
  command: (value) => `'${value.replaceAll("'", `'\\''`)}'`,
  single: (value) => value.replaceAll("'", `'\\''`),
  double: (value) => value.replace(/[\\"$`]/g, '\\$&'),
  escaped: (value) => value.replace(/[\\']/g, '\\$&'),
  comment: () => '',
};

/** What is open at some place of a shell command, and what closes it. */
interface OpenPart {
  readonly place: ShellPlace;
  readonly end: string;
  /** Between `((` and `))`, where `<<` moves bits and starts no document. */
  readonly isSum?: boolean;
  /** How many `case` wait for their `esac`: a `)` after a pattern closes nothing. */
  cases?: number;
}

const CASE_RE = /case[ \t]+(?:"[^"\n]*"|'[^'\n]*'|[^\s;&|()<>"'])+\s+in(?=\s)/y;
const ESAC_RE = /esac(?![\w-])/y;

/**
 * Writes values into a shell command so that a program gets exactly the value, whatever quotes, dollar signs
 * or spaces are in it, and none of it is ever run. `wrote` is told how each value ended up in the command.
 */
export function fillShellCommand(command: string, values: Values, wrote?: (handle: string, form: string) => void): string {
  const base: OpenPart = { place: 'command', end: '' };
  const open: OpenPart[] = [base];
  const documents: { readonly end: string; readonly asIs: boolean; readonly tabs: boolean }[] = [];
  let out = '';
  let at = 0;
  const copy = (length: number): void => {
    out += command.slice(at, at + length);
    at += length;
  };
  const write = (handle: string, form: string): string => {
    wrote?.(handle, form);
    return form;
  };

  const isWordStart = (): boolean => /^$|[\s;&|()`]/.test(command[at - 1] ?? '');
  const isAt = (pattern: RegExp): boolean => {
    pattern.lastIndex = at;
    return pattern.test(command);
  };

  while (at < command.length) {
    const part = open.at(-1) ?? base;
    const { place, end } = part;
    HANDLE_AT_RE.lastIndex = at;
    const handle = command.startsWith(ONE_USE_SECRET_REF_PREFIX, at) ? HANDLE_AT_RE.exec(command)?.[0] : undefined;
    const value = handle === undefined ? undefined : values.get(handle);
    if (handle !== undefined && value !== undefined) {
      out += write(handle, IN_SHELL[place](value));
      at += handle.length;
      continue;
    }

    const char = command[at] ?? '';
    if (char === end && !(char === ')' && part.cases)) {
      open.pop();
      if (place === 'comment') continue;
      copy(1);
    } else if (place === 'single' || place === 'comment') {
      copy(1);
    } else if (char === '\\') {
      copy(2);
    } else if (place === 'escaped') {
      copy(1);
    } else if (char === '`') {
      open.push({ place: 'command', end: '`' });
      copy(1);
    } else if (command.startsWith('$(', at)) {
      open.push({ place: 'command', end: ')' });
      copy(2);
    } else if (place === 'double') {
      copy(1);
    } else if (char === '"') {
      open.push({ place: 'double', end: '"' });
      copy(1);
    } else if (command.startsWith("$'", at)) {
      open.push({ place: 'escaped', end: "'" });
      copy(2);
    } else if (char === "'") {
      open.push({ place: 'single', end: "'" });
      copy(1);
    } else if (char === '(') {
      open.push({ place: 'command', end: ')', isSum: part.isSum || command[at - 1] === '(' });
      copy(1);
    } else if (char === '#' && isWordStart()) {
      open.push({ place: 'comment', end: '\n' });
      copy(1);
    } else if (command.startsWith('<<<', at)) {
      copy(3);
    } else if (command.startsWith('<<', at) && !part.isSum) {
      const document = /^<<(-?)[ \t]*(?:'([^'\n]*)'|"([^"\n]*)"|((?:\\?[^\s;&|<>()'"\\])+))/.exec(command.slice(at, at + 300));
      if (document) {
        const [, dash, single, double, bare = ''] = document;
        documents.push({ end: single ?? double ?? bare.replaceAll('\\', ''), asIs: !bare || bare.includes('\\'), tabs: dash === '-' });
      }
      copy(document?.[0].length ?? 2);
    } else if (char === '\n' && documents.length > 0) {
      copy(1);
      for (const { end: last, asIs, tabs } of documents.splice(0)) {
        while (at < command.length) {
          const stop = command.indexOf('\n', at);
          const line = command.slice(at, stop < 0 ? undefined : stop + 1);
          at += line.length;
          out += line.replace(HANDLE_RE, (name) => {
            const typed = values.get(name);
            return typed === undefined ? name : write(name, asIs ? typed : typed.replace(/[\\$`]/g, '\\$&'));
          });
          const text = line.replace(/\n$/, '');
          if ((tabs ? text.replace(/^\t+/, '') : text) === last) break;
        }
      }
    } else {
      if (isWordStart()) {
        if (isAt(CASE_RE)) part.cases = (part.cases ?? 0) + 1;
        else if (part.cases && isAt(ESAC_RE)) part.cases -= 1;
      }
      copy(1);
    }
  }
  return out;
}

const ADDRESS_HOST_RE = /\b[a-z][a-z0-9+.-]*:\/\/(?:[^\s'"/@]*@)?(\[[^\]\s]*\]|[^\s'"/:?#)]+)/gi;

/** Whether a command goes to a host: every address in it has that host, or, with no address, it names the host. */
function commandGoesTo(command: string, host: string): boolean {
  const hosts = [...command.matchAll(ADDRESS_HOST_RE)].map(([, found = '']) => found.replace(/^\[|\]$/g, '').toLowerCase());
  if (hosts.length > 0) return hosts.every((found) => found === host);
  return new RegExp(`(?<![\\w.-])${host.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\w-]|\\.\\w)`, 'i').test(command);
}

export function addressGoesTo(address: unknown, host: string): boolean {
  return typeof address === 'string' && URL.canParse(address)
    && new URL(address).hostname.replace(/^\[|\]$/g, '').toLowerCase() === host;
}

const argument = (input: unknown, name: string): unknown =>
  (input !== null && typeof input === 'object' ? Object.entries(input).find(([key]) => key === name)?.[1] : undefined);

/** For the tools that run a shell command. */
export const COMMAND_TAKES_SECRETS: ToolSecretUse = {
  fields: ['command'],
  writtenAs: () => 'shell',
  goesTo: (input, host) => {
    const command = argument(input, 'command');
    return typeof command === 'string' && commandGoesTo(command, host);
  },
};

/** For the tools that open the address in their `url`. */
export const URL_TAKES_SECRETS: ToolSecretUse = {
  fields: ['url'],
  writtenAs: () => 'address',
  goesTo: (input, host) => addressGoesTo(argument(input, 'url'), host),
};

/** For the tools that change a part of a file. With a regular expression, `$1` in the replacement stands for what was found. */
export const EDIT_TAKES_SECRETS: ToolSecretUse = {
  fields: ['target', 'replacement', 'edits'],
  writtenAs: (name, input) => (name === 'replacement' && argument(input, 'mode') === 'regex' ? 'template' : undefined),
};
