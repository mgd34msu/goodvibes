import { firstChars, type RiskClass } from '@goodvibes/contracts';
import { extractCommandCandidatesFromRawInput, ownsItsInput, walkInput } from '@goodvibes/policy';

/** What a program's approval request says about the call: the commands, paths and risk in it. */

export type HarnessApprovalKind = 'command' | 'file-change' | 'permissions' | 'tool';

const HARNESS_COMMAND_INPUT_KEYS: ReadonlySet<string> = new Set([
  'command',
  'commandText',
  'command_text',
  'cmd',
  'script',
  'argv',
  'args',
  'cmd_base64',
  'commands',
]);

/**
 * Inspect a harness approval payload for unverifiable/malformed/missing shell commands so
 * polymorphic or empty command payloads fail closed before ever reaching `yolo` or `jev-decides`.
 * Accepts both non-empty string commands AND valid non-empty `string[]` argv arrays (e.g. Codex `app-server`).
 */
function hasNonEmptyStringField(obj: Readonly<Record<string, unknown>>, key: string): boolean {
  const val = obj[key];
  return typeof val === 'string' && val.trim().length > 0;
}

/**
 * Built-in GoodVibes `riskClass: 'exec'` tools whose executable payload is a structured
 * non-shell schema (QuickJS/Python code, REPL expression, subagent prompt, workflow ID,
 * or `bg_exec` and `ssh_exec` inspection/stop actions) rather than a shell `command` string.
 * External shell wrappers and unknown `exec` tools remain strictly bound to command verification.
 */
function isVerifiedNonShellExecTool(
  toolName: string,
  kind: HarnessApprovalKind | undefined,
  acpKind: string | undefined,
  rawInput: Readonly<Record<string, unknown>>,
): boolean {
  if (kind === 'command') return false;
  const acpLower = (acpKind ?? '').toLowerCase();
  if (acpLower === 'execute' || acpLower === 'commandexecution') return false;
  switch (toolName) {
    case 'codemode':
    case 'python_ptc':
      return hasNonEmptyStringField(rawInput, 'code');
    case 'repl': {
      const mode = rawInput['mode'];
      if (mode === 'history') return true;
      return (mode === 'eval' || mode === undefined) && hasNonEmptyStringField(rawInput, 'expression');
    }
    case 'delegate':
      return hasNonEmptyStringField(rawInput, 'prompt');
    case 'bg_exec':
    case 'ssh_exec': {
      const action = rawInput['action'];
      return action === 'list' || action === 'output' || action === 'stop';
    }
    case 'workflows_run':
      return hasNonEmptyStringField(rawInput, 'workflowId');
    default:
      return false;
  }
}

export function detectUnverifiableCommand(
  toolNameOrReq:
    | string
    | {
        readonly toolName: string;
        readonly riskClass?: RiskClass | undefined;
        readonly kind?: HarnessApprovalKind | undefined;
        readonly acpKind?: string | undefined;
        readonly command?: string | undefined;
        readonly rawInput?: Readonly<Record<string, unknown>> | undefined;
        readonly ownsItsInput?: boolean | undefined;
      },
  commandArg?: string | undefined,
  rawInputArg?: Readonly<Record<string, unknown>>,
): string | undefined {
  const req = typeof toolNameOrReq === 'string'
    ? { toolName: toolNameOrReq, command: commandArg, rawInput: rawInputArg }
    : toolNameOrReq;
  if (ownsItsInput(req)) return undefined;
  const isShellLike =
    req.riskClass === 'exec'
    || req.kind === 'command'
    || (req.acpKind ?? '').toLowerCase() === 'execute'
    || (req.acpKind ?? '').toLowerCase() === 'commandexecution'
    || /^(?:exec|bash|shell|sh|run_command|command|terminal|execute|command[_-]?exec(?:ution)?)$/i.test(req.toolName);

  const rawInput = req.rawInput;
  const isValidArgvArray = (val: unknown): boolean =>
    Array.isArray(val)
    && val.length > 0
    && typeof val[0] === 'string'
    && val[0].trim().length > 0
    && val.every((el) => typeof el === 'string');
  const isPlainObj = (val: unknown): val is Readonly<Record<string, unknown>> => {
    if (val === null || typeof val !== 'object' || Array.isArray(val)) return false;
    const proto: unknown = Object.getPrototypeOf(val);
    return proto === Object.prototype || proto === null;
  };
  const isValidArgsTail = (val: unknown): boolean =>
    Array.isArray(val) && val.every((el) => typeof el === 'string');
  const nestedCommandContainerKeys = new Set([
    'command',
    'commandText',
    'command_text',
    'cmd',
    'script',
    'argv',
    'args',
    'cmd_base64',
    'commands',
    'cwd',
    'working_dir',
    'workingDirectory',
    'env',
    'metadata',
    'subject',
  ]);

  if (rawInput) {
    let foundValidCommand = Boolean(req.command && req.command.trim());
    const inspectContainer = (
      obj: Readonly<Record<string, unknown>>,
      prefix: string,
      options?: {
        readonly allowCommandsArray?: boolean | undefined;
        readonly allowNestedMetadata?: boolean | undefined;
        readonly requireBaseCommand?: boolean | undefined;
        readonly requireBaseCommandForArgs?: boolean | undefined;
      },
    ): string | undefined => {
      const allowCommandsArray = options?.allowCommandsArray !== false;
      const allowNestedMetadata = options?.allowNestedMetadata === true;
      const requireBaseCommand = options?.requireBaseCommand === true;
      const requireBaseCommandForArgs = options?.requireBaseCommandForArgs === true;
      let hasBaseCommandInObj = false;
      let hasAnyCommandInObj = false;
      if (!allowNestedMetadata) {
        for (const nestedKey of ['metadata', 'subject'] as const) {
          if (nestedKey in obj && obj[nestedKey] !== undefined) {
            const nested = obj[nestedKey];
            if (!isPlainObj(nested)) {
              return `Malformed nested "${prefix}${nestedKey}" in ${req.toolName} payload`;
            }
            for (const key of nestedCommandContainerKeys) {
              if (key in nested && nested[key] !== undefined) {
                return `Nested "${prefix}${nestedKey}.${key}" is not verifiable in ${req.toolName} payload`;
              }
            }
          }
        }
      }
      for (const dirKey of ['cwd', 'working_dir', 'workingDirectory'] as const) {
        if (dirKey in obj && obj[dirKey] !== undefined) {
          const val = obj[dirKey];
          if (typeof val !== 'string' || !val.trim()) {
            return `Non-string or empty "${prefix}${dirKey}" field (${typeof val}) in ${req.toolName} payload`;
          }
        }
      }
      for (const key of ['command', 'commandText', 'command_text', 'cmd', 'script']) {
        if (key in obj && obj[key] !== undefined) {
          const val = obj[key];
          if (typeof val === 'string') {
            if (!val.trim()) return `Empty "${prefix}${key}" string in ${req.toolName} payload`;
            foundValidCommand = true;
            hasAnyCommandInObj = true;
            if (key === 'command' || key === 'commandText' || key === 'command_text' || key === 'cmd') {
              hasBaseCommandInObj = true;
            }
          } else if ((key === 'command' || key === 'cmd') && Array.isArray(val)) {
            if (!isValidArgvArray(val)) {
              return `Malformed "${prefix}${key}" argv array in ${req.toolName} payload`;
            }
            foundValidCommand = true;
            hasAnyCommandInObj = true;
            hasBaseCommandInObj = true;
          } else {
            return `Non-string "${prefix}${key}" field (${typeof val}) in ${req.toolName} payload`;
          }
        }
      }
      if ('argv' in obj && obj['argv'] !== undefined) {
        if (!isValidArgvArray(obj['argv'])) {
          return `Malformed "${prefix}argv" array in ${req.toolName} payload`;
        }
        foundValidCommand = true;
        hasAnyCommandInObj = true;
        hasBaseCommandInObj = true;
      }
      if ('args' in obj && obj['args'] !== undefined) {
        if (!isValidArgsTail(obj['args'])) {
          return `Malformed "${prefix}args" array in ${req.toolName} payload`;
        }
        const argsArr = obj['args'] as string[];
        if (
          argsArr.length > 0
          && !hasBaseCommandInObj
          && (requireBaseCommand || requireBaseCommandForArgs || !(req.command && req.command.trim()))
        ) {
          return `Orphan "${prefix}args" array without verifiable base command in ${req.toolName} payload`;
        }
      }
      if ('cmd_base64' in obj && obj['cmd_base64'] !== undefined) {
        if (typeof obj['cmd_base64'] !== 'string' || !obj['cmd_base64'].trim()) {
          return `Malformed "${prefix}cmd_base64" field in ${req.toolName} payload`;
        }
        const compactB64 = obj['cmd_base64'].replace(/\s+/g, '');
        if (
          compactB64.length === 0
          || compactB64.length % 4 !== 0
          || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(compactB64)
        ) {
          return `Non-base64 "${prefix}cmd_base64" field in ${req.toolName} payload`;
        }
        const rawBytes = Buffer.from(compactB64, 'base64');
        if (rawBytes.includes(0)) {
          return `NUL-byte "${prefix}cmd_base64" command in ${req.toolName} payload`;
        }
        const decoded = rawBytes.toString('utf8').trim();
        if (!decoded) {
          return `Empty decoded "${prefix}cmd_base64" command in ${req.toolName} payload`;
        }
        foundValidCommand = true;
        hasAnyCommandInObj = true;
      }
      if ('commands' in obj && obj['commands'] !== undefined) {
        if (!allowCommandsArray) {
          return `Nested "${prefix}commands" array is not verifiable in ${req.toolName} payload`;
        }
        const list = obj['commands'];
        if (!Array.isArray(list) || list.length === 0) {
          return `Malformed "${prefix}commands" array in ${req.toolName} payload`;
        }
        for (let ci = 0; ci < list.length; ci += 1) {
          const item = list[ci];
          if (typeof item === 'string') {
            if (!item.trim()) {
              return `Empty "${prefix}commands[${ci}]" string in ${req.toolName} payload`;
            }
            foundValidCommand = true;
            hasAnyCommandInObj = true;
          } else if (Array.isArray(item)) {
            if (!isValidArgvArray(item)) {
              return `Malformed "${prefix}commands[${ci}]" argv array in ${req.toolName} payload`;
            }
            foundValidCommand = true;
            hasAnyCommandInObj = true;
          } else if (isPlainObj(item)) {
            const entryErr = inspectContainer(item, `${prefix}commands[${ci}].`, {
              allowCommandsArray: false,
              allowNestedMetadata: false,
              requireBaseCommand: true,
            });
            if (entryErr) return entryErr;
            hasAnyCommandInObj = true;
          } else {
            return `Malformed "${prefix}commands[${ci}]" element (${item === null ? 'null' : typeof item}) in ${req.toolName} payload`;
          }
        }
      }
      if (requireBaseCommand && !hasAnyCommandInObj) {
        return `Unsupported or empty command entry object at "${prefix.replace(/\.$/, '')}" in ${req.toolName} payload`;
      }
      return undefined;
    };
    const topErr = inspectContainer(rawInput, '', { allowNestedMetadata: true });
    if (topErr) return topErr;
    for (const nestedKey of ['metadata', 'subject'] as const) {
      if (nestedKey in rawInput && rawInput[nestedKey] !== undefined && rawInput[nestedKey] !== null) {
        const nested = rawInput[nestedKey];
        if (Array.isArray(nested) || (typeof nested === 'object' && !isPlainObj(nested))) {
          return `Malformed "${nestedKey}" in ${req.toolName} payload`;
        }
        if (isPlainObj(nested)) {
          const nestedErr = inspectContainer(nested, `${nestedKey}.`, {
            allowNestedMetadata: false,
            requireBaseCommandForArgs: true,
          });
          if (nestedErr) return nestedErr;
        } else if (isShellLike) {
          return `Malformed "${nestedKey}" (${typeof nested}) in ${req.toolName} payload`;
        }
      }
    }
    // The commands of the outer objects are inspected above. One further in is read by nobody.
    const findNestedCommand = (obj: Readonly<Record<string, unknown>>, place: string): string | undefined => {
      for (const [key, value] of Object.entries(obj)) {
        const at = `${place}${key}`;
        let nestedAt: string | undefined;
        if (key === 'commands' && Array.isArray(value)) {
          for (const item of value) if (isPlainObj(item)) nestedAt ??= findNestedCommand(item, `${at}.`);
        } else if (place === '' && (key === 'metadata' || key === 'subject')) {
          if (isPlainObj(value)) nestedAt = findNestedCommand(value, `${at}.`);
        } else {
          nestedAt = walkInput(value, at, (node, where, into) => {
            for (const name of HARNESS_COMMAND_INPUT_KEYS) {
              if (Object.hasOwn(node, name) && node[name] !== undefined) return `${where}.${name}`;
            }
            for (const [name, inner] of Object.entries(node)) into(inner, `${where}.${name}`);
            return undefined;
          });
        }
        if (nestedAt !== undefined) return nestedAt;
      }
      return undefined;
    };
    const nestedCommandAt = findNestedCommand(rawInput, '');
    if (nestedCommandAt !== undefined) return `Nested "${nestedCommandAt}" is not verifiable in ${req.toolName} payload`;
    if (isShellLike && !foundValidCommand) {
      if (isVerifiedNonShellExecTool(req.toolName, req.kind, req.acpKind, rawInput)) {
        return undefined;
      }
      return `Missing verifiable command string in ${req.toolName} payload`;
    }
    return undefined;
  }

  if (!isShellLike) return undefined;

  // Even without rawInput, an exec/command call with an empty/missing command string cannot be verified
  if (!req.command || !req.command.trim()) {
    return `Missing verifiable command string for ${req.toolName}`;
  }
  return undefined;
}

export interface HarnessApprovalTargets {
  readonly commands: readonly string[];
  readonly primaryCommand?: string | undefined;
  readonly targetPaths: readonly string[];
  readonly normalizedRawInput?: Readonly<Record<string, unknown>> | undefined;
  readonly unverifiableReason?: string | undefined;
}

function shellQuoteArgv(argv: readonly string[]): string {
  return argv
    .map((arg) => {
      if (arg === '') return "''";
      if (/^[A-Za-z0-9_./:@%+=,-]+$/.test(arg)) return arg;
      return `'${arg.replace(/'/g, "'\\''")}'`;
    })
    .join(' ');
}

function isPlainRecord(val: unknown): val is Readonly<Record<string, unknown>> {
  if (val === null || typeof val !== 'object' || Array.isArray(val)) return false;
  const proto: unknown = Object.getPrototypeOf(val);
  return proto === Object.prototype || proto === null;
}

function getValidCompanionArgs(val: unknown): readonly string[] | undefined {
  if (!Array.isArray(val) || val.length === 0) return undefined;
  if (!val.every((el) => typeof el === 'string')) return undefined;
  return val as readonly string[];
}

function copyCwdFields(obj: Readonly<Record<string, unknown>>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const k of ['cwd', 'working_dir', 'workingDirectory'] as const) {
    const v = obj[k];
    if (typeof v === 'string' && v.trim()) out[k] = v;
  }
  return out;
}

/**
 * Canonical command & path extractor shared across ALL external CLI harnesses (`claude-code`,
 * `codex`, `opencode`, `muse`, `acp`) so every driver speaks ONE policy extraction contract.
 * Delegates shell command extraction to `@goodvibes/policy`'s `extractCommandCandidatesFromRawInput`
 * (covering `command`, `cmd`, `script`, `commands`, `argv`, `args`, `cmd_base64`, `metadata`, `subject`)
 * and extracts every file/directory target (`path`, `file_path`, `grantRoot`, `permissions.fileSystem`,
 * `subject.path`, `locations`, `edits`, `file_ops`, `cwd`, `working_dir`, `workingDirectory`).
 */
/**
 * Extract harness-specific command fields (such as Muse MSP's `commandText` / `command_text`,
 * including companion `args`) across top-level, `metadata`, `subject`, and `commands[]`
 * containers so every driver enforces `checkNeverRun`, `reachesProductPastGate`, `PolicyGate`,
 * and risk promotion uniformly.
 */
function extractExtraCommandTextCandidates(
  rawInput?: Readonly<Record<string, unknown>>,
): string[] {
  if (!rawInput) return [];
  const out: string[] = [];
  const addStr = (s: string): void => {
    const t = s.trim();
    if (t && !out.includes(t)) out.push(t);
  };
  const addWithArgs = (val: unknown, companionArgs?: readonly string[]): void => {
    if (typeof val !== 'string') return;
    const trimmed = val.trim();
    if (!trimmed) return;
    if (companionArgs && companionArgs.length > 0) {
      addStr(shellQuoteArgv([trimmed, ...companionArgs]));
      if (/\s/.test(trimmed)) {
        addStr(`${trimmed} ${shellQuoteArgv(companionArgs)}`);
        addStr(trimmed);
      }
    } else {
      addStr(trimmed);
    }
  };
  const visit = (
    obj: Readonly<Record<string, unknown>>,
    allowNested: boolean,
    allowCommandsArray: boolean,
  ): void => {
    const companionArgs = getValidCompanionArgs(obj['args']);
    addWithArgs(obj['commandText'], companionArgs);
    addWithArgs(obj['command_text'], companionArgs);
    if (allowCommandsArray && Array.isArray(obj['commands'])) {
      for (const item of obj['commands'] as unknown[]) {
        if (isPlainRecord(item)) {
          visit(item, false, false);
        }
      }
    }
    if (allowNested) {
      for (const nestedKey of ['metadata', 'subject'] as const) {
        const nested = obj[nestedKey];
        if (isPlainRecord(nested)) {
          visit(nested, false, true);
        }
      }
    }
  };
  visit(rawInput, true, true);
  return out;
}

/**
 * Normalize harness-specific `commandText` / `command_text` (+ companion `args` / `cwd`) fields
 * into standard `command` / `commands` fields so `@goodvibes/policy`'s `PolicyGate.evaluate`,
 * `checkNeverRun`, and `reachesProductPastGate` inspect EVERY command uniformly — including
 * secondary `commandText` values and `commands[]` items that carry `commandText` + `args`.
 * Returns `rawInput` unchanged when no `commandText`/`command_text` strings are present.
 */
export function normalizeHarnessRawInputForPolicy(
  rawInput?: Readonly<Record<string, unknown>>,
): Readonly<Record<string, unknown>> | undefined {
  if (!rawInput) return rawInput;
  const makeExtraEntry = (
    text: string,
    companionArgs: readonly string[] | undefined,
    cwdFields: Record<string, string>,
  ): string | Record<string, unknown> => {
    if ((companionArgs && companionArgs.length > 0) || Object.keys(cwdFields).length > 0) {
      return {
        ...cwdFields,
        command: text,
        ...(companionArgs && companionArgs.length > 0 ? { args: [...companionArgs] } : {}),
      };
    }
    return text;
  };
  const getOwnTexts = (obj: Readonly<Record<string, unknown>>): string[] => {
    const texts: string[] = [];
    for (const k of ['commandText', 'command_text'] as const) {
      const v = obj[k];
      if (typeof v === 'string' && v.trim()) {
        const t = v.trim();
        if (!texts.includes(t)) texts.push(t);
      }
    }
    return texts;
  };
  const hasStandardBase = (obj: Readonly<Record<string, unknown>>): boolean =>
    ('command' in obj && obj['command'] !== undefined)
    || ('cmd' in obj && obj['cmd'] !== undefined)
    || ('argv' in obj && obj['argv'] !== undefined);

  const normalizeContainer = (
    obj: Readonly<Record<string, unknown>>,
    allowNested: boolean,
  ): { readonly value: Readonly<Record<string, unknown>>; readonly changed: boolean } => {
    let changed = false;
    let clone: Record<string, unknown> | undefined;
    const ensureClone = (): Record<string, unknown> => {
      if (!clone) {
        clone = { ...obj };
        changed = true;
      }
      return clone;
    };

    const extraCommandEntries: Array<string | Record<string, unknown>> = [];
    const ownTexts = getOwnTexts(obj);
    const companionArgs = getValidCompanionArgs(obj['args']);
    const cwdFields = copyCwdFields(obj);

    if (ownTexts.length > 0) {
      if (!hasStandardBase(obj)) {
        const target = ensureClone();
        target['command'] = ownTexts[0];
        for (let i = 1; i < ownTexts.length; i += 1) {
          extraCommandEntries.push(makeExtraEntry(ownTexts[i]!, companionArgs, cwdFields));
        }
      } else {
        for (const text of ownTexts) {
          extraCommandEntries.push(makeExtraEntry(text, companionArgs, cwdFields));
        }
      }
    }

    if (Array.isArray(obj['commands'])) {
      const origList = obj['commands'] as unknown[];
      let listChanged = false;
      const newList: unknown[] = [];
      for (const item of origList) {
        if (isPlainRecord(item)) {
          const itemTexts = getOwnTexts(item);
          if (itemTexts.length > 0) {
            const itemArgs = getValidCompanionArgs(item['args']);
            const itemCwds = copyCwdFields(item);
            if (!hasStandardBase(item)) {
              newList.push({ ...item, command: itemTexts[0] });
              for (let i = 1; i < itemTexts.length; i += 1) {
                newList.push(makeExtraEntry(itemTexts[i]!, itemArgs, itemCwds));
              }
            } else {
              newList.push(item);
              for (const text of itemTexts) {
                newList.push(makeExtraEntry(text, itemArgs, itemCwds));
              }
            }
            listChanged = true;
            continue;
          }
        }
        newList.push(item);
      }
      if (extraCommandEntries.length > 0) {
        newList.push(...extraCommandEntries);
        listChanged = true;
      }
      if (listChanged) {
        ensureClone()['commands'] = newList;
      }
    } else if (extraCommandEntries.length > 0 && !('commands' in obj && obj['commands'] !== undefined)) {
      ensureClone()['commands'] = extraCommandEntries;
    }

    if (allowNested) {
      for (const nestedKey of ['metadata', 'subject'] as const) {
        const nested = obj[nestedKey];
        if (isPlainRecord(nested)) {
          const nestedRes = normalizeContainer(nested, false);
          if (nestedRes.changed) {
            ensureClone()[nestedKey] = nestedRes.value;
          }
        }
      }
    }

    return { value: clone ?? obj, changed };
  };

  return normalizeContainer(rawInput, true).value;
}

function decodePatchHeaderPath(raw: string): { readonly decoded: string; readonly wasQuotedOrEscaped: boolean } {
  const trimmed = raw.trim();
  let inner: string | null = null;
  if (trimmed.length >= 2 && trimmed.startsWith('"')) {
    let closeIdx = -1;
    for (let j = 1; j < trimmed.length; j += 1) {
      if (trimmed[j] === '\\' && j + 1 < trimmed.length) {
        j += 1;
        continue;
      }
      if (trimmed[j] === '"') {
        closeIdx = j;
        break;
      }
    }
    if (closeIdx > 0 && (closeIdx === trimmed.length - 1 || /\s/.test(trimmed[closeIdx + 1]!))) {
      inner = trimmed.slice(1, closeIdx);
    }
  }
  if (inner === null) {
    if (trimmed.includes('"')) {
      return { decoded: trimmed.replace(/"/g, ''), wasQuotedOrEscaped: true };
    }
    return { decoded: trimmed, wasQuotedOrEscaped: false };
  }
  let out = '';
  for (let i = 0; i < inner.length; i += 1) {
    const ch = inner[i]!;
    if (ch !== '\\' || i + 1 >= inner.length) {
      out += ch;
      continue;
    }
    const next = inner[i + 1]!;
    if (next >= '0' && next <= '7') {
      const octMatch = /^[0-7]{1,3}/.exec(inner.slice(i + 1));
      if (octMatch) {
        out += String.fromCharCode(parseInt(octMatch[0], 8));
        i += octMatch[0].length;
        continue;
      }
    }
    if (next === 'x' && i + 3 < inner.length && /^[0-9a-fA-F]{2}$/.test(inner.slice(i + 2, i + 4))) {
      out += String.fromCharCode(parseInt(inner.slice(i + 2, i + 4), 16));
      i += 3;
      continue;
    }
    if (next === 'u' && i + 5 < inner.length && /^[0-9a-fA-F]{4}$/.test(inner.slice(i + 2, i + 6))) {
      out += String.fromCharCode(parseInt(inner.slice(i + 2, i + 6), 16));
      i += 5;
      continue;
    }
    switch (next) {
      case 'n': out += '\n'; break;
      case 'r': out += '\r'; break;
      case 't': out += '\t'; break;
      case '"': out += '"'; break;
      case '\\': out += '\\'; break;
      default: out += next; break;
    }
    i += 1;
  }
  return { decoded: out, wasQuotedOrEscaped: true };
}

function splitDiffGitTokens(rest: string): string[] {
  const tokens: string[] = [];
  let i = 0;
  while (i < rest.length) {
    while (i < rest.length && /\s/.test(rest[i]!)) i += 1;
    if (i >= rest.length) break;
    if (rest[i] === '"') {
      let j = i + 1;
      while (j < rest.length) {
        if (rest[j] === '\\' && j + 1 < rest.length) {
          j += 2;
          continue;
        }
        if (rest[j] === '"') {
          j += 1;
          break;
        }
        j += 1;
      }
      tokens.push(rest.slice(i, j));
      i = j;
    } else {
      let j = i;
      while (j < rest.length && !/\s/.test(rest[j]!)) j += 1;
      tokens.push(rest.slice(i, j));
      i = j;
    }
  }
  return tokens;
}

const STRICT_ISO_DIFF_TIMESTAMP_RE =
  /\s+\d{4}-\d{2}-\d{2}(?:[T\s]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:\s*(?:Z|[+-]\d{2}:?\d{2}|[A-Z]{2,5}))?)?$/;
const STRICT_CTIME_DIFF_TIMESTAMP_RE =
  /\s+(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun),?\s+(?:(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)\s+\d{1,2}|\d{1,2}\s+(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec))\s+(?:\d{2}:\d{2}:\d{2}(?:\.\d+)?\s+\d{4}|\d{4}\s+\d{2}:\d{2}:\d{2}(?:\.\d+)?)(?:\s+(?:[A-Z]{2,5}|[+-]\d{2}:?\d{2}))?$/i;

const HARNESS_PATCH_PAYLOAD_KEYS = [
  'patch',
  'patches',
  'patchText',
  'patch_text',
  'unifiedDiff',
  'unified_diff',
  'diff',
] as const;

const HARNESS_PATCH_PAYLOAD_KEY_SET: ReadonlySet<string> = new Set(HARNESS_PATCH_PAYLOAD_KEYS);

const NESTED_PATCH_TEXT_KEYS: readonly string[] = [
  'diff',
  'content',
  'text',
  'patchText',
  'patch_text',
  'unifiedDiff',
  'unified_diff',
  'body',
  'value',
];

const PATH_KEYS: readonly string[] = [
  'path',
  'file_path',
  'filePath',
  'filepath',
  'file',
  'source',
  'src',
  'from',
  'to',
  'old_path',
  'new_path',
  'oldPath',
  'newPath',
  'target',
  'targetPath',
  'target_path',
  'destination',
  'dest',
  'notebook_path',
  'notebookPath',
  'uri',
  'fileUri',
  'file_uri',
  'directory',
  'dir',
  'cwd',
  'working_dir',
  'workingDirectory',
  'grantRoot',
  'grant_root',
  'root',
  'basePath',
  'base_path',
  'search_path',
  'searchPath',
  'folder',
  'glob',
];

const PATH_LIST_KEYS: readonly string[] = [
  'paths',
  'files',
  'targets',
  'targetPaths',
  'target_paths',
  'directories',
  'dirs',
  'globs',
];

const isTripleStarHeader = (line: string): boolean => /^\*\*\*[ \t]/.test(line);
const isTripleMinusHeader = (line: string): boolean => /^---[ \t]/.test(line);
const isTriplePlusHeader = (line: string): boolean => /^\+\+\+[ \t]/.test(line);

function stripStrictDiffTimestamp(candidate: string): string {
  return candidate
    .replace(STRICT_ISO_DIFF_TIMESTAMP_RE, '')
    .replace(STRICT_CTIME_DIFF_TIMESTAMP_RE, '')
    .trim();
}

function isSafeDiffHeaderTabMetadata(afterTab: string): boolean {
  const trimmed = afterTab.trim();
  if (!trimmed) return true;
  if (/[\x00-\x1f\x7f]/.test(trimmed)) return false;
  if (trimmed.includes('/') || trimmed.includes('\\') || trimmed.includes('..')) return false;
  return true;
}

/**
 * Unified, fail-closed patch header target path extractor shared across `driver-core`
 * (`approval-router.ts`) and `driver-acp` (`runner-ceiling.ts`).
 *
 * Extracts target paths from `apply_patch` headers, `diff --git`, `rename`/`copy`,
 * `Index:`, context diffs (`*** `/`--- `), and unified diffs (`--- `/`+++ `).
 * - Never drops `+++ ` targets following `*** ` + `--- ` inside `apply_patch` hunks.
 * - For unified/context diff headers without `a/`/`b/`, returns BOTH `-p0` (raw)
 *   and `-p1` (first-component-stripped) interpretations.
 * - Flags quoted/escaped/control-char/tab-smuggled/binary/all-`/dev/null` headers via `unverifiableReason`.
 */
export function parsePatchTargetPaths(
  patchText: string,
): { readonly paths: readonly string[]; readonly unverifiableReason?: string | undefined } {
  if (patchText.includes('\0')) {
    return { paths: [], unverifiableReason: 'NUL byte in patch payload' };
  }
  const normalized = patchText.replace(/\r\n/g, '\n');
  if (!normalized.trim()) {
    return { paths: [] };
  }
  const lines = normalized.split('\n');
  const paths: string[] = [];
  let unverifiableReason: string | undefined;
  let sawHeader = false;
  let sawApplyPatchHeader = false;
  let inApplyPatchHunk = false;

  const pushPath = (p: string): void => {
    const t = p.trim();
    if (t && !paths.includes(t)) paths.push(t);
  };

  /**
   * Returns `'devnull'` if the field explicitly resolved to `/dev/null` (when `allowDevNull`),
   * `'target'` if at least one path target was recorded, or `'error'` if invalid/empty.
   */
  const recordTarget = (
    rawField: string,
    opts?: {
      readonly stripPrefix?: 'a/' | 'b/' | 'ab/' | undefined;
      readonly allowDiffMeta?: boolean | undefined;
      readonly allowDevNull?: boolean | undefined;
    },
  ): 'devnull' | 'target' | 'error' => {
    const stripPrefix = opts?.stripPrefix;
    const allowDiffMeta = opts?.allowDiffMeta === true;
    const allowDevNull = opts?.allowDevNull === true;

    let candidateField = rawField.trim();
    if (!candidateField) {
      unverifiableReason ??= 'Empty target path in patch header';
      return 'error';
    }

    if (allowDiffMeta) {
      const tabIdx = candidateField.indexOf('\t');
      if (tabIdx !== -1) {
        const afterTab = candidateField.slice(tabIdx + 1);
        if (!isSafeDiffHeaderTabMetadata(afterTab)) {
          unverifiableReason ??= `Suspicious tab-delimited suffix in patch header "${firstChars(candidateField, 80)}"`;
          // Still inspect the post-tab segment so product-reach probes see smuggled paths
          const trimmedAfter = afterTab.trim();
          if (trimmedAfter) pushPath(trimmedAfter);
        }
        candidateField = candidateField.slice(0, tabIdx).trim();
      }
    }

    if (!candidateField) {
      unverifiableReason ??= 'Empty target path in patch header';
      return 'error';
    }
    if (/[\x00-\x1f\x7f]/.test(candidateField)) {
      unverifiableReason ??= `Control character in patch header path "${firstChars(candidateField, 80)}"`;
      for (const seg of candidateField.split(/[\x00-\x1f\x7f]+/)) {
        const st = seg.trim();
        if (st && st !== '/dev/null') pushPath(st);
      }
      return 'error';
    }

    if (allowDevNull && candidateField === '/dev/null') return 'devnull';

    const { decoded, wasQuotedOrEscaped } = decodePatchHeaderPath(candidateField);
    if (wasQuotedOrEscaped) {
      unverifiableReason ??= `Quoted or escaped path "${firstChars(candidateField, 80)}" in patch header`;
    }
    if (/[\x00-\x1f\x7f]/.test(decoded)) {
      unverifiableReason ??= `Control character in decoded patch header path "${firstChars(candidateField, 80)}"`;
    }

    const strippedTs = allowDiffMeta ? stripStrictDiffTimestamp(decoded) : decoded.trim();
    if (!strippedTs) {
      unverifiableReason ??= 'Empty target path in patch header';
      return 'error';
    }
    if (allowDevNull && strippedTs === '/dev/null') return 'devnull';

    const matchesStripPrefix = (candidate: string): boolean =>
      stripPrefix === 'ab/'
        ? candidate.startsWith('a/') || candidate.startsWith('b/')
        : Boolean(stripPrefix && candidate.startsWith(stripPrefix));
    if (/\s/.test(strippedTs) && /(?:^|[\\/])\.\.(?:[\\/]|$)/.test(strippedTs)) {
      unverifiableReason ??= `Ambiguous whitespace traversal "${firstChars(strippedTs, 80)}" in patch header`;
      const firstTok = strippedTs.split(/\s+/)[0]?.trim();
      if (firstTok) {
        if (matchesStripPrefix(firstTok)) {
          const s = firstTok.slice(2).trim();
          if (s) pushPath(s);
        }
        pushPath(firstTok);
      }
    }
    if (matchesStripPrefix(strippedTs)) {
      const stripped = strippedTs.slice(2).trim();
      if (!stripped) {
        unverifiableReason ??= `Empty patch path after "${strippedTs.slice(0, 2)}" prefix`;
        return 'error';
      }
      pushPath(stripped);
      const strippedNoLead = stripped.replace(/^[\\/]+/, '').trim();
      if (strippedNoLead && strippedNoLead !== stripped) {
        pushPath(strippedNoLead);
      }
      if (/(?:^|[\\/])\.\.(?:[\\/]|$)/.test(strippedTs)) {
        pushPath(strippedTs);
      }
      return 'target';
    }
    pushPath(strippedTs);
    // For unified/context diff headers without `a/`/`b/`, `git apply` (default `-p1`) and `patch -p1`
    // strip ANY single leading path component. Record `-p0` (raw), raw post-first-separator (for POSIX
    // `patch -p1` on `dir//abs`), and leading-slash-trimmed `-p1` interpretations so neither `writeScope`
    // nor `ProductReachProbe` can be bypassed via prefix stripping.
    if (stripPrefix && !strippedTs.startsWith('/') && !/^[A-Za-z]:[\\/]/.test(strippedTs)) {
      const sepIdx = strippedTs.search(/[\\/]/);
      if (sepIdx > 0) {
        const afterSep = strippedTs.slice(sepIdx + 1).trim();
        if (afterSep) {
          pushPath(afterSep);
        }
        const p1Stripped = afterSep.replace(/^[\\/]+/, '').trim();
        if (p1Stripped) {
          pushPath(p1Stripped);
        }
      }
    }
    return 'target';
  };

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    if (/^GIT binary patch\b/.test(line) || /^Binary files[ \t]/.test(line)) {
      sawHeader = true;
      unverifiableReason ??= 'Unverifiable binary patch payload';
      continue;
    }
    if (/^\*\*\* (?:Begin Patch|End Patch|End of File)\s*$/.test(line)) {
      inApplyPatchHunk = false;
      continue;
    }
    const applyMatch = /^\*\*\* (?:Update File|Add File|Delete File|Move to):(.*)$/.exec(line);
    if (applyMatch) {
      sawHeader = true;
      sawApplyPatchHeader = true;
      inApplyPatchHunk = false;
      recordTarget(applyMatch[1] ?? '', { allowDiffMeta: false, allowDevNull: false });
      continue;
    }
    if (sawApplyPatchHeader && line.startsWith('@@')) {
      inApplyPatchHunk = true;
      continue;
    }
    if (/^\*\*\* \d+(?:,\d+)? \*{4}\s*$/.test(line)) {
      continue;
    }
    if (isTripleStarHeader(line)) {
      // A non-directive `*** ` line is never a valid `apply_patch` hunk line; exit hunk suppression
      // so subsequent `--- `/`+++ ` unified diff headers can never be silently discarded.
      inApplyPatchHunk = false;
      sawHeader = true;
      const oldRes = recordTarget(line.slice(4), { stripPrefix: 'a/', allowDiffMeta: true, allowDevNull: true });
      const nextLine = lines[i + 1];
      const nextNextLine = lines[i + 2];
      // Do NOT consume `nextLine` (`--- `) as a context-diff pair when `lines[i + 2]` is `+++ `
      // (a unified diff header pair); leave `nextLine` for the unified-diff branch on the next iteration.
      if (
        nextLine !== undefined
        && isTripleMinusHeader(nextLine)
        && !(nextNextLine !== undefined && isTriplePlusHeader(nextNextLine))
      ) {
        const newRes = recordTarget(nextLine.slice(4), { stripPrefix: 'b/', allowDiffMeta: true, allowDevNull: true });
        if (oldRes === 'devnull' && newRes === 'devnull') {
          unverifiableReason ??= 'Unverifiable context diff targeting only /dev/null';
        }
        i += 1;
      }
      continue;
    }
    const indexMatch = /^Index:(.*)$/i.exec(line);
    if (indexMatch) {
      sawHeader = true;
      const idxRaw = (indexMatch[1] ?? '').trim();
      if (idxRaw === '/dev/null') {
        unverifiableReason ??= 'Unverifiable Index: /dev/null patch header';
      } else {
        recordTarget(idxRaw, { allowDiffMeta: false, allowDevNull: false });
      }
      continue;
    }
    if (/^diff --git[ \t]/.test(line)) {
      sawHeader = true;
      const rest = line.slice('diff --git '.length);
      const diffGitMatch = /^a\/(\S+)[ \t]+b\/(\S+)$/.exec(rest);
      if (diffGitMatch && !diffGitMatch[1]!.includes('"') && !diffGitMatch[2]!.includes('"')) {
        recordTarget(`a/${diffGitMatch[1]!}`, { stripPrefix: 'a/', allowDiffMeta: false, allowDevNull: false });
        recordTarget(`b/${diffGitMatch[2]!}`, { stripPrefix: 'b/', allowDiffMeta: false, allowDevNull: false });
      } else {
        unverifiableReason ??= `Unverifiable or quoted "diff --git" header "${firstChars(line, 80)}"`;
        const tokens = splitDiffGitTokens(rest);
        if (tokens[0]) recordTarget(tokens[0], { stripPrefix: 'a/', allowDiffMeta: false, allowDevNull: false });
        if (tokens[1]) recordTarget(tokens[1], { stripPrefix: 'b/', allowDiffMeta: false, allowDevNull: false });
      }
      continue;
    }
    const renameMatch = /^(?:rename|copy)[ \t]+(?:from|to)[ \t]+(.+)$/.exec(line);
    if (renameMatch) {
      sawHeader = true;
      recordTarget(renameMatch[1] ?? '', { allowDiffMeta: false, allowDevNull: false });
      continue;
    }
    if (isTripleMinusHeader(line)) {
      const nextLine = lines[i + 1];
      if (nextLine !== undefined && isTriplePlusHeader(nextLine)) {
        sawHeader = true;
        const oldRes = recordTarget(line.slice(4), { stripPrefix: 'a/', allowDiffMeta: true, allowDevNull: true });
        const newRes = recordTarget(nextLine.slice(4), { stripPrefix: 'b/', allowDiffMeta: true, allowDevNull: true });
        if (oldRes === 'devnull' && newRes === 'devnull') {
          unverifiableReason ??= 'Unverifiable unified diff targeting only /dev/null';
        }
        i += 1;
        continue;
      }
      if (nextLine !== undefined && /^\*{15}\s*$/.test(nextLine)) {
        sawHeader = true;
        recordTarget(line.slice(4), { stripPrefix: 'ab/', allowDiffMeta: true, allowDevNull: true });
        continue;
      }
      if (!sawApplyPatchHeader || !inApplyPatchHunk) {
        sawHeader = true;
        recordTarget(line.slice(4), { stripPrefix: 'a/', allowDiffMeta: true, allowDevNull: true });
      }
      continue;
    }
    if (isTriplePlusHeader(line) && (!sawApplyPatchHeader || !inApplyPatchHunk)) {
      sawHeader = true;
      recordTarget(line.slice(4), { stripPrefix: 'b/', allowDiffMeta: true, allowDevNull: true });
    }
  }

  if (!sawHeader && paths.length === 0) {
    unverifiableReason ??= 'Unverifiable patch payload lacking recognizable target file headers';
  }
  return {
    paths,
    ...(unverifiableReason !== undefined ? { unverifiableReason } : {}),
  };
}

export function extractHarnessApprovalTargets(input: {
  readonly toolName: string;
  readonly riskClass?: RiskClass | undefined;
  readonly kind?: HarnessApprovalKind | undefined;
  readonly acpKind?: string | undefined;
  readonly command?: string | undefined;
  readonly rawInput?: Readonly<Record<string, unknown>> | undefined;
  readonly ownsItsInput?: boolean | undefined;
}): HarnessApprovalTargets {
  let unverifiableReason = detectUnverifiableCommand(input);
  const normalizedRawInput = normalizeHarnessRawInputForPolicy(input.rawInput);
  const baseCommands: string[] = [];
  const addBaseCmd = (c: string | undefined): void => {
    const t = c?.trim();
    if (t && !baseCommands.includes(t)) baseCommands.push(t);
  };
  addBaseCmd(input.command);
  for (const c of extractCommandCandidatesFromRawInput(input.rawInput, input.command)) {
    addBaseCmd(c);
  }
  const extraCommands = extractExtraCommandTextCandidates(input.rawInput);
  const commands: string[] = [...baseCommands];
  for (const c of extraCommands) {
    if (!commands.includes(c)) commands.push(c);
  }
  const uncoveredExtra = extraCommands.filter((c) => !baseCommands.includes(c));
  const primaryCommand: string | undefined =
    commands.length === 0
      ? undefined
      : uncoveredExtra.length === 0 || commands.length === 1
        ? commands[0]
        : [commands[0]!, ...uncoveredExtra].join('\n');

  const normalizedTool = input.toolName.trim().toLowerCase();
  const baseTool = normalizedTool.includes(':')
    ? normalizedTool.slice(normalizedTool.lastIndexOf(':') + 1)
    : normalizedTool;
  const skipPatternAsPath = new Set(['grep', 'grep_search', 'ripgrep', 'rg', 'search']).has(baseTool);

  const targetPaths: string[] = [];
  const addPath = (p: unknown): void => {
    if (typeof p === 'string') {
      const t = p.trim();
      if (t && !targetPaths.includes(t)) targetPaths.push(t);
    }
  };
  // Where the input is the tool's own, a `patch` or `diff` can be anything. Paths in it are read all the same.
  const isOwnInput = ownsItsInput(input);
  const pathKeys = skipPatternAsPath ? PATH_KEYS : [...PATH_KEYS, 'pattern'];
  const pathListKeys = skipPatternAsPath ? PATH_LIST_KEYS : [...PATH_LIST_KEYS, 'patterns'];

  /** Adds every path in `from` and says how many there were. `patchDepth` counts the patches around it. */
  const addPathsIn = (from: unknown, patchDepth: number): number => {
    let count = 0;
    const add = (path: unknown): void => {
      if (typeof path !== 'string' || !path.trim()) return;
      addPath(path);
      count += 1;
    };
    walkInput<boolean, never>(from, false, (obj, inPatch, into) => {
      for (const key of pathKeys) add(obj[key]);
      for (const key of pathListKeys) {
        const list = obj[key];
        if (Array.isArray(list)) for (const item of list) add(item);
      }
      const permissions = obj['permissions'];
      for (const fsKey of HARNESS_FS_PERM_KEYS) {
        const granted = isPlainRecord(permissions) ? permissions[fsKey] : undefined;
        if (!isPlainRecord(granted)) continue;
        for (const list of [granted['read'], granted['write']]) if (Array.isArray(list)) for (const item of list) add(item);
      }
      for (const key of HARNESS_PATCH_PAYLOAD_KEYS) {
        const patch = obj[key];
        if (patch === undefined || patch === null) continue;
        if (!isOwnInput) {
          count += addPathsInPatch(key, patch, patchDepth, false);
          continue;
        }
        for (const text of Array.isArray(patch) ? patch : [patch]) {
          if (typeof text === 'string') for (const path of parsePatchTargetPaths(text).paths) add(path);
        }
      }
      if (inPatch) {
        for (const key of NESTED_PATCH_TEXT_KEYS) {
          const text = obj[key];
          if (typeof text === 'string') for (const path of parsePatchTargetPaths(text).paths) add(path);
        }
      }
      for (const [key, inner] of Object.entries(obj)) {
        const isPatch = HARNESS_PATCH_PAYLOAD_KEY_SET.has(key);
        if (isOwnInput || !isPatch) into(inner, isOwnInput && (inPatch || isPatch));
      }
      return undefined;
    });
    return count;
  };
  const addPathsInPatch = (key: string, patch: unknown, patchDepth: number, inArray: boolean): number => {
    if (patchDepth > 4) {
      unverifiableReason ??= `Patch payload "${key}" exceeded nesting depth limit`;
      return 0;
    }
    if (typeof patch === 'string') {
      if (!patch.trim()) {
        if (inArray) unverifiableReason ??= `Empty patch string entry in "${key}" patch array`;
        return 0;
      }
      const parsed = parsePatchTargetPaths(patch);
      for (const path of parsed.paths) addPath(path);
      if (parsed.unverifiableReason) unverifiableReason ??= parsed.unverifiableReason;
      if (inArray && parsed.paths.length === 0) unverifiableReason ??= `Unverifiable patch entry in "${key}" patch array`;
      return parsed.paths.length;
    }
    if (Array.isArray(patch)) {
      let count = 0;
      for (const item of patch) {
        if (typeof item === 'string' || (item !== null && typeof item === 'object')) {
          count += addPathsInPatch(key, item, patchDepth + 1, true);
        } else {
          unverifiableReason ??= `Malformed entry in "${key}" patch array`;
        }
      }
      return count;
    }
    if (typeof patch !== 'object' || patch === null) {
      unverifiableReason ??= `Malformed "${key}" patch payload (${typeof patch})`;
      return 0;
    }
    let count = addPathsIn(patch, patchDepth + 1);
    for (const [textKey, text] of Object.entries(patch)) {
      if (!NESTED_PATCH_TEXT_KEYS.includes(textKey) || HARNESS_PATCH_PAYLOAD_KEY_SET.has(textKey)) continue;
      if (text === undefined || text === null) continue;
      count += addPathsInPatch(key, text, patchDepth + 1, false);
    }
    if (count === 0) unverifiableReason ??= `Unverifiable object entry lacking target paths in "${key}" patch payload`;
    return count;
  };
  addPathsIn(input.rawInput, 0);

  return {
    commands,
    ...(primaryCommand !== undefined ? { primaryCommand } : {}),
    targetPaths,
    ...(normalizedRawInput !== undefined ? { normalizedRawInput } : {}),
    ...(unverifiableReason !== undefined ? { unverifiableReason } : {}),
  };
}

/** Whether a harness `rawInput` carries a shell command, however deep it is nested. */
export function hasRawInputCommandPayload(rawInput: unknown): boolean {
  if (!isPlainRecord(rawInput)) return false;
  return walkInput(rawInput, undefined, (node, _known, into) => {
    for (const k of HARNESS_COMMAND_INPUT_KEYS) {
      if (Object.hasOwn(node, k) && node[k] !== undefined) return true;
    }
    for (const val of Object.values(node)) into(val, undefined);
    return undefined;
  }) === true;
}

const HARNESS_WRITE_PAYLOAD_KEYS = [
  'edits',
  'file_ops',
  'notebook_operations',
  'file_changes',
  'fileChanges',
] as const;
const HARNESS_GRANT_ROOT_KEYS = ['grantRoot', 'grant_root'] as const;
const HARNESS_FS_PERM_KEYS = ['fileSystem', 'filesystem', 'file_system'] as const;

function hasPatchPayload(val: unknown): boolean {
  if (val === null || val === undefined) return false;
  if (Array.isArray(val)) return val.length > 0;
  if (isPlainRecord(val)) return true;
  if (typeof val === 'string') return val.trim().length > 0;
  return true;
}

/**
 * Detect whether a harness approval `rawInput` carries write-granting or file-mutating payloads
 * (`permissions.fileSystem.write`, `edits`, `file_ops`, `notebook_operations`, `file_changes`,
 * `fileChanges`, patch payloads, or malformed `permissions` containers), however deep they are nested,
 * so read/exec/network claims can NEVER smuggle filesystem writes past non-owner, Plan,
 * Ask, Jev, or run-by-itself rails.
 */
export function hasHarnessWritePayload(rawInput: unknown): boolean {
  if (!isPlainRecord(rawInput)) return false;
  return walkInput(rawInput, undefined, (node, _known, into) => {
    if (Object.hasOwn(node, 'permissions') && node['permissions'] !== undefined && node['permissions'] !== null) {
      const perms = node['permissions'];
      if (!isPlainRecord(perms)) return true;
      for (const fsKey of HARNESS_FS_PERM_KEYS) {
        if (!Object.hasOwn(perms, fsKey) || perms[fsKey] === undefined || perms[fsKey] === null) continue;
        const fsPerm = perms[fsKey];
        if (!isPlainRecord(fsPerm)) return true;
        if (Object.hasOwn(fsPerm, 'write') && fsPerm['write'] !== undefined && fsPerm['write'] !== null) {
          const writeVal = fsPerm['write'];
          if (!Array.isArray(writeVal) || writeVal.length > 0) return true;
        }
      }
    }
    for (const wk of HARNESS_WRITE_PAYLOAD_KEYS) {
      if (Object.hasOwn(node, wk) && node[wk] !== undefined && node[wk] !== null) {
        const v = node[wk];
        if (!Array.isArray(v) || v.length > 0) return true;
      }
    }
    for (const gk of HARNESS_GRANT_ROOT_KEYS) {
      if (Object.hasOwn(node, gk) && node[gk] !== undefined && node[gk] !== null) {
        const v = node[gk];
        if (typeof v !== 'string' || v.trim().length > 0) return true;
      }
    }
    for (const pk of HARNESS_PATCH_PAYLOAD_KEYS) {
      if (Object.hasOwn(node, pk) && hasPatchPayload(node[pk])) return true;
    }
    for (const val of Object.values(node)) into(val, undefined);
    return undefined;
  }) === true;
}

/**
 * Monotonically compute the effective `RiskClass` for a harness permission request:
 * - Never downgrades `'admin'`, `'write'`, or `'network'` to `'exec'`
 * - Monotonically promotes `meta.kind` (`'permissions'`/`'file-change'` -> `'write'`, `'command'` -> `'exec'`)
 *   and trimmed `meta.acpKind` (`'edit'`/`'delete'`/`'move'`/unknown -> `'write'`, `'fetch'` -> `'network'`, `'execute'` -> `'exec'`)
 * - Always promotes write-bearing payloads (`hasHarnessWritePayload`) to `'write'`
 * - Promotes `'network'` carrying commands (or combined with `'exec'`) to `'write'`, and `'read'` carrying commands to `'exec'`.
 */
export function resolveEffectiveHarnessRiskClass(
  baseRiskClass: RiskClass,
  hasCommands: boolean,
  carriesWritePayload: boolean,
  meta?: {
    readonly kind?: HarnessApprovalKind | undefined;
    readonly acpKind?: string | undefined;
  },
): RiskClass {
  let hasAdmin = baseRiskClass === 'admin';
  let hasWrite = baseRiskClass === 'write' || carriesWritePayload;
  let hasNetwork = baseRiskClass === 'network';
  let hasExec = baseRiskClass === 'exec' || hasCommands;

  const normKind = typeof meta?.kind === 'string' ? meta.kind.trim().toLowerCase() : '';
  if (normKind === 'permissions' || normKind === 'file-change') {
    hasWrite = true;
  } else if (normKind === 'command') {
    hasExec = true;
  }

  if (typeof meta?.acpKind === 'string' && meta.acpKind.trim().length > 0) {
    switch (meta.acpKind.trim().toLowerCase()) {
      case 'read':
      case 'search':
      case 'think':
        break;
      case 'fetch':
        hasNetwork = true;
        break;
      case 'execute':
        hasExec = true;
        break;
      case 'edit':
      case 'delete':
      case 'move':
      default:
        hasWrite = true;
        break;
    }
  }

  if (hasAdmin) return 'admin';
  if (hasWrite) return 'write';
  if (hasNetwork) return hasExec ? 'write' : 'network';
  if (hasExec) return 'exec';
  return 'read';
}
