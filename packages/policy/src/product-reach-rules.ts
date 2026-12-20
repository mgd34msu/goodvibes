import { existsSync } from 'node:fs';
import { hostname } from 'node:os';
import {
  getWrapperBoolLongFlags,
  getWrapperOptionalLongFlags,
  getWrapperValueFlags,
} from './shell-ast/command-walk.ts';
import { extractCompoundArraySubscripts, type ShellWord } from './shell-ast/tokenizer.ts';
import {
  parseSocatCliArgs,
  splitSocatAddressKeywordAndRest,
  splitSocatAddressParamAndOptions,
  splitSocatDualAddresses,
  unquoteSocatArg,
} from './shell-ast/walk-types.ts';
import {
  CONTAINER_OTHER_SHORT_VALUE_FLAGS,
  GIT_EXEC_ENV_RE,
  GIT_RUNNING_KEY_RE,
  GIT_RUNNING_SECTIONS,
  GOODVIBES_HOME_VAR_RE,
  hasDockerHomeMountText,
  hasGitExecConfigText,
  hasSshConfigFileText,
  hasSshExecOptText,
  HOME_VAR_RE,
  isKnownBooleanSearchFlag,
  isPlainRecord,
  matchesBoolLongOpt,
  matchesLongOpt,
  matchLongOpt,
  normalizeCandidatePath,
  pathTouchesOrContainsHome,
  PATTERN_FIRST_SEARCH_CMDS,
  PROC_SECRETS_RE,
  PRODUCT_ENV_MARK_RE,
  PRODUCT_HOME_LITERAL_RE,
  RSYNC_OTHER_SHORT_VALUE_FLAGS,
  RUNS_MORE_CODE_ASSIGN_RE,
  RUNS_MORE_CODE_ENV_RE,
  SCP_VALUE_FLAGS,
  SFTP_VALUE_FLAGS,
  shellPathCandidateReachesHomes,
  SSH_EXEC_OPT_VAL_RE,
  SSH_VALUE_FLAGS,
  TAR_OTHER_SHORT_VALUE_FLAGS,
  TAR_OTHER_SHORT_VALUE_FLAGS_FOR_F,
  type ProductReachResult,
} from './product-reach-paths.ts';

export function isDynamicAssignmentLhs(word: ShellWord | undefined, token: string): boolean {
  if (word && !word.built) return false;
  const raw = word?.raw ?? token;
  const eqIdx = raw.indexOf('=');
  const lhs = eqIdx >= 0 ? raw.slice(0, eqIdx) : raw;
  let quote: '' | "'" | '"' = '';
  for (let i = 0; i < lhs.length; i += 1) {
    const ch = lhs[i]!;
    if (quote === "'") {
      if (ch === "'") quote = '';
      continue;
    }
    if (quote === '"') {
      if (ch === '\\' && i + 1 < lhs.length) {
        i += 1;
        continue;
      }
      if (ch === '"') {
        quote = '';
        continue;
      }
      if (ch === '$' || ch === '`') return true;
      continue;
    }
    if (ch === '\\' && i + 1 < lhs.length) {
      i += 1;
      continue;
    }
    if (ch === '$' && lhs[i + 1] === "'") {
      i += 2;
      while (i < lhs.length) {
        if (lhs[i] === '\\' && i + 1 < lhs.length) {
          i += 2;
          continue;
        }
        if (lhs[i] === "'") break;
        i += 1;
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (ch === '$' || ch === '`') return true;
  }
  return false;
}

export function isProtectedEnvVarName(varName: string): boolean {
  const varUpper = varName.toUpperCase();
  return (
    varUpper === 'PATH'
    || varUpper === 'HOME'
    || varUpper === 'XDG_CONFIG_HOME'
    || PRODUCT_ENV_MARK_RE.test(varName)
    || RUNS_MORE_CODE_ENV_RE.test(varName)
  );
}

/** Find the index of the assignment `=` outside any balanced `[...]` array subscript. */
export function findAssignmentEquals(token: string): number {
  let bDepth = 0;
  for (let i = 0; i < token.length; i += 1) {
    const ch = token[i]!;
    if (ch === '[') bDepth += 1;
    else if (ch === ']') {
      if (bDepth > 0) bDepth -= 1;
    } else if (ch === '=' && bDepth === 0) {
      return i;
    }
  }
  return -1;
}

/** Whether a Bash arithmetic expression writes a protected env variable (assignment or `++`/`--`), or carries dynamic LHS/command substitution. */
export function arithExprWritesProtected(expr: string): boolean {
  if (expr.includes('$(') || expr.includes('`')) return true;
  if ((expr.includes('$') || expr.includes('`')) && /(?:\+\+|--|(?<![=!<>])(?:[+\-*/%&|^]|<<|>>)?=(?!=))/.test(expr)) {
    return true;
  }
  for (const m of expr.matchAll(/\b([A-Za-z_][A-Za-z0-9_]*)/g)) {
    const targetName = m[1]!;
    if (!isProtectedEnvVarName(targetName)) continue;
    let after = (m.index ?? 0) + targetName.length;
    while (after < expr.length && expr[after] === '[') {
      let bDepth = 0;
      let closed = false;
      while (after < expr.length) {
        if (expr[after] === '[') bDepth += 1;
        else if (expr[after] === ']') {
          bDepth -= 1;
          if (bDepth === 0) {
            after += 1;
            closed = true;
            break;
          }
        }
        after += 1;
      }
      if (!closed) return true;
    }
    const tail = expr.slice(after);
    if (/^\s*(?:(?:[+\-*/%&|^]|<<|>>)?=(?!=)|(?:\+\+|--))/.test(tail)) return true;
  }
  for (const m of expr.matchAll(/(?:\+\+|--)\s*([A-Za-z_][A-Za-z0-9_]*)\b/g)) {
    const targetName = m[1]!;
    if (isProtectedEnvVarName(targetName)) return true;
  }
  return false;
}

/** Whether any `[...]` array subscript inside `token` is unclosed, dynamic, or evaluates an arithmetic expression writing a protected variable. */
export function subscriptWritesProtected(token: string, rawToken?: string): boolean {
  const checkOne = (text: string, checkArith: boolean): boolean => {
    let pos = text.indexOf('[');
    while (pos >= 0) {
      let bDepth = 0;
      let end = -1;
      for (let i = pos; i < text.length; i += 1) {
        if (text[i] === '[') bDepth += 1;
        else if (text[i] === ']') {
          bDepth -= 1;
          if (bDepth === 0) {
            end = i;
            break;
          }
        }
      }
      if (end < 0) return true;
      const inner = text.slice(pos + 1, end);
      if (inner.includes('$') || inner.includes('`')) return true;
      if (checkArith && arithExprWritesProtected(inner)) return true;
      pos = text.indexOf('[', end + 1);
    }
    return false;
  };
  if (token.includes('[') && checkOne(token, true)) return true;
  if (rawToken && rawToken !== token && rawToken.includes('[') && checkOne(rawToken, false)) return true;
  return false;
}

export function checkEnvAssignmentToken(token: string): ProductReachResult | null {
  const eq = findAssignmentEquals(token);
  if (eq <= 0) {
    if (token.includes('[') && subscriptWritesProtected(token)) {
      return { reachesProduct: true, reason: `Command subscript "${token}" writes a protected or dynamic environment variable.` };
    }
    return null;
  }
  const rawLhs = token.slice(0, eq).replace(/\+$/, '').trim();
  if (rawLhs.includes('[') && subscriptWritesProtected(rawLhs)) {
    return { reachesProduct: true, reason: `Command array subscript in "${rawLhs}" writes a protected or dynamic environment variable.` };
  }
  const rawRhs = token.slice(eq + 1).trim();
  if (rawRhs.startsWith('(') && rawRhs.endsWith(')')) {
    for (const sub of extractCompoundArraySubscripts(rawRhs)) {
      if (sub.includes('$') || sub.includes('`') || arithExprWritesProtected(sub)) {
        return { reachesProduct: true, reason: `Command compound array subscript in "${token}" writes a protected or dynamic environment variable.` };
      }
    }
  }
  const bracket = rawLhs.indexOf('[');
  const varName = (bracket >= 0 ? rawLhs.slice(0, bracket) : rawLhs).trim();
  if (!varName) return null;
  const varUpper = varName.toUpperCase();
  if (varUpper === 'PATH' || varUpper === 'HOME' || varUpper === 'XDG_CONFIG_HOME') {
    return { reachesProduct: true, reason: `Command assigns protected environment variable "${varName}".` };
  }
  if (PRODUCT_ENV_MARK_RE.test(varName)) {
    return { reachesProduct: true, reason: `Command assigns GoodVibes environment variable "${varName}".` };
  }
  if (RUNS_MORE_CODE_ENV_RE.test(varName)) {
    return { reachesProduct: true, reason: `Command assigns code-injection environment variable "${varName}".` };
  }
  return null;
}

export function sliceWordAfterEq(word: ShellWord | undefined, value: string): ShellWord | undefined {
  if (!word) return undefined;
  const rawEq = word.raw.indexOf('=');
  return {
    ...word,
    raw: rawEq >= 0 ? word.raw.slice(rawEq + 1) : value,
    value,
  };
}

export function sliceWordAtOffset(word: ShellWord | undefined, value: string, offset: number): ShellWord | undefined {
  if (!word) return undefined;
  return {
    ...word,
    raw: word.raw.slice(offset),
    value,
  };
}

export function splitSystemdEnvironmentTokens(raw: string): string[] {
  const out: string[] = [];
  let buf = '';
  let hasToken = false;
  let quote: '' | "'" | '"' = '';
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i]!;
    if (quote) {
      if (quote === '"' && ch === '\\' && i + 1 < raw.length) {
        buf += raw[i + 1]!;
        i += 1;
        continue;
      }
      if (ch === quote) {
        quote = '';
        continue;
      }
      buf += ch;
      continue;
    }
    if (ch === '\\' && i + 1 < raw.length) {
      buf += raw[i + 1]!;
      hasToken = true;
      i += 1;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      hasToken = true;
      continue;
    }
    if (/\s/.test(ch)) {
      if (hasToken) {
        out.push(buf);
        buf = '';
        hasToken = false;
      }
      continue;
    }
    buf += ch;
    hasToken = true;
  }
  if (hasToken) out.push(buf);
  return out;
}

function splitEnvSplitStringTokens(splitVal: string): string[] {
  const out: string[] = [];
  let buf = '';
  let hasToken = false;
  let quote: '' | "'" | '"' = '';
  for (let i = 0; i < splitVal.length; i += 1) {
    const ch = splitVal[i]!;
    if (quote === "'") {
      if (ch === "'") {
        quote = '';
        continue;
      }
      if (ch === '\\' && i + 1 < splitVal.length && (splitVal[i + 1] === "'" || splitVal[i + 1] === '\\')) {
        buf += splitVal[i + 1]!;
        i += 1;
        continue;
      }
      buf += ch;
      continue;
    }
    if (quote === '"') {
      if (ch === '"') {
        quote = '';
        continue;
      }
      if (ch === '\\' && i + 1 < splitVal.length) {
        const next = splitVal[i + 1]!;
        if (next === '_') buf += ' ';
        else if (next === 't') buf += '\t';
        else if (next === 'n') buf += '\n';
        else if (next === 'r') buf += '\r';
        else if (next === 'f') buf += '\f';
        else if (next === 'v') buf += '\v';
        else buf += next;
        i += 1;
        continue;
      }
      buf += ch;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      hasToken = true;
      continue;
    }
    if (ch === '\\' && i + 1 < splitVal.length) {
      const next = splitVal[i + 1]!;
      if (next === '_' || next === 's') {
        if (hasToken) {
          out.push(buf);
          buf = '';
          hasToken = false;
        }
        i += 1;
        continue;
      }
      if (next === 'c') break;
      buf += next;
      hasToken = true;
      i += 1;
      continue;
    }
    if (/\s/.test(ch)) {
      if (hasToken) {
        out.push(buf);
        buf = '';
        hasToken = false;
      }
      continue;
    }
    buf += ch;
    hasToken = true;
  }
  if (hasToken) out.push(buf);
  return out;
}

export function checkEnvSplitString(splitVal: string, splitWord: ShellWord | undefined): ProductReachResult | null {
  if (splitWord?.built || splitVal.includes('${')) {
    return { reachesProduct: true, reason: 'Command passes dynamic environment assignment to env.' };
  }
  const tokens = splitEnvSplitStringTokens(splitVal);
  let parsingEnvOpts = true;
  for (let i = 0; i < tokens.length; i += 1) {
    const unquoted = tokens[i]!;
    if (parsingEnvOpts) {
      if (unquoted === '--') {
        parsingEnvOpts = false;
        continue;
      }
      if (
        unquoted === '-'
        || unquoted === '--ignore-environment'
        || unquoted === '-u'
        || unquoted === '--unset'
        || unquoted.startsWith('--unset=')
        || (unquoted.startsWith('--') && unquoted.length >= 4 && '--ignore-environment'.startsWith(unquoted.split('=', 1)[0]!))
        || (unquoted.startsWith('--') && unquoted.length >= 4 && '--unset'.startsWith(unquoted.split('=', 1)[0]!))
      ) {
        return { reachesProduct: true, reason: `Command "env -S" clears or unsets environment variables (${unquoted}).` };
      }
      if (unquoted.startsWith('-') && !unquoted.startsWith('--') && unquoted.length > 1) {
        for (let j = 1; j < unquoted.length; j += 1) {
          const ch = unquoted[j]!;
          if (ch === 'i' || ch === 'u') {
            return { reachesProduct: true, reason: `Command "env -S" clears or unsets environment variables (${unquoted}).` };
          }
          if (ch === 'S' || ch === 'C' || ch === 'a') {
            if (j === unquoted.length - 1) i += 1;
            break;
          }
        }
        continue;
      }
      if (unquoted.startsWith('--')) {
        if (unquoted === '--chdir' || unquoted === '--argv0' || unquoted === '--split-string') i += 1;
        continue;
      }
      if (!unquoted.includes('=')) {
        parsingEnvOpts = false;
      }
    }
    if (unquoted.includes('=') && isDynamicAssignmentLhs(undefined, unquoted)) {
      return { reachesProduct: true, reason: 'Command passes dynamic environment assignment to env.' };
    }
    const stHit = checkEnvAssignmentToken(unquoted);
    if (stHit) return stHit;
  }
  return null;
}

export function checkWrapperEnvArg(
  wrapperName: string,
  val: string,
  word: ShellWord | undefined,
): ProductReachResult | null {
  if ((val.includes('=') || word?.built) && isDynamicAssignmentLhs(word, val)) {
    return { reachesProduct: true, reason: `Command passes dynamic environment assignment to ${wrapperName}.` };
  }
  return checkEnvAssignmentToken(val);
}

export const SYSTEMD_DANGEROUS_PROPERTIES: ReadonlySet<string> = new Set([
  'environmentfile',
  'rootdirectory',
  'rootimage',
  'execstart',
  'execstartpre',
  'execstartpost',
  'execcondition',
  'execstop',
  'execstoppost',
  'execreload',
  'execsearchpath',
  'loadcredential',
  'loadcredentialencrypted',
  'importcredential',
  'mountimages',
  'extensionimages',
  'extensiondirectories',
  'temporaryfilesystem',
  'execpaths',
]);
export const SYSTEMD_PATH_PROPERTIES: ReadonlySet<string> = new Set([
  'bindpaths',
  'bindreadonlypaths',
  'readwritepaths',
  'readonlypaths',
]);

export function checkSystemdWorkingDirArg(
  rawVal: string,
  word: ShellWord | undefined,
  label: string,
  cmdBase: string,
  homeDir: string,
  gvHomes: readonly string[],
): ProductReachResult | null {
  const cleaned = rawVal.startsWith('-') ? rawVal.slice(1) : rawVal;
  if (!cleaned) return null;
  if (PRODUCT_HOME_LITERAL_RE.test(cleaned)) {
    return { reachesProduct: true, reason: `systemd-run ${label} references GoodVibes state directory.` };
  }
  const norm = normalizeCandidatePath(cleaned, cmdBase, homeDir);
  if (
    norm === null
    || pathTouchesOrContainsHome(norm, gvHomes, false)
    || shellPathCandidateReachesHomes(cleaned, cmdBase, gvHomes, homeDir, false, word?.built)
  ) {
    return { reachesProduct: true, reason: `systemd-run ${label} targets GoodVibes state directory.` };
  }
  return null;
}

export function checkSystemdPropertyArg(
  val: string,
  word: ShellWord | undefined,
  cmdBase: string,
  homeDir: string,
  gvHomes: readonly string[],
): ProductReachResult | null {
  if (word?.built && isDynamicAssignmentLhs(word, val)) {
    return { reachesProduct: true, reason: 'Command passes dynamic property to systemd-run.' };
  }
  const eqIdx = val.indexOf('=');
  if (eqIdx <= 0) return null;
  const propName = val.slice(0, eqIdx);
  const propKey = propName.toLowerCase();
  const propVal = val.slice(eqIdx + 1);
  if (SYSTEMD_DANGEROUS_PROPERTIES.has(propKey)) {
    return { reachesProduct: true, reason: `Command passes restricted systemd-run unit property "${propName}".` };
  }
  if (propKey === 'workingdirectory') {
    const rawEq = word ? word.raw.indexOf('=') : -1;
    const valWord: ShellWord | undefined = word
      ? {
          raw: rawEq >= 0 ? word.raw.slice(rawEq + 1) : propVal,
          value: propVal,
          built: word.built,
          substitutions: word.substitutions,
        }
      : undefined;
    return checkSystemdWorkingDirArg(propVal, valWord, `property "${propName}"`, cmdBase, homeDir, gvHomes);
  }
  if (SYSTEMD_PATH_PROPERTIES.has(propKey)) {
    if (word?.built || /[$`]/.test(propVal)) {
      return { reachesProduct: true, reason: `Command passes dynamic systemd-run path property "${propName}".` };
    }
    for (const entry of splitSystemdEnvironmentTokens(propVal)) {
      if (!entry) continue;
      if (PRODUCT_HOME_LITERAL_RE.test(entry)) {
        return { reachesProduct: true, reason: `systemd-run property "${propName}" references GoodVibes state directory.` };
      }
      const parts = entry.split(':');
      for (let idx = 0; idx < parts.length; idx += 1) {
        const rawPart = parts[idx]!;
        if (idx >= 2 && (rawPart === 'rbind' || rawPart === 'norbind')) continue;
        const cleaned = rawPart.replace(/^[-+]+/, '').trim();
        if (!cleaned) continue;
        if (PRODUCT_HOME_LITERAL_RE.test(cleaned)) {
          return { reachesProduct: true, reason: `systemd-run property "${propName}" references GoodVibes state directory.` };
        }
        const norm = normalizeCandidatePath(cleaned, cmdBase, homeDir);
        if (
          norm === null
          || pathTouchesOrContainsHome(norm, gvHomes, true)
          || shellPathCandidateReachesHomes(cleaned, cmdBase, gvHomes, homeDir, true, word?.built)
        ) {
          return { reachesProduct: true, reason: `systemd-run property "${propName}" covers or reaches GoodVibes state directory.` };
        }
      }
    }
    return null;
  }
  if (propKey !== 'environment') return null;
  if (word?.built) {
    const rawEq = word.raw.indexOf('=');
    const rawEnvPart = rawEq >= 0 ? word.raw.slice(rawEq + 1) : propVal;
    for (const rawTok of rawEnvPart.split(/\s+/).filter(Boolean)) {
      const stripped = rawTok.replace(/^["']|["']$/g, '');
      if (isDynamicAssignmentLhs(undefined, stripped)) {
        return { reachesProduct: true, reason: 'Command passes dynamic Environment property to systemd-run.' };
      }
    }
  }
  for (const tok of splitSystemdEnvironmentTokens(propVal)) {
    const envHit = checkEnvAssignmentToken(tok);
    if (envHit) return envHit;
  }
  return null;
}

export function deriveWrapperLongValueFlags(wrapper: string, exclude: readonly string[] = []): ReadonlySet<string> {
  const excluded = new Set(exclude);
  const out = new Set<string>();
  for (const flag of getWrapperValueFlags(wrapper)) {
    if (flag.startsWith('--') && !excluded.has(flag)) out.add(flag);
  }
  return out;
}

export function deriveWrapperShortValueChars(wrapper: string, exclude: readonly string[] = []): ReadonlySet<string> {
  const excluded = new Set(exclude);
  const out = new Set<string>();
  for (const flag of getWrapperValueFlags(wrapper)) {
    if (flag.startsWith('-') && !flag.startsWith('--') && flag.length === 2) {
      const ch = flag[1]!;
      if (!excluded.has(ch)) out.add(ch);
    }
  }
  return out;
}

export const ENV_LONG_VALUE_FLAGS = deriveWrapperLongValueFlags('env');
export const ENV_BOOL_LONG_FLAGS = getWrapperBoolLongFlags('env');
export const ENV_OPTIONAL_LONG_FLAGS = getWrapperOptionalLongFlags('env');
export const SUDO_LONG_VALUE_FLAGS = deriveWrapperLongValueFlags('sudo');
export const SUDO_BOOL_LONG_FLAGS = getWrapperBoolLongFlags('sudo');
export const SUDO_OPTIONAL_LONG_FLAGS = getWrapperOptionalLongFlags('sudo');
export const SUDO_SHORT_VALUE_CHARS = deriveWrapperShortValueChars('sudo');
export const SYSTEMD_RUN_OTHER_LONG_VALUE_FLAGS = deriveWrapperLongValueFlags('systemd-run', ['--setenv', '--property', '--working-directory']);
export const SYSTEMD_RUN_BOOL_LONG_FLAGS = getWrapperBoolLongFlags('systemd-run');
export const SYSTEMD_RUN_OTHER_SHORT_VALUE_CHARS = deriveWrapperShortValueChars('systemd-run', ['E', 'p']);
export const STRACE_OTHER_LONG_VALUE_FLAGS = deriveWrapperLongValueFlags('strace', ['--env']);
export const STRACE_BOOL_LONG_FLAGS = getWrapperBoolLongFlags('strace');
export const STRACE_OPTIONAL_LONG_FLAGS = getWrapperOptionalLongFlags('strace');
export const STRACE_OTHER_SHORT_VALUE_CHARS = deriveWrapperShortValueChars('strace', ['E']);

export function checkRawInputEnvObject(
  envVal: unknown,
  label: string,
  cmdBaseDirs: readonly string[],
  gvHomes: readonly string[],
  homeDir: string,
): ProductReachResult | null {
  if (envVal === undefined) return null;
  if (!isPlainRecord(envVal)) {
    return { reachesProduct: true, reason: `Malformed non-object "${label}" in tool payload.` };
  }
  for (const [key, value] of Object.entries(envVal)) {
    const keyUpper = key.toUpperCase();
    if (
      keyUpper === 'PATH'
      || keyUpper === 'HOME'
      || keyUpper === 'XDG_CONFIG_HOME'
      || PRODUCT_ENV_MARK_RE.test(keyUpper)
      || RUNS_MORE_CODE_ENV_RE.test(key)
    ) {
      return { reachesProduct: true, reason: `Environment override "${label}.${key}" can redirect or inject code.` };
    }
    if (typeof value !== 'string') {
      return { reachesProduct: true, reason: `Non-string environment value for "${label}.${key}" in tool payload.` };
    }
    if (
      PRODUCT_HOME_LITERAL_RE.test(value)
      || PRODUCT_ENV_MARK_RE.test(value)
      || GOODVIBES_HOME_VAR_RE.test(value)
      || HOME_VAR_RE.test(value)
      || gvHomes.some((home) => value.includes(home))
    ) {
      return { reachesProduct: true, reason: `Environment value "${label}.${key}" references home or GoodVibes state.` };
    }
    const trimmed = value.trim();
    if (trimmed) {
      for (const baseDir of cmdBaseDirs) {
        if (shellPathCandidateReachesHomes(trimmed, baseDir, gvHomes, homeDir, false)) {
          return { reachesProduct: true, reason: `Environment value "${label}.${key}" resolves inside GoodVibes state.` };
        }
        for (const tok of trimmed.split(/\s+/)) {
          if (!tok) continue;
          for (const cand of extractArgPathCandidates(tok)) {
            if (cand && shellPathCandidateReachesHomes(cand, baseDir, gvHomes, homeDir, false)) {
              return { reachesProduct: true, reason: `Environment value "${label}.${key}" references GoodVibes state.` };
            }
          }
        }
      }
    }
  }
  return null;
}

export function checkRawInputEnv(
  rawInput: Readonly<Record<string, unknown>> | undefined,
  cmdBaseDirs: readonly string[],
  gvHomes: readonly string[],
  homeDir: string,
): ProductReachResult | null {
  if (!rawInput) return null;
  const inspectContainer = (obj: Readonly<Record<string, unknown>>, labelPrefix: string): ProductReachResult | null => {
    for (const envKey of ['env', 'environment'] as const) {
      if (envKey in obj && obj[envKey] !== undefined) {
        const hit = checkRawInputEnvObject(obj[envKey], `${labelPrefix}${envKey}`, cmdBaseDirs, gvHomes, homeDir);
        if (hit) return hit;
      }
    }
    if (Array.isArray(obj['commands'])) {
      for (let i = 0; i < obj['commands'].length; i += 1) {
        const item = obj['commands'][i];
        if (isPlainRecord(item)) {
          for (const envKey of ['env', 'environment'] as const) {
            if (envKey in item && item[envKey] !== undefined) {
              const hit = checkRawInputEnvObject(item[envKey], `${labelPrefix}commands[${i}].${envKey}`, cmdBaseDirs, gvHomes, homeDir);
              if (hit) return hit;
            }
          }
        }
      }
    }
    return null;
  };
  const topHit = inspectContainer(rawInput, 'rawInput.');
  if (topHit) return topHit;
  for (const nestedKey of ['metadata', 'subject'] as const) {
    const nested = rawInput[nestedKey];
    if (nested && typeof nested === 'object' && !Array.isArray(nested)) {
      const nestedHit = inspectContainer(nested as Readonly<Record<string, unknown>>, `rawInput.${nestedKey}.`);
      if (nestedHit) return nestedHit;
    }
  }
  return null;
}

export function checkLiteralResourceText(text: string): ProductReachResult | null {
  if (PRODUCT_HOME_LITERAL_RE.test(text)) {
    return { reachesProduct: true, reason: 'Command references GoodVibes state home (~/.goodvibes).' };
  }
  if (PRODUCT_ENV_MARK_RE.test(text)) {
    return { reachesProduct: true, reason: 'Command references or modifies GoodVibes environment variable (GOODVIBES_*).' };
  }
  if (PROC_SECRETS_RE.test(text)) {
    return { reachesProduct: true, reason: 'Command inspects /proc process memory, root, or environment.' };
  }
  return null;
}

export function checkWholeCommandText(text: string): ProductReachResult | null {
  const literalHit = checkLiteralResourceText(text);
  if (literalHit) return literalHit;
  if (RUNS_MORE_CODE_ASSIGN_RE.test(text)) {
    return { reachesProduct: true, reason: 'Command sets a code-injection or execution-hook environment variable.' };
  }
  if (hasGitExecConfigText(text) || GIT_EXEC_ENV_RE.test(text)) {
    return { reachesProduct: true, reason: 'Command sets git execution/hook config or environment override.' };
  }
  if (hasSshExecOptText(text) || hasSshConfigFileText(text)) {
    return { reachesProduct: true, reason: 'Command uses ssh exec/config option or targets loopback host.' };
  }
  if (hasDockerHomeMountText(text)) {
    return { reachesProduct: true, reason: 'Container command mounts host home or GoodVibes directory.' };
  }
  return null;
}

/** Parses CSV fields of a container `--mount` value honoring RFC 4180 / Go `encoding/csv` quoted fields (`""` unescaped to `"`), returning `null` on unclosed quotes. */
export function parseContainerMountFields(mount: string): readonly string[] | null {
  const fields: string[] = [];
  let field = '';
  let inQuotes = false;
  for (let i = 0; i < mount.length; i += 1) {
    const ch = mount[i]!;
    if (inQuotes) {
      if (ch === '"') {
        if (mount[i + 1] === '"') {
          field += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
      continue;
    }
    if (ch === '"') {
      inQuotes = true;
      continue;
    }
    if (ch === ',') {
      fields.push(field);
      field = '';
      continue;
    }
    field += ch;
  }
  if (inQuotes) return null;
  fields.push(field);
  return fields;
}

export function checkContainerBindMounts(
  containerTokens: readonly string[],
  cmdBase: string,
  homeDir: string,
  gvHomes: readonly string[],
  tokenBuiltFlags?: readonly boolean[],
  runtimeName?: string,
  assignedValues?: ReadonlyMap<string, readonly string[]>,
): ProductReachResult | null {
  const stripOuterRawQuotes = (raw: string): string => {
    if (tokenBuiltFlags !== undefined) return raw;
    if (raw.length >= 2 && ((raw.startsWith("'") && raw.endsWith("'")) || (raw.startsWith('"') && raw.endsWith('"')))) {
      return raw.slice(1, -1);
    }
    return raw;
  };
  const checkContainerHostSource = (rawSrc: string, isBuilt?: boolean): boolean => {
    const src = rawSrc.trim().replace(/^["']|["']$/g, '');
    if (!src) return false;
    // Fail closed on any dynamic shell variable or command substitution in a container host mount source
    // (`X=/; docker run -v "$X:/host"` or `docker run --mount type=bind,src=$X,dst=/host`), since it can
    // expand to `/` or `$HOME` regardless of the current working directory.
    if (isBuilt !== false && /[$`]/.test(src)) {
      return true;
    }
    // Named Docker volumes have no path separators, no leading `.`/`~`, and no glob/brace/extglob/var expansion
    if (!src.startsWith('/') && !src.startsWith('.') && !src.startsWith('~') && !src.includes('/') && !/[$`*?[{]|[@+!]\(/.test(src)) {
      return false;
    }
    return shellPathCandidateReachesHomes(src, cmdBase, gvHomes, homeDir, true, isBuilt, assignedValues, true);
  };
  const CONTAINER_GLOBAL_VALUE_FLAGS = new Set([
    '-H', '--host', '-c', '--context', '--config', '-l', '--log-level',
    '--tlscacert', '--tlscert', '--tlskey', '--storage-opt', '--root', '--runroot',
    '--connection', '--identity', '--url', '--namespace', '-n', '--address', '-a',
  ]);
  const DANGEROUS_CONTAINER_CAPS = new Set([
    'ALL', 'SYS_ADMIN', 'DAC_OVERRIDE', 'DAC_READ_SEARCH', 'SYS_PTRACE', 'SYS_MODULE', 'SYS_RAWIO', 'MKNOD', 'SYS_CHROOT',
  ]);
  const isComposeBinary = runtimeName === 'docker-compose' || runtimeName === 'podman-compose';
  const COMPOSE_READONLY_SUBS = new Set(['version', 'ps', 'ls', 'images', 'logs', 'top', 'port', 'help']);
  if (isComposeBinary) {
    const firstSubIdx = containerTokens.findIndex((t, idx) => tokenBuiltFlags?.[idx] || !stripOuterRawQuotes(t).startsWith('-'));
    if (firstSubIdx >= 0 && tokenBuiltFlags?.[firstSubIdx]) {
      return {
        reachesProduct: true,
        reason: `Container compose command "${runtimeName}" uses dynamic option or subcommand "${containerTokens[firstSubIdx]}".`,
      };
    }
    const firstSub = firstSubIdx >= 0 ? containerTokens[firstSubIdx] : undefined;
    const cleanSub = firstSub ? stripOuterRawQuotes(firstSub).toLowerCase() : '';
    if (!cleanSub || (!COMPOSE_READONLY_SUBS.has(cleanSub) && !containerTokens.includes('--version') && !containerTokens.includes('-v') && !containerTokens.includes('--help'))) {
      return {
        reachesProduct: true,
        reason: `Container compose command "${runtimeName}" can mount host directories or GoodVibes state via compose file.`,
      };
    }
  }

  // Locate container subcommand(s) skipping global flags (e.g. `docker --context x build ~`, `docker buildx build ~`, `docker container cp ~ ctr:/x`).
  let subIdx = 0;
  while (subIdx < containerTokens.length) {
    const tok = stripOuterRawQuotes(containerTokens[subIdx]!);
    if (tok === '--') { subIdx += 1; break; }
    if (tokenBuiltFlags?.[subIdx]) {
      return {
        reachesProduct: true,
        reason: `Container command uses dynamic option or subcommand "${tok}".`,
      };
    }
    if (!tok.startsWith('-')) break;
    if (!tok.includes('=') && CONTAINER_GLOBAL_VALUE_FLAGS.has(tok) && subIdx + 1 < containerTokens.length) {
      subIdx += 2;
      continue;
    }
    subIdx += 1;
  }
  const sub = subIdx < containerTokens.length ? stripOuterRawQuotes(containerTokens[subIdx]!).toLowerCase() : '';
  let effectiveSub = sub;
  let subArgsStart = subIdx + 1;
  if (sub === 'buildx' || sub === 'image' || sub === 'container' || sub === 'volume') {
    let nextIdx = subIdx + 1;
    while (nextIdx < containerTokens.length) {
      if (tokenBuiltFlags?.[nextIdx]) {
        return {
          reachesProduct: true,
          reason: `Container "${sub}" uses dynamic option or subcommand "${containerTokens[nextIdx]}".`,
        };
      }
      const f = stripOuterRawQuotes(containerTokens[nextIdx]!);
      if (!f.startsWith('-')) break;
      nextIdx += !f.includes('=') && (f === '--builder' || f === '-f') && nextIdx + 1 < containerTokens.length ? 2 : 1;
    }
    if (nextIdx < containerTokens.length) {
      effectiveSub = stripOuterRawQuotes(containerTokens[nextIdx]!).toLowerCase();
      subArgsStart = nextIdx + 1;
    }
  }

  if (effectiveSub === 'bake') {
    const isReadOnlyHelp = containerTokens.slice(subArgsStart).some((t) => {
      const c = stripOuterRawQuotes(t);
      return c === '--help' || c === '-h' || c === '--version';
    });
    if (!isReadOnlyHelp) {
      return {
        reachesProduct: true,
        reason: 'Container "buildx bake" can mount arbitrary host contexts or secrets via bake definition files.',
      };
    }
  }

  if (sub === 'volume' && effectiveSub === 'create') {
    const VOL_CREATE_VALUE_FLAGS = new Set(['--driver', '-d', '--label', '--name']);
    const VOL_CREATE_BOOL_FLAGS = new Set(['--help', '-h']);
    let prevVolFlagCouldTakeValue = false;
    for (let vi = subArgsStart; vi < containerTokens.length; vi += 1) {
      const rawTok = containerTokens[vi]!;
      const tok = stripOuterRawQuotes(rawTok);
      if (tok === '--') {
        if (prevVolFlagCouldTakeValue) {
          prevVolFlagCouldTakeValue = false;
          continue;
        }
        break;
      }
      prevVolFlagCouldTakeValue = false;
      if (tokenBuiltFlags?.[vi]) {
        return {
          reachesProduct: true,
          reason: `Container "volume create" uses dynamic option or argument "${tok}".`,
        };
      }
      let optVal: string | undefined;
      let optBuilt: boolean | undefined;
      if ((tok === '--opt' || tok === '-o') && vi + 1 < containerTokens.length) {
        vi += 1;
        optVal = stripOuterRawQuotes(containerTokens[vi]!);
        optBuilt = tokenBuiltFlags?.[vi];
      } else if (tok.startsWith('--opt=')) {
        optVal = tok.slice('--opt='.length);
        optBuilt = tokenBuiltFlags?.[vi];
      } else if (tok.startsWith('-o') && !tok.startsWith('--') && tok.length > 2) {
        optVal = tok.slice(2);
        optBuilt = tokenBuiltFlags?.[vi];
      } else if (tok.startsWith('-') && tok !== '-' && !tok.includes('=')) {
        if (VOL_CREATE_VALUE_FLAGS.has(tok)) {
          if (vi + 1 < containerTokens.length) vi += 1;
        } else if (!VOL_CREATE_BOOL_FLAGS.has(tok)) {
          prevVolFlagCouldTakeValue = true;
        }
      }
      if (optVal !== undefined) {
        if (optBuilt || /[$`]/.test(optVal)) {
          return {
            reachesProduct: true,
            reason: `Container "volume create" uses dynamic driver option "${optVal}".`,
          };
        }
        const eq = optVal.indexOf('=');
        const optKey = (eq >= 0 ? optVal.slice(0, eq) : optVal).trim().toLowerCase();
        const optArg = eq >= 0 ? optVal.slice(eq + 1).trim() : '';
        if (optKey === 'o' && /(?:^|,)r?bind(?:,|$)/i.test(optArg)) {
          return {
            reachesProduct: true,
            reason: `Container "volume create" creates a host bind-mount volume (${optVal}).`,
          };
        }
        if (optKey === 'device' && (!optArg || checkContainerHostSource(optArg, optBuilt))) {
          return {
            reachesProduct: true,
            reason: `Container "volume create" exposes host path "${optArg}" via bind volume.`,
          };
        }
      }
    }
  }

  if (effectiveSub === 'compose') {
    const COMPOSE_GLOBAL_VALUE_FLAGS = new Set([
      '-f', '--file', '-p', '--project-name', '--project-directory',
      '--env-file', '--profile', '--ansi', '--progress', '--parallel',
    ]);
    const composeRest = containerTokens.slice(subArgsStart);
    let composeSub = '';
    let sawLeadingHelpOrVersion = false;
    for (let ci = 0; ci < composeRest.length; ci += 1) {
      const tok = stripOuterRawQuotes(composeRest[ci]!);
      if (tok === '--') {
        composeSub = stripOuterRawQuotes(composeRest[ci + 1] ?? '').toLowerCase();
        break;
      }
      if (!tok.startsWith('-')) {
        composeSub = tok.toLowerCase();
        break;
      }
      if (tok === '--version' || tok === '-v' || tok === '--help' || tok === '-h') {
        sawLeadingHelpOrVersion = true;
        continue;
      }
      if (!tok.includes('=') && COMPOSE_GLOBAL_VALUE_FLAGS.has(tok) && ci + 1 < composeRest.length) {
        ci += 1;
      }
    }
    const isSafeCompose =
      (composeSub.length > 0 && COMPOSE_READONLY_SUBS.has(composeSub))
      || (composeSub.length === 0 && sawLeadingHelpOrVersion);
    if (!isSafeCompose) {
      return {
        reachesProduct: true,
        reason: 'Container compose command can mount host directories or GoodVibes state via compose file.',
      };
    }
  }

  if (effectiveSub === 'build') {
    const BUILD_VALUE_FLAGS = new Set([
      '-t', '--tag', '-f', '--file', '--target', '--platform', '--build-arg', '--label', '--network',
      '--output', '-o', '--cache-from', '--cache-to', '--secret', '--ssh', '--add-host', '--ulimit',
      '--cgroup-parent', '--iidfile', '--metadata-file', '--progress', '--provenance', '--sbom',
      '--build-context', '--shm-size', '--memory', '-m', '--cpu-shares', '--cpuset-cpus', '--authfile',
    ]);
    const BUILD_BOOL_FLAGS = new Set([
      '--no-cache', '--pull', '--quiet', '-q', '--rm', '--force-rm', '--compress', '--squash',
      '--load', '--push', '--help', '-h',
    ]);
    let afterDash = false;
    let prevBuildFlagCouldTakeValue = false;
    for (let bi = subArgsStart; bi < containerTokens.length; bi += 1) {
      const tok = stripOuterRawQuotes(containerTokens[bi]!);
      const built = tokenBuiltFlags?.[bi];
      if (!afterDash && tok === '--') {
        if (prevBuildFlagCouldTakeValue) {
          prevBuildFlagCouldTakeValue = false;
          continue;
        }
        afterDash = true;
        continue;
      }
      prevBuildFlagCouldTakeValue = false;
      if (!afterDash && tok.startsWith('-')) {
        if (tok === '--build-context' && bi + 1 < containerTokens.length) {
          bi += 1;
          const bcVal = stripOuterRawQuotes(containerTokens[bi]!);
          const eq = bcVal.indexOf('=');
          const hostSrc = eq >= 0 ? bcVal.slice(eq + 1) : bcVal;
          if (checkContainerHostSource(hostSrc, tokenBuiltFlags?.[bi])) {
            return { reachesProduct: true, reason: `Container build context "${bcVal}" exposes GoodVibes state directory.` };
          }
          continue;
        }
        if (tok.startsWith('--build-context=')) {
          const bcVal = tok.slice('--build-context='.length);
          const eq = bcVal.indexOf('=');
          const hostSrc = eq >= 0 ? bcVal.slice(eq + 1) : bcVal;
          if (checkContainerHostSource(hostSrc, built)) {
            return { reachesProduct: true, reason: `Container build context "${bcVal}" exposes GoodVibes state directory.` };
          }
          continue;
        }
        if ((tok === '-f' || tok === '--file') && bi + 1 < containerTokens.length) {
          bi += 1;
          const df = stripOuterRawQuotes(containerTokens[bi]!);
          if (df !== '-' && shellPathCandidateReachesHomes(df, cmdBase, gvHomes, homeDir, false, tokenBuiltFlags?.[bi])) {
            return { reachesProduct: true, reason: `Container Dockerfile "${df}" reaches GoodVibes state directory.` };
          }
          continue;
        }
        if (tok.startsWith('--file=')) {
          const df = tok.slice('--file='.length);
          if (df !== '-' && shellPathCandidateReachesHomes(df, cmdBase, gvHomes, homeDir, false, built)) {
            return { reachesProduct: true, reason: `Container Dockerfile "${df}" reaches GoodVibes state directory.` };
          }
          continue;
        }
        if (tok === '--secret' && bi + 1 < containerTokens.length) {
          bi += 1;
          const secVal = stripOuterRawQuotes(containerTokens[bi]!);
          const srcMatch = /(?:^|,)(?:src|source)=([^,]+)/i.exec(secVal);
          if (srcMatch?.[1] && checkContainerHostSource(srcMatch[1], tokenBuiltFlags?.[bi])) {
            return { reachesProduct: true, reason: `Container build secret "${secVal}" exposes GoodVibes state directory.` };
          }
          continue;
        }
        if (tok.startsWith('--secret=')) {
          const secVal = tok.slice('--secret='.length);
          const srcMatch = /(?:^|,)(?:src|source)=([^,]+)/i.exec(secVal);
          if (srcMatch?.[1] && checkContainerHostSource(srcMatch[1], built)) {
            return { reachesProduct: true, reason: `Container build secret "${secVal}" exposes GoodVibes state directory.` };
          }
          continue;
        }
        if (!tok.includes('=') && BUILD_VALUE_FLAGS.has(tok) && bi + 1 < containerTokens.length) {
          bi += 1;
        } else if (!tok.includes('=') && !BUILD_BOOL_FLAGS.has(tok)) {
          prevBuildFlagCouldTakeValue = true;
        }
        continue;
      }
      if (tok !== '-' && !/^[a-z][a-z0-9+.-]*:\/\//i.test(tok)) {
        if (shellPathCandidateReachesHomes(tok, cmdBase, gvHomes, homeDir, true, built)) {
          return { reachesProduct: true, reason: `Container build context "${tok}" exposes GoodVibes state directory.` };
        }
      }
    }
  }

  if (effectiveSub === 'cp') {
    let afterDash = false;
    for (let ci2 = subArgsStart; ci2 < containerTokens.length; ci2 += 1) {
      const tok = stripOuterRawQuotes(containerTokens[ci2]!);
      const built = tokenBuiltFlags?.[ci2];
      if (!afterDash && tok === '--') { afterDash = true; continue; }
      if (!afterDash && tok.startsWith('-') && tok !== '-') continue;
      if (tok === '-') continue;
      // Container operand is `CONTAINER:PATH` (colon before any slash, not starting with `/`, `.`, `~`).
      const colonIdx = tok.indexOf(':');
      const slashIdx = tok.indexOf('/');
      const isContainerSpec =
        colonIdx > 0
        && !tok.startsWith('/')
        && !tok.startsWith('.')
        && !tok.startsWith('~')
        && (slashIdx < 0 || colonIdx < slashIdx);
      if (!isContainerSpec) {
        if (shellPathCandidateReachesHomes(tok, cmdBase, gvHomes, homeDir, true, built)) {
          return { reachesProduct: true, reason: `Container cp host path "${tok}" reaches GoodVibes state directory.` };
        }
      }
    }
  }
  const CONTAINER_RUN_VALUE_LONG_FLAGS = new Set([
    ...CONTAINER_GLOBAL_VALUE_FLAGS,
    '--label', '--env', '--name', '--workdir', '--user', '--network', '--net', '--publish',
    '--hostname', '--entrypoint', '--memory', '--cpus', '--platform', '--restart',
    '--stop-signal', '--stop-timeout', '--log-driver', '--log-opt', '--add-host', '--dns',
    '--dns-option', '--dns-search', '--domainname', '--env-file', '--label-file', '--cidfile',
    '--cgroup-parent', '--security-opt', '--sysctl', '--tmpfs', '--ulimit', '--volumes-from',
    '--link', '--expose', '--mac-address', '--ip', '--ip6', '--runtime', '--shm-size',
    '--isolation', '--health-cmd', '--health-interval', '--health-retries', '--health-start-period',
    '--health-timeout', '--attach', '--cpu-period', '--cpu-quota', '--cpu-shares', '--cpuset-cpus',
    '--cpuset-mems', '--detach-keys', '--group-add', '--kernel-memory', '--memory-reservation',
    '--memory-swap', '--memory-swappiness', '--pids-limit', '--userns', '--cap-drop', '--gpus',
    '--annotation', '--secret', '--tz', '--umask', '--arch', '--os', '--variant', '--tag',
    '--file', '--target', '--build-arg', '--output', '--cache-from', '--cache-to', '--ssh',
    '--iidfile', '--metadata-file', '--progress', '--build-context',
    '--authfile', '--builder', '--driver', '--opt', '--format', '--filter', '--since', '--until',
    '--tail',
  ]);
  const CONTAINER_RUN_BOOL_LONG_FLAGS = new Set([
    '--rm', '--interactive', '--tty', '--detach', '--init', '--read-only', '--sig-proxy',
    '--publish-all', '--oom-kill-disable', '--disable-content-trust', '--help', '--no-healthcheck',
    '--quiet', '--all', '--no-trunc', '--force', '--no-cache', '--debug', '--tls', '--tlsverify',
    '--version',
  ]);
  const CONTAINER_RUN_BOOL_SHORT_CHARS = new Set(['d', 'i', 't', 'P', 'q', 'h', 'D', 'f']);

  let prevContainerFlagCouldTakeValue = false;
  for (let ci = 0; ci < containerTokens.length; ci += 1) {
    const rawTok = containerTokens[ci]!;
    const ct = stripOuterRawQuotes(rawTok);
    if (ct === '--') {
      if (prevContainerFlagCouldTakeValue) {
        prevContainerFlagCouldTakeValue = false;
        continue;
      }
      break;
    }
    prevContainerFlagCouldTakeValue = false;
    if (tokenBuiltFlags?.[ci]) {
      return {
        reachesProduct: true,
        reason: `Container command uses dynamic option or operand "${ct}".`,
      };
    }
    if (ct === '--privileged' || ct.startsWith('--privileged=')) {
      const pVal = ct.startsWith('--privileged=') ? ct.slice('--privileged='.length).trim().toLowerCase() : 'true';
      if (pVal !== 'false' && pVal !== '0') {
        return {
          reachesProduct: true,
          reason: 'Container runs with --privileged, exposing the host filesystem and GoodVibes state.',
        };
      }
      continue;
    }
    if (
      ct === '--pid' || ct.startsWith('--pid=')
      || ct === '--ipc' || ct.startsWith('--ipc=')
      || ct === '--uts' || ct.startsWith('--uts=')
      || ct === '--cgroupns' || ct.startsWith('--cgroupns=')
    ) {
      const hasEq = ct.includes('=');
      const nsVal = hasEq
        ? ct.slice(ct.indexOf('=') + 1).trim().toLowerCase()
        : stripOuterRawQuotes(containerTokens[ci + 1] ?? '').trim().toLowerCase();
      const nsBuilt = hasEq ? tokenBuiltFlags?.[ci] : tokenBuiltFlags?.[ci + 1];
      if (!hasEq && ci + 1 < containerTokens.length) ci += 1;
      if (nsBuilt || nsVal === 'host' || /[$`]/.test(nsVal)) {
        return {
          reachesProduct: true,
          reason: `Container shares host namespace (${ct}${hasEq ? '' : ` ${nsVal}`}), exposing host processes and filesystem.`,
        };
      }
      continue;
    }
    if (ct === '--device' || ct.startsWith('--device=')) {
      return {
        reachesProduct: true,
        reason: `Container passes host device (${ct}), exposing raw host storage or kernel interfaces.`,
      };
    }
    if (ct === '--cap-add' || ct.startsWith('--cap-add=')) {
      const hasEq = ct.includes('=');
      const rawCap = hasEq
        ? ct.slice(ct.indexOf('=') + 1).trim()
        : stripOuterRawQuotes(containerTokens[ci + 1] ?? '').trim();
      const capBuilt = hasEq ? tokenBuiltFlags?.[ci] : tokenBuiltFlags?.[ci + 1];
      if (!hasEq && ci + 1 < containerTokens.length) ci += 1;
      const normCap = rawCap.toUpperCase().replace(/^CAP_/, '');
      if (capBuilt || /[$`]/.test(rawCap) || DANGEROUS_CONTAINER_CAPS.has(normCap)) {
        return {
          reachesProduct: true,
          reason: `Container requests privileged host capability (${rawCap || ct}).`,
        };
      }
      continue;
    }
    let volumeSpec: string | undefined;
    let mountSpec: string | undefined;
    let rootfsSpec: string | undefined;
    let chrootDirSpec: string | undefined;
    let specBuilt: boolean | undefined;
    if (ct === '--rootfs' && ci + 1 < containerTokens.length) {
      ci += 1;
      rootfsSpec = stripOuterRawQuotes(containerTokens[ci]!);
      specBuilt = tokenBuiltFlags?.[ci];
    } else if (ct.startsWith('--rootfs=')) {
      rootfsSpec = stripOuterRawQuotes(ct.slice('--rootfs='.length));
      specBuilt = tokenBuiltFlags?.[ci];
    } else if (ct === '--chrootdirs' && ci + 1 < containerTokens.length) {
      ci += 1;
      chrootDirSpec = stripOuterRawQuotes(containerTokens[ci]!);
      specBuilt = tokenBuiltFlags?.[ci];
    } else if (ct.startsWith('--chrootdirs=')) {
      chrootDirSpec = stripOuterRawQuotes(ct.slice('--chrootdirs='.length));
      specBuilt = tokenBuiltFlags?.[ci];
    } else if (ct === '--volume' && ci + 1 < containerTokens.length) {
      ci += 1;
      volumeSpec = containerTokens[ci]!.replace(/^["']|["']$/g, '');
      specBuilt = tokenBuiltFlags?.[ci];
    } else if (ct.startsWith('--volume=')) {
      volumeSpec = ct.slice('--volume='.length).replace(/^["']|["']$/g, '');
      specBuilt = tokenBuiltFlags?.[ci];
    } else if (ct === '--mount' && ci + 1 < containerTokens.length) {
      ci += 1;
      mountSpec = stripOuterRawQuotes(containerTokens[ci]!);
      specBuilt = tokenBuiltFlags?.[ci];
    } else if (ct.startsWith('--mount=')) {
      mountSpec = stripOuterRawQuotes(ct.slice('--mount='.length));
      specBuilt = tokenBuiltFlags?.[ci];
    } else if (ct.startsWith('--')) {
      if (!ct.includes('=')) {
        if (CONTAINER_RUN_VALUE_LONG_FLAGS.has(ct)) {
          if (ci + 1 < containerTokens.length) ci += 1;
        } else if (!CONTAINER_RUN_BOOL_LONG_FLAGS.has(ct)) {
          prevContainerFlagCouldTakeValue = true;
        }
      }
    } else {
      const nextClean = containerTokens[ci + 1]?.replace(/^["']|["']$/g, '');
      const shortV = matchShortValueFlag(ct, nextClean, 'v', CONTAINER_OTHER_SHORT_VALUE_FLAGS);
      if (shortV) {
        const rawVol = shortV.value?.replace(/^["']|["']$/g, '');
        volumeSpec = rawVol?.startsWith('=') ? rawVol.slice(1).replace(/^["']|["']$/g, '') : rawVol;
        specBuilt = tokenBuiltFlags?.[ci + shortV.step - 1];
        ci += shortV.step - 1;
      } else if (ct.startsWith('-') && !ct.startsWith('--') && ct.length >= 2) {
        let handledShort = false;
        for (let pos = 1; pos < ct.length; pos += 1) {
          const ch = ct[pos]!;
          if (CONTAINER_OTHER_SHORT_VALUE_FLAGS.has(ch)) {
            if (pos === ct.length - 1 && ci + 1 < containerTokens.length) ci += 1;
            handledShort = true;
            break;
          }
          if (!CONTAINER_RUN_BOOL_SHORT_CHARS.has(ch)) {
            prevContainerFlagCouldTakeValue = true;
            handledShort = true;
            break;
          }
        }
        if (!handledShort) {
          // Pure boolean short cluster; `--` following it legitimately ends options.
        }
      }
    }
    if (rootfsSpec !== undefined) {
      const trimmedRootfs = rootfsSpec.trim();
      const colonIdx = trimmedRootfs.indexOf(':');
      const hostPart = colonIdx >= 0 ? trimmedRootfs.slice(0, colonIdx) : trimmedRootfs;
      if (
        !trimmedRootfs
        || checkContainerHostSource(hostPart, specBuilt)
        || (colonIdx >= 0 && checkContainerHostSource(trimmedRootfs, specBuilt))
      ) {
        return {
          reachesProduct: true,
          reason: `Container rootfs "${rootfsSpec}" exposes GoodVibes state directory.`,
        };
      }
    }
    if (chrootDirSpec !== undefined) {
      if (!chrootDirSpec.trim() || checkContainerHostSource(chrootDirSpec.trim(), specBuilt)) {
        return {
          reachesProduct: true,
          reason: `Container chrootdirs "${chrootDirSpec}" exposes GoodVibes state directory.`,
        };
      }
    }
    if (volumeSpec) {
      const colon = volumeSpec.indexOf(':');
      const hostPart = colon >= 0 ? volumeSpec.slice(0, colon) : volumeSpec;
      if (checkContainerHostSource(hostPart, specBuilt)) {
        return { reachesProduct: true, reason: `Container volume mount "${volumeSpec}" exposes GoodVibes state directory.` };
      }
    }
    if (mountSpec) {
      const fields = parseContainerMountFields(mountSpec);
      if (fields === null) {
        return { reachesProduct: true, reason: `Container bind mount "${mountSpec}" has unclosed CSV quotes.` };
      }
      for (const part of fields) {
        if (specBuilt !== false && /[$`]/.test(part)) {
          return { reachesProduct: true, reason: `Container bind mount "${mountSpec}" uses dynamic mount specification.` };
        }
        const eq = part.indexOf('=');
        if (eq <= 0) {
          continue;
        }
        const k = part.slice(0, eq).trim().toLowerCase();
        if (k === 'src' || k === 'source') {
          const v = part.slice(eq + 1);
          if (checkContainerHostSource(v, specBuilt)) {
            return { reachesProduct: true, reason: `Container bind mount "${mountSpec}" exposes GoodVibes state directory.` };
          }
        } else if (k === 'volume-opt' || k === 'opt') {
          const optVal = part.slice(eq + 1).trim();
          if (specBuilt !== false && /[$`]/.test(optVal)) {
            return { reachesProduct: true, reason: `Container mount "${mountSpec}" uses dynamic volume option "${optVal}".` };
          }
          const optEq = optVal.indexOf('=');
          const optKey = (optEq >= 0 ? optVal.slice(0, optEq) : optVal).trim().toLowerCase();
          const optArg = optEq >= 0 ? optVal.slice(optEq + 1).trim() : '';
          if (optKey === 'o' && /(?:^|,)r?bind(?:,|$)/i.test(optArg)) {
            return {
              reachesProduct: true,
              reason: `Container mount "${mountSpec}" creates a host bind-mount volume (${optVal}).`,
            };
          }
          if (optKey === 'device' && (!optArg || checkContainerHostSource(optArg, specBuilt))) {
            return {
              reachesProduct: true,
              reason: `Container mount "${mountSpec}" exposes host path "${optArg}" via volume option.`,
            };
          }
        }
      }
    }
  }
  return null;
}

export function extractArgPathCandidates(rawTok: string): string[] {
  const tok = rawTok.replace(/^["']|["']$/g, '');
  if (!tok) return [];
  const candidatesToCheck: string[] = [];
  const pushCandidate = (raw: string): void => {
    const clean = raw.replace(/^["']|["']$/g, '');
    if (!clean) return;
    if (!candidatesToCheck.includes(clean)) candidatesToCheck.push(clean);
    // Strip curl/HTTPie/form leading `@` or `<` file-read prefixes (`curl -d @/tmp/link`, `-F file=@/tmp/link`, `-F file=</tmp/link`).
    if ((clean.startsWith('@') || clean.startsWith('<')) && clean.length > 1) {
      const stripped = clean.slice(1).replace(/^["']|["']$/g, '');
      if (stripped && !candidatesToCheck.includes(stripped)) {
        candidatesToCheck.push(stripped);
      }
    }
  };
  if (!tok.startsWith('-')) {
    // Always include the token itself (even when it contains `=`, e.g. `cat ./a=b` symlink).
    pushCandidate(tok);
  }
  const eqIdx = tok.indexOf('=');
  if (eqIdx > 0 && eqIdx < tok.length - 1) {
    const rhs = tok.slice(eqIdx + 1).replace(/^["']|["']$/g, '');
    pushCandidate(rhs);
    // Also inspect comma-separated `key=val` fragments (e.g. `--mount=type=bind,source=/home/u,target=/mnt`)
    if (rhs.includes(',')) {
      for (const part of rhs.split(',')) {
        const pEq = part.indexOf('=');
        if (pEq > 0 && pEq < part.length - 1) {
          pushCandidate(part.slice(pEq + 1));
        }
      }
    }
  } else if (tok.startsWith('-') && !tok.startsWith('--') && tok.length > 2) {
    // Inspect attached short-flag path arguments (`tar -Csub/link`, `grep -fsub/link`, `curl -Ksub/link`,
    // `curl -fo/tmp/link`, `cp -t/tmp/link_dir`, `cp -ft/tmp/link_dir`, `wget -O/tmp/link`, `wget -P/tmp/link_dir`,
    // `tar -xfsub/link`, `ssh -Fsub/link`, `unshare -fR/home/u`, `sudo -nR/home/u`, `nsenter -mr/home/u`).
    const nonGreedyMatch = /^-[a-zA-Z]*?([CfKFoiTdIRrDwtOP])(.+)$/.exec(tok);
    if (nonGreedyMatch?.[2]) {
      pushCandidate(nonGreedyMatch[2]);
    }
    const greedyMatch = /^-[a-zA-Z]*([CfKFoiTdIRrDwtOP])(.+)$/.exec(tok);
    if (greedyMatch?.[2]) {
      pushCandidate(greedyMatch[2]);
    }
    // Extract attached path tails after any leading short-flag letters before path delimiters
    // (catches `curl -fo/tmp/link`, `cp -ft/tmp/link_dir`, `curl -d@/tmp/link`, `wget -qO~/x`, `nsenter -mr..`).
    const trailingPathMatch = /^-[a-zA-Z]+([/~$@<].*|\.\.?\/.*)$/.exec(tok);
    if (trailingPathMatch?.[1]) {
      pushCandidate(trailingPathMatch[1]);
    }
    const directAttached = tok.slice(2).replace(/^["']|["']$/g, '');
    if (directAttached && /^-[CfKFoiTdIRrDwtOPabceE]/.test(tok)) {
      pushCandidate(directAttached);
    }
  }
  return candidatesToCheck;
}

export function checkRecursiveImplicitCwd(
  recCmd: string,
  argsAfterCmd: readonly string[],
  cmdBase: string,
  homeDir: string,
  gvHomes: readonly string[],
): ProductReachResult | null {
  if (!pathTouchesOrContainsHome(cmdBase, gvHomes, true)) return null;
  const isNarrowingPathToken = (token: string): boolean => {
    if (!token || token.startsWith('-')) return false;
    if (token === '.' || token === '..' || token.includes('/') || token.startsWith('~') || token.startsWith('$HOME') || token.startsWith('${HOME}')) {
      return true;
    }
    const norm = normalizeCandidatePath(token, cmdBase, homeDir);
    return Boolean(norm && existsSync(norm));
  };
  let hasExplicitPathArg = false;

  if (recCmd === 'find') {
    // For `find`, paths MUST appear before the first expression (`-flag`, `(`, `!`)
    for (const rawArg of argsAfterCmd) {
      const a = rawArg.replace(/^["']|["']$/g, '');
      if (!a) continue;
      if (a.startsWith('-') || a === '(' || a === '!' || a === ',') break;
      if (isNarrowingPathToken(a)) {
        hasExplicitPathArg = true;
        break;
      }
    }
  } else if (PATTERN_FIRST_SEARCH_CMDS.has(recCmd)) {
    // For rg/grep/ag/fd: first positional arg is the search pattern unless `-e`/`--regexp`/`-f`/`--file` was given
    // (Note: for `fd`, `-e` is `--extension`, NOT a pattern flag!)
    // Fail closed on unknown flags: any flag not in `isKnownBooleanSearchFlag` consumes the next token as its value.
    let hasExplicitPatternFlag = false;
    const positionals: string[] = [];
    let afterDoubleDash = false;
    for (let j = 0; j < argsAfterCmd.length; j += 1) {
      const a = argsAfterCmd[j]!.replace(/^["']|["']$/g, '');
      if (!a) continue;
      if (!afterDoubleDash && a === '--') {
        afterDoubleDash = true;
        continue;
      }
      if (!afterDoubleDash && a.startsWith('-')) {
        const isPatternFlag = recCmd === 'fd' || recCmd === 'fdfind'
          ? false
          : (a === '-e' || a === '--regexp' || a === '-f' || a === '--file' || a.startsWith('--regexp=') || a.startsWith('--file='));
        if (isPatternFlag) {
          hasExplicitPatternFlag = true;
        }
        if (!isKnownBooleanSearchFlag(recCmd, a)) {
          j += 1; // skip value token of known OR unknown value-taking flag (fail closed)
        }
        continue;
      }
      positionals.push(a);
    }
    const pathArgs = hasExplicitPatternFlag ? positionals : positionals.slice(1);
    hasExplicitPathArg = pathArgs.some((p) => isNarrowingPathToken(p));
  } else {
    // tree/du/tar/rsync/cp/ls -R: fail closed on any non-boolean flag (skipping its value token) and require a genuine narrowing path
    let afterDoubleDash = false;
    for (let j = 0; j < argsAfterCmd.length; j += 1) {
      const a = argsAfterCmd[j]!.replace(/^["']|["']$/g, '');
      if (!a) continue;
      if (!afterDoubleDash && a === '--') {
        afterDoubleDash = true;
        continue;
      }
      if (!afterDoubleDash && a.startsWith('-')) {
        if (!isKnownBooleanSearchFlag(recCmd, a)) j += 1;
        continue;
      }
      if (isNarrowingPathToken(a)) {
        hasExplicitPathArg = true;
        break;
      }
    }
  }

  if (!hasExplicitPathArg) {
    return { reachesProduct: true, reason: `Recursive command "${recCmd}" in "${cmdBase}" covers GoodVibes state directory.` };
  }
  return null;
}

export function stripMatchingQuotes(value: string): string {
  const trimmed = value.trim();
  if (
    trimmed.length >= 2
    && ((trimmed.startsWith('"') && trimmed.endsWith('"')) || (trimmed.startsWith("'") && trimmed.endsWith("'")))
  ) {
    return trimmed.slice(1, -1).trim();
  }
  return trimmed;
}

export function resolveLocalHostNames(): readonly string[] {
  const names = new Set<string>();
  try {
    const h = hostname().trim();
    if (h) names.add(h);
  } catch {
    // ignore
  }
  return [...names];
}

export function hostIsThisMachine(host: string, localHostNames: readonly string[]): boolean {
  const unquoted = stripMatchingQuotes(host);
  if (/[$`]/.test(unquoted)) return true;
  const withoutScheme = unquoted.replace(/^(?:ssh|scp|sftp|rsync):\/\//i, '').replace(/\/.*$/, '');
  const withoutUser = withoutScheme.replace(/^.*@/, '');
  const bracketed = /^\[([^\]]+)\](?::\d+)?$/.exec(withoutUser);
  const rawBare = (
    bracketed
      ? bracketed[1]!
      : withoutUser.includes(':') && withoutUser.indexOf(':') !== withoutUser.lastIndexOf(':')
        ? withoutUser
        : withoutUser.replace(/:\d+$/, '')
  ).replace(/%.*$/, '').toLowerCase();
  if (rawBare === '') return false;
  let canonical = rawBare;
  try {
    const parsed = new URL(`http://${rawBare.includes(':') ? `[${rawBare}]` : rawBare}`);
    canonical = parsed.hostname.toLowerCase();
    if (canonical.startsWith('[') && canonical.endsWith(']')) {
      canonical = canonical.slice(1, -1);
    }
  } catch {
    // keep rawBare
  }
  const bare = canonical.replace(/\.+$/, '');
  if (bare === '') return false;
  if (
    bare === 'localhost'
    || bare.startsWith('localhost.')
    || bare.endsWith('.localhost')
    || bare === '::1'
    || bare === '::'
    || bare === '0.0.0.0'
    || bare === '0'
    || /^127\./.test(bare)
    || /^::ffff:(?:7f[0-9a-f]{2}:[0-9a-f]{1,4}|127\.\d+\.\d+\.\d+|0:0)$/.test(bare)
  ) {
    return true;
  }
  return localHostNames.some((name) => {
    const lower = name.toLowerCase().replace(/\.+$/, '');
    return lower === bare || lower.split('.')[0] === bare;
  });
}

export function extractScpRemoteHost(operand: string): string | null {
  const clean = stripMatchingQuotes(operand);
  if (!clean) return null;
  if (/^(?:scp|sftp|ssh):\/\//i.test(clean)) {
    return clean.replace(/^(?:scp|sftp|ssh):\/\//i, '').replace(/\/.*$/, '');
  }
  // Skip Windows drive letters (e.g. C:\foo or C:/foo)
  if (/^[A-Za-z]:[\\/]/.test(clean)) return null;
  // Bracketed IPv6 remote spec: `[::1]:path` or `user@[::1]:path`
  const ipv6Match = /^(?:[^/@:\s]+@)?(\[[^\]]+\]):/.exec(clean);
  if (ipv6Match) return ipv6Match[1]!;
  const colonIdx = clean.indexOf(':');
  if (colonIdx <= 0) return null;
  const slashIdx = clean.indexOf('/');
  if (slashIdx >= 0 && slashIdx < colonIdx) return null;
  return clean.slice(0, colonIdx);
}

const MOSH_SAFE_BOOL_OPTS: ReadonlySet<string> = new Set([
  'a', 'n', '4', '6', 'no-init', 'no-ssh-pty', 'help', 'version', 'local', 'predict-overwrite',
]);
const MOSH_SAFE_VALUE_OPTS: ReadonlySet<string> = new Set([
  'p', 'port', 'bind-server', 'family', 'predict', 'experimental-remote-ip',
]);

export function checkRemoteShellArgs(
  name: string,
  args: readonly string[],
  localHostNames: readonly string[],
  argBuiltFlags?: readonly boolean[],
): ProductReachResult | null {
  let firstPosIdx = args.length;
  for (let at = 0; at < args.length; at += 1) {
    const word = args[at]!;
    if (word === '--') {
      firstPosIdx = at + 1;
      break;
    }
    if (argBuiltFlags?.[at]) {
      return { reachesProduct: true, reason: `Remote shell "${name}" uses dynamic option or host "${word}".` };
    }
    if (!word.startsWith('-') || word === '-') {
      firstPosIdx = at;
      break;
    }
    if (name === 'mosh') {
      // mosh uses Perl Getopt::Long, which accepts BOTH `--opt` and single-dash `-opt` as well as unique prefixes
      // (e.g. `--ss=...`, `-ssh=...`, `--cl=...`, `-se=...`). Fail closed on anything outside the safe allowlist.
      const optBody = word.startsWith('--') ? word.slice(2) : word.slice(1);
      const eq = optBody.indexOf('=');
      const optName = (eq >= 0 ? optBody.slice(0, eq) : optBody).toLowerCase();
      if (MOSH_SAFE_BOOL_OPTS.has(optName) && eq < 0) {
        continue;
      }
      if (MOSH_SAFE_VALUE_OPTS.has(optName)) {
        if (eq < 0) {
          at += 1;
          if (argBuiltFlags?.[at]) {
            return { reachesProduct: true, reason: `Remote shell "mosh" uses dynamic value for "${word}".` };
          }
        }
        continue;
      }
      return {
        reachesProduct: true,
        reason: `Remote shell "mosh" uses executable override or unrecognized option (${word}).`,
      };
    }
    if (word.startsWith('--')) {
      continue;
    }
    for (let i = 1; i < word.length; i += 1) {
      const flag = word[i]!;
      if (flag === 'F' || flag === 'J') {
        return { reachesProduct: true, reason: `Remote shell "${name}" uses -${flag} config/jump option.` };
      }
      if ((name === 'scp' || name === 'sftp') && (flag === 'S' || flag === 'D')) {
        return { reachesProduct: true, reason: `Remote file transfer "${name}" uses -${flag} executable override option.` };
      }
      if (flag === 'o') {
        const hasAttached = i < word.length - 1;
        const optVal = hasAttached ? word.slice(i + 1) : (args[++at] ?? '');
        const optValBuilt = hasAttached ? argBuiltFlags?.[at] : argBuiltFlags?.[at];
        if (optValBuilt || /[$`]/.test(optVal)) {
          return { reachesProduct: true, reason: `Remote shell "${name}" uses dynamic -o option "${optVal}".` };
        }
        if (SSH_EXEC_OPT_VAL_RE.test(optVal)) {
          return { reachesProduct: true, reason: `Remote shell "${name}" uses exec option "${optVal}".` };
        }
        const kv = /^\s*([A-Za-z0-9]+)\s*(?:=|\s+)\s*(.+)$/.exec(optVal);
        if (kv !== null) {
          const optKey = kv[1]!.toLowerCase();
          const optArg = stripMatchingQuotes(kv[2]!);
          if (optKey === 'hostname' && hostIsThisMachine(optArg, localHostNames)) {
            return { reachesProduct: true, reason: `Remote shell "${name}" targets local host via HostName.` };
          }
          if (optKey === 'proxyjump' && optArg.split(',').some((hop) => hostIsThisMachine(hop.trim(), localHostNames))) {
            return { reachesProduct: true, reason: `Remote shell "${name}" jumps through local host.` };
          }
        }
        break;
      }
      const isValFlag =
        name === 'scp'
          ? SCP_VALUE_FLAGS.has(flag)
          : name === 'sftp'
            ? SFTP_VALUE_FLAGS.has(flag)
            : (SSH_VALUE_FLAGS.has(flag) || (name === 'autossh' && flag === 'M'));
      if (isValFlag) {
        if (i === word.length - 1) at += 1;
        break;
      }
    }
  }
  if (name === 'scp') {
    for (let j = firstPosIdx; j < args.length; j += 1) {
      const operand = args[j]!;
      if (argBuiltFlags?.[j]) {
        return { reachesProduct: true, reason: `Remote file transfer "scp" uses dynamic operand "${operand}".` };
      }
      const remoteHost = extractScpRemoteHost(operand);
      if (remoteHost !== null && hostIsThisMachine(remoteHost, localHostNames)) {
        return { reachesProduct: true, reason: `Remote file transfer "scp" connects to this machine ("${operand}").` };
      }
    }
    return null;
  }
  const host = args[firstPosIdx];
  if (host !== undefined) {
    if (argBuiltFlags?.[firstPosIdx]) {
      return { reachesProduct: true, reason: `Remote shell "${name}" targets dynamic host "${host}".` };
    }
    const candidateHost = name === 'sftp' ? (extractScpRemoteHost(host) ?? host) : host;
    if (hostIsThisMachine(candidateHost, localHostNames)) {
      return { reachesProduct: true, reason: `Remote shell "${name}" connects to this machine ("${host}").` };
    }
  }
  return null;
}

export function extractRsyncRemoteHost(operand: string): string | null {
  const clean = stripMatchingQuotes(operand);
  if (!clean) return null;
  if (/^rsync:\/\//i.test(clean)) {
    try {
      const parsed = new URL(clean);
      if (parsed.hostname) return parsed.hostname;
    } catch {
      // Fallback to authority extraction below
    }
    return clean.replace(/^rsync:\/\//i, '').replace(/\/.*$/, '') || null;
  }
  return extractScpRemoteHost(clean);
}

const RSYNC_VALUE_LONG_FLAGS: ReadonlySet<string> = new Set([
  '--exclude', '--include', '--filter', '--exclude-from', '--include-from',
  '--compare-dest', '--copy-dest', '--link-dest', '--temp-dir', '--backup-dir', '--suffix',
  '--bwlimit', '--timeout', '--contimeout', '--address', '--port', '--sockopts', '--outbuf',
  '--iconv', '--chmod', '--chown', '--usermap', '--groupmap', '--out-format', '--log-file',
  '--log-file-format', '--password-file', '--early-input', '--write-batch', '--only-write-batch',
  '--read-batch', '--protocol', '--checksum-choice', '--compress-choice', '--compress-level',
  '--skip-compress', '--max-size', '--min-size', '--max-delete', '--max-alloc', '--partial-dir',
  '--info', '--debug', '--config', '--dparam', '--modify-window', '--block-size',
  '--remote-option', '--copy-as', '--stop-after', '--stop-at', '--stderr',
]);
const RSYNC_BOOL_LONG_FLAGS: ReadonlySet<string> = new Set([
  '--archive', '--verbose', '--quiet', '--checksum', '--recursive', '--relative', '--no-relative',
  '--no-implied-dirs', '--backup', '--update', '--inplace', '--append', '--append-verify',
  '--dirs', '--links', '--copy-links', '--copy-unsafe-links', '--safe-links', '--munge-links',
  '--copy-dirlinks', '--keep-dirlinks', '--hard-links', '--perms', '--executability', '--acls',
  '--xattrs', '--owner', '--group', '--devices', '--specials', '--times', '--atimes', '--crtimes',
  '--omit-dir-times', '--omit-link-times', '--super', '--fake-super', '--sparse', '--preallocate',
  '--dry-run', '--whole-file', '--no-whole-file', '--one-file-system', '--existing',
  '--ignore-existing', '--remove-source-files', '--del', '--delete', '--delete-before',
  '--delete-during', '--delete-delay', '--delete-after', '--delete-excluded', '--ignore-missing-args',
  '--delete-missing-args', '--ignore-errors', '--force', '--partial', '--delay-updates',
  '--prune-empty-dirs', '--numeric-ids', '--ignore-times', '--size-only', '--compress',
  '--cvs-exclude', '--from0', '--protect-args', '--secluded-args', '--no-secluded-args',
  '--blocking-io', '--no-blocking-io', '--stats', '--8-bit-output', '--human-readable',
  '--progress', '--itemize-changes', '--list-only', '--ipv4', '--ipv6', '--version', '--help',
  '--fsync', '--open-noatime', '--fuzzy', '--mkpath', '--old-args',
]);
const RSYNC_BOOL_SHORT_CHARS: ReadonlySet<string> = new Set([
  'a', 'v', 'q', 'c', 'r', 'R', 'b', 'u', 'd', 'l', 'L', 'k', 'K', 'H', 'p', 'E', 'A', 'X',
  'o', 'g', 't', 'O', 'J', 'D', 'S', 'n', 'W', 'x', 'z', 'C', 'F', 'i', 's', '0', '4', '6',
  '8', 'h', 'P', 'I', 'm', 'U', 'y', 'V',
]);

export function checkRsyncArgs(
  args: readonly string[],
  localHostNames: readonly string[],
  argBuiltFlags?: readonly boolean[],
): ProductReachResult | null {
  let afterDoubleDash = false;
  let prevFlagCouldTakeValue = false;
  for (let i = 0; i < args.length; i += 1) {
    const word = args[i]!;
    if (!afterDoubleDash && word === '--') {
      if (prevFlagCouldTakeValue) {
        prevFlagCouldTakeValue = false;
        continue;
      }
      afterDoubleDash = true;
      continue;
    }
    prevFlagCouldTakeValue = false;
    if (!afterDoubleDash && argBuiltFlags?.[i]) {
      return { reachesProduct: true, reason: `Command "rsync" uses dynamic option or operand "${word}".` };
    }
    if (!afterDoubleDash && word.startsWith('-') && word !== '-') {
      if (
        word === '-e'
        || word === '--rsh'
        || word.startsWith('--rsh=')
        || word === '--rsync-path'
        || word.startsWith('--rsync-path=')
      ) {
        return { reachesProduct: true, reason: `Command "rsync" uses arbitrary remote shell/program option (${word}).` };
      }
      if (word === '--files-from' || word.startsWith('--files-from=')) {
        return { reachesProduct: true, reason: `Command "rsync" reads target paths dynamically via ${word}.` };
      }
      if (word.startsWith('--')) {
        if (!word.includes('=')) {
          if (RSYNC_VALUE_LONG_FLAGS.has(word)) {
            if (i + 1 < args.length) i += 1;
          } else if (!RSYNC_BOOL_LONG_FLAGS.has(word)) {
            prevFlagCouldTakeValue = true;
          }
        }
        continue;
      }
      if (word.length > 2) {
        const eMatch = matchShortValueFlag(word, args[i + 1], 'e', RSYNC_OTHER_SHORT_VALUE_FLAGS);
        if (eMatch) {
          return { reachesProduct: true, reason: `Command "rsync" uses -e remote shell option (${word}).` };
        }
      }
      if (word.length >= 2) {
        for (let pos = 1; pos < word.length; pos += 1) {
          const ch = word[pos]!;
          if (RSYNC_OTHER_SHORT_VALUE_FLAGS.has(ch) || ch === '@') {
            if (pos === word.length - 1 && i + 1 < args.length) {
              i += 1;
            }
            break;
          }
          if (!RSYNC_BOOL_SHORT_CHARS.has(ch)) {
            prevFlagCouldTakeValue = true;
            break;
          }
        }
      }
      continue;
    }
    const remoteHost = extractRsyncRemoteHost(word);
    if (remoteHost !== null && hostIsThisMachine(remoteHost, localHostNames)) {
      return { reachesProduct: true, reason: `Command "rsync" connects to this machine ("${word}").` };
    }
  }
  return null;
}

export const TAR_SAFE_BOOL_LONG_FLAGS: ReadonlySet<string> = new Set([
  '--create', '--extract', '--get', '--list', '--append', '--update', '--catenate', '--concatenate',
  '--compare', '--diff', '--delete',
  '--gzip', '--gunzip', '--ungzip', '--bzip2', '--xz', '--lzip', '--lzma', '--lzop', '--zstd',
  '--auto-compress', '--no-auto-compress', '--compress', '--uncompress',
  '--verbose', '--preserve-permissions', '--same-permissions', '--same-owner', '--no-same-owner',
  '--no-same-permissions', '--numeric-owner', '--keep-old-files', '--skip-old-files', '--overwrite',
  '--unlink-first', '--recursive-unlink', '--remove-files', '--dereference', '--hard-dereference',
  '--one-file-system', '--sparse', '--utc', '--full-time', '--show-omitted-dirs',
  '--ignore-zeros', '--read-full-records', '--check-links', '--no-recursion', '--recursion',
  '--null', '--no-null', '--unquote', '--no-unquote', '--ignore-case', '--no-ignore-case',
  '--wildcards', '--no-wildcards', '--anchored', '--no-anchored', '--wildcards-match-slash',
  '--exclude-vcs', '--exclude-vcs-ignores', '--exclude-backups', '--exclude-caches',
  '--exclude-caches-under', '--exclude-caches-all', '--xattrs', '--no-xattrs', '--acls', '--no-acls',
  '--selinux', '--no-selinux', '--no-mac-metadata', '--disable-copyfile',
  '--delay-directory-restore', '--no-delay-directory-restore', '--keep-directory-symlink',
  '--keep-newer-files', '--touch', '--to-stdout', '--test-label', '--verify', '--multi-volume',
  '--seek', '--no-seek', '--check-device', '--no-check-device', '--clamp-mtime',
  '--verbatim-files-from', '--no-verbatim-files-from', '--restrict',
  '--help', '--version', '--usage', '--show-defaults',
]);

export const TAR_SAFE_VALUE_LONG_FLAGS: ReadonlySet<string> = new Set([
  '--directory', '--exclude', '--exclude-from', '--strip-components', '--strip',
  '--transform', '--xform', '--format', '--blocking-factor', '--record-size', '--tape-length',
  '--label', '--newer', '--after-date', '--newer-mtime', '--mtime', '--owner', '--group', '--mode',
  '--sort', '--quoting-style', '--add-file', '--starting-file', '--listed-incremental', '--level',
  '--suffix', '--warning', '--exclude-tag', '--exclude-tag-under', '--exclude-tag-all',
  '--owner-map', '--group-map', '--index-file',
]);

export const TAR_SAFE_OPTIONAL_LONG_FLAGS: ReadonlySet<string> = new Set([
  '--checkpoint', '--backup', '--totals', '--sparse-version',
]);

const TAR_SAFE_BOOL_SHORT_CHARS: ReadonlySet<string> = new Set([
  'A', 'c', 'd', 'r', 't', 'u', 'x',
  'a', 'j', 'J', 'z', 'Z',
  'v', 'p', 'k', 'U', 'm', 'O', 'S', 'h', 'l', 'M', 'P', 'R', 'w', 'W', 'i', 'B', 'G', 'o',
  'q', '0', '1', '2', '3', '4', '5', '6', '7', '8', '9',
]);

export function checkTarArgs(
  args: readonly string[],
  localHostNames: readonly string[],
  argBuiltFlags?: readonly boolean[],
): ProductReachResult | null {
  let forceLocal = false;
  let prevFlagCouldTakeValue = false;
  const archiveOperands: string[] = [];
  for (let i = 0; i < args.length; i += 1) {
    const word = args[i]!;
    if (word === '--') {
      if (prevFlagCouldTakeValue) {
        prevFlagCouldTakeValue = false;
        continue;
      }
      break;
    }
    prevFlagCouldTakeValue = false;
    if (argBuiltFlags?.[i]) {
      return {
        reachesProduct: true,
        reason: `Command "tar" uses dynamic option or operand "${word}".`,
      };
    }
    if (i === 0 && !word.startsWith('-') && /^[A-Za-z0-9]+$/.test(word)) {
      if (/[IF]/.test(word)) {
        return {
          reachesProduct: true,
          reason: `Command "tar" executes arbitrary program via old-style option bundle (${word}).`,
        };
      }
      if (word.includes('T')) {
        return {
          reachesProduct: true,
          reason: `Command "tar" reads target paths dynamically via old-style option bundle (${word}).`,
        };
      }
      let cursor = 1;
      for (let j = 0; j < word.length; j += 1) {
        const ch = word[j]!;
        if (ch === 'f') {
          const archive = args[cursor];
          if (archive !== undefined) {
            archiveOperands.push(archive);
            cursor += 1;
          }
        } else if (TAR_OTHER_SHORT_VALUE_FLAGS.has(ch)) {
          if (cursor < args.length) cursor += 1;
        }
      }
      i = cursor - 1;
      continue;
    }
    if (!word.startsWith('-') || word === '-') continue;
    if (word === '--force-local') {
      forceLocal = true;
      continue;
    }
    if (word === '--file') {
      const archive = args[i + 1];
      if (archive !== undefined) {
        archiveOperands.push(archive);
        i += 1;
      }
      continue;
    }
    if (word.startsWith('--file=')) {
      archiveOperands.push(word.slice('--file='.length));
      continue;
    }
    if (word === '--files-from' || word.startsWith('--files-from=')) {
      return { reachesProduct: true, reason: `Command "tar" reads target file paths dynamically via ${word}.` };
    }
    if (word === '--to-command' || word.startsWith('--to-command=')) {
      return { reachesProduct: true, reason: `Command "tar" executes arbitrary command via ${word}.` };
    }
    if (word === '--use-compress-program' || word.startsWith('--use-compress-program=')) {
      return { reachesProduct: true, reason: `Command "tar" executes arbitrary compress program via ${word}.` };
    }
    if (
      word === '--rsh-command' || word.startsWith('--rsh-command=')
      || word === '--rmt-command' || word.startsWith('--rmt-command=')
      || word === '--info-script' || word.startsWith('--info-script=')
      || word === '--new-volume-script' || word.startsWith('--new-volume-script=')
    ) {
      return { reachesProduct: true, reason: `Command "tar" executes arbitrary program via ${word}.` };
    }
    if (word.startsWith('--checkpoint-action=')) {
      const val = word.slice('--checkpoint-action='.length);
      if (/^exec=/i.test(val) || /[$`]/.test(val)) {
        return { reachesProduct: true, reason: `Command "tar" executes arbitrary command via ${word}.` };
      }
      continue;
    }
    if (word === '--checkpoint-action') {
      const next = args[i + 1];
      if (next === undefined || /^exec=/i.test(next) || /[$`]/.test(next)) {
        return { reachesProduct: true, reason: `Command "tar" executes arbitrary command via --checkpoint-action.` };
      }
      i += 1;
      continue;
    }
    if (word.startsWith('--')) {
      const eq = word.indexOf('=');
      if (eq > 0) {
        const flagName = word.slice(0, eq);
        if (TAR_SAFE_VALUE_LONG_FLAGS.has(flagName) || TAR_SAFE_OPTIONAL_LONG_FLAGS.has(flagName)) {
          continue;
        }
        return { reachesProduct: true, reason: `Command "tar" uses unrecognized or abbreviated long option "${word}".` };
      }
      if (TAR_SAFE_VALUE_LONG_FLAGS.has(word)) {
        if (i + 1 < args.length) i += 1;
        continue;
      }
      if (TAR_SAFE_BOOL_LONG_FLAGS.has(word) || TAR_SAFE_OPTIONAL_LONG_FLAGS.has(word)) {
        continue;
      }
      return { reachesProduct: true, reason: `Command "tar" uses unrecognized or abbreviated long option "${word}".` };
    }
    if (word === '-I' || word === '-F') {
      return { reachesProduct: true, reason: `Command "tar" executes arbitrary program via ${word}.` };
    }
    if (!word.startsWith('--') && word.length >= 2) {
      const iMatch = matchShortValueFlag(word, args[i + 1], 'I', TAR_OTHER_SHORT_VALUE_FLAGS);
      if (iMatch) {
        return { reachesProduct: true, reason: `Command "tar" executes arbitrary compress program via ${word}.` };
      }
      const fScriptMatch = matchShortValueFlag(word, args[i + 1], 'F', TAR_OTHER_SHORT_VALUE_FLAGS);
      if (fScriptMatch) {
        return { reachesProduct: true, reason: `Command "tar" executes arbitrary script via ${word}.` };
      }
      // Walk short cluster character-by-character so ALL value-taking short options (`-f`, `-V`, `-C`,
      // `-b`, `-T`, `-X`, `-L`, `-K`, `-N`, `-H`, `-g`) consume their separate value token (preventing
      // `-V -- --checkpoint-action=exec=...` and `-V --force-local ...` desyncs).
      for (let pos = 1; pos < word.length; pos += 1) {
        const ch = word[pos]!;
        if (ch === 'T') {
          return { reachesProduct: true, reason: `Command "tar" reads target file paths dynamically via ${word}.` };
        }
        if (ch === 'f') {
          const attached = word.slice(pos + 1);
          if (attached.length > 0) {
            archiveOperands.push(attached);
          } else if (i + 1 < args.length) {
            archiveOperands.push(args[++i]!);
          }
          break;
        }
        if (TAR_OTHER_SHORT_VALUE_FLAGS_FOR_F.has(ch)) {
          if (pos === word.length - 1 && i + 1 < args.length) {
            i += 1;
          }
          break;
        }
        if (!TAR_SAFE_BOOL_SHORT_CHARS.has(ch)) {
          prevFlagCouldTakeValue = true;
          break;
        }
      }
    }
  }
  if (!forceLocal) {
    for (const archive of archiveOperands) {
      const remoteHost = extractScpRemoteHost(archive);
      if (remoteHost !== null && hostIsThisMachine(remoteHost, localHostNames)) {
        return {
          reachesProduct: true,
          reason: `Command "tar" connects to remote archive on this machine ("${archive}").`,
        };
      }
    }
  }
  return null;
}

const CURL_SHORT_VALUE_FLAGS_OTHER_THAN_K: ReadonlySet<string> = new Set([
  'A', 'b', 'c', 'C', 'd', 'D', 'e', 'E', 'F', 'H', 'm', 'o', 'Q', 'r', 't', 'T', 'u', 'U', 'w', 'x', 'X', 'y', 'Y', 'z',
]);
const WGET_SHORT_VALUE_FLAGS_OTHER_THAN_I: ReadonlySet<string> = new Set([
  'o', 'a', 't', 'O', 'B', 'e', 'T', 'w', 'Q', 'U', 'P', 'l', 'A', 'R', 'D', 'X',
]);
const CPIO_SHORT_VALUE_FLAGS_OTHER_THAN_OP: ReadonlySet<string> = new Set([
  'C', 'D', 'F', 'H', 'I', 'M', 'O', 'R',
]);
const SOCAT_FILE_OR_SOCKET_KEYWORD_RE =
  /^(?:OPEN|FILE|GOPEN|CREATE|PIPE|UNIX(?:-(?:CONNECT|CLIENT|SENDTO|LISTEN|RECV|RECVFROM|DGRAM|L))?|ABSTRACT(?:-(?:CONNECT|CLIENT|SENDTO|LISTEN|RECV|RECVFROM))?)$/i;

/**
 * Fail closed on utilities that read arbitrary target file paths or URLs from stdin,
 * external file lists, or config files (`find -files0-from`, `sort`/`wc`/`du --files0-from`,
 * `curl -K`/`--config`/`--expand-*`, `wget -i`/`--input-file`/`--config`, `cpio -o`/`-p`/`-E`,
 * `zip -@`/`--names-stdin`, `7z`/`jar @listfile`).
 */
export function checkFileListOrConfigReaderArgs(
  name: string,
  args: readonly string[],
  argBuiltFlags?: readonly boolean[],
): ProductReachResult | null {
  if (name === 'find') {
    for (let i = 0; i < args.length; i += 1) {
      const a = args[i]!;
      if (a === '-files0-from' || a.startsWith('-files0-from=')) {
        return {
          reachesProduct: true,
          reason: `Command "find" reads starting paths dynamically via ${a}.`,
        };
      }
    }
    return null;
  }

  if (name === 'sort' || name === 'wc' || name === 'du') {
    for (let i = 0; i < args.length; i += 1) {
      const a = args[i]!;
      if (a === '--') break;
      if (argBuiltFlags?.[i] && a.startsWith('-')) {
        return { reachesProduct: true, reason: `Command "${name}" uses dynamic option "${a}".` };
      }
      if (matchesLongOpt(a, '--files0-from', 4)) {
        return {
          reachesProduct: true,
          reason: `Command "${name}" reads target file paths dynamically via ${a}.`,
        };
      }
    }
    return null;
  }

  if (name === 'curl') {
    for (let i = 0; i < args.length; i += 1) {
      const a = args[i]!;
      if (a === '--') break;
      if (!a.startsWith('-') || a === '-') continue;
      if (a === '-K' || a === '--config' || a.startsWith('--config=') || a.startsWith('--expand-')) {
        return {
          reachesProduct: true,
          reason: `Command "curl" reads URLs/options dynamically via ${a}.`,
        };
      }
      if (!a.startsWith('--') && a.length >= 2) {
        if (matchShortValueFlag(a, args[i + 1], 'K', CURL_SHORT_VALUE_FLAGS_OTHER_THAN_K) !== undefined) {
          return {
            reachesProduct: true,
            reason: `Command "curl" reads URLs/options dynamically via ${a}.`,
          };
        }
        // Advance past separate value of other curl short value flags (e.g. `-H`, `-d`, `-u`) so their value isn't misparsed.
        for (let pos = 1; pos < a.length; pos += 1) {
          const ch = a[pos]!;
          if (CURL_SHORT_VALUE_FLAGS_OTHER_THAN_K.has(ch)) {
            if (pos === a.length - 1 && i + 1 < args.length) i += 1;
            break;
          }
        }
      }
    }
    return null;
  }

  if (name === 'wget') {
    for (let i = 0; i < args.length; i += 1) {
      const a = args[i]!;
      if (a === '--') break;
      if (!a.startsWith('-') || a === '-') continue;
      if (
        a === '-i'
        || a === '--input-file'
        || a.startsWith('--input-file=')
        || a === '--config'
        || a.startsWith('--config=')
      ) {
        return {
          reachesProduct: true,
          reason: `Command "wget" reads URLs/options dynamically via ${a}.`,
        };
      }
      if (!a.startsWith('--') && a.length >= 2) {
        if (matchShortValueFlag(a, args[i + 1], 'i', WGET_SHORT_VALUE_FLAGS_OTHER_THAN_I) !== undefined) {
          return {
            reachesProduct: true,
            reason: `Command "wget" reads URLs dynamically via ${a}.`,
          };
        }
        for (let pos = 1; pos < a.length; pos += 1) {
          const ch = a[pos]!;
          if (WGET_SHORT_VALUE_FLAGS_OTHER_THAN_I.has(ch)) {
            if (pos === a.length - 1 && i + 1 < args.length) i += 1;
            break;
          }
        }
      }
    }
    return null;
  }

  if (name === 'cpio') {
    for (let i = 0; i < args.length; i += 1) {
      const a = args[i]!;
      if (a === '--') break;
      if (!a.startsWith('-') || a === '-') continue;
      if (
        a === '--create'
        || a === '--pass-through'
        || a === '--pattern-file'
        || a.startsWith('--pattern-file=')
      ) {
        return {
          reachesProduct: true,
          reason: `Command "cpio" reads target file paths dynamically via ${a}.`,
        };
      }
      if (!a.startsWith('--') && a.length >= 2) {
        for (let pos = 1; pos < a.length; pos += 1) {
          const ch = a[pos]!;
          if (ch === 'o' || ch === 'p' || ch === 'E') {
            return {
              reachesProduct: true,
              reason: `Command "cpio" reads target file paths dynamically via ${a}.`,
            };
          }
          if (CPIO_SHORT_VALUE_FLAGS_OTHER_THAN_OP.has(ch)) {
            if (pos === a.length - 1 && i + 1 < args.length) i += 1;
            break;
          }
        }
      }
    }
    return null;
  }

  if (name === 'zip') {
    for (let i = 0; i < args.length; i += 1) {
      const a = args[i]!;
      if (a === '--') break;
      if (a === '-@' || a === '--names-stdin') {
        return {
          reachesProduct: true,
          reason: `Command "zip" reads target file paths dynamically from stdin via ${a}.`,
        };
      }
      if (a.startsWith('-') && !a.startsWith('--') && a.length > 2 && a.includes('@')) {
        return {
          reachesProduct: true,
          reason: `Command "zip" reads target file paths dynamically from stdin via ${a}.`,
        };
      }
    }
    return null;
  }

  if (name === '7z' || name === '7za' || name === '7zz' || name === 'jar') {
    for (const a of args) {
      if (a.startsWith('@') && a.length > 1) {
        return {
          reachesProduct: true,
          reason: `Command "${name}" reads target file paths dynamically from list file "${a}".`,
        };
      }
    }
    return null;
  }

  return null;
}

/**
 * Inspect `socat` CLI write flags (`-r`, `-R`, `-L`, `-W`, `-lf`) and file/Unix-socket address
 * specs (`OPEN:`, `FILE:`, `GOPEN:`, `CREATE:`, `PIPE:`, `UNIX-CONNECT:`, `UNIX-LISTEN:`, etc.)
 * plus path-bearing address options (`chdir=`, `chroot=`, `capath=`, `bind=`, `cafile=`, `cert=`, `key=`, `lockfile=`).
 */
export function checkSocatArgs(
  words: readonly ShellWord[],
  cmdBase: string,
  homeDir: string,
  gvHomes: readonly string[],
  assignedValues?: ReadonlyMap<string, readonly string[]>,
): ProductReachResult | null {
  const { addresses, writeFiles } = parseSocatCliArgs(words.slice(1));
  for (const wf of writeFiles) {
    if (shellPathCandidateReachesHomes(wf.path, cmdBase, gvHomes, homeDir, false, wf.source.built, assignedValues, true)) {
      return {
        reachesProduct: true,
        reason: `Command "socat" log/lock/dump file "${wf.path}" reaches GoodVibes state directory.`,
      };
    }
  }
  for (const addrWord of addresses) {
    for (const seg of splitSocatDualAddresses(addrWord.value)) {
      const parsed = splitSocatAddressKeywordAndRest(seg);
      if (!parsed) {
        const bare = unquoteSocatArg(seg.trim());
        if (bare && bare !== '-' && shellPathCandidateReachesHomes(bare, cmdBase, gvHomes, homeDir, false, addrWord.built, assignedValues, true)) {
          return {
            reachesProduct: true,
            reason: `Command "socat" address "${bare}" reaches GoodVibes state directory.`,
          };
        }
        continue;
      }
      const { param, options } = splitSocatAddressParamAndOptions(parsed.rest);
      if (SOCAT_FILE_OR_SOCKET_KEYWORD_RE.test(parsed.keyword)) {
        const target = unquoteSocatArg(param).trim();
        if (target && shellPathCandidateReachesHomes(target, cmdBase, gvHomes, homeDir, false, addrWord.built, assignedValues, true)) {
          return {
            reachesProduct: true,
            reason: `Command "socat" ${parsed.keyword} target "${target}" reaches GoodVibes state directory.`,
          };
        }
      }
      if (options) {
        for (const opt of options.split(',')) {
          const eq = opt.indexOf('=');
          if (eq <= 0) continue;
          const key = opt.slice(0, eq).trim().toLowerCase();
          const val = unquoteSocatArg(opt.slice(eq + 1).trim());
          if (!val) continue;
          if (key === 'chroot' || key === 'chdir' || key === 'capath') {
            if (shellPathCandidateReachesHomes(val, cmdBase, gvHomes, homeDir, true, addrWord.built, assignedValues, true)) {
              return {
                reachesProduct: true,
                reason: `Command "socat" address option "${key}=${val}" reaches or encloses GoodVibes state directory.`,
              };
            }
          } else if (key === 'bind' || key === 'cafile' || key === 'cert' || key === 'key' || key === 'lockfile') {
            if (shellPathCandidateReachesHomes(val, cmdBase, gvHomes, homeDir, false, addrWord.built, assignedValues, true)) {
              return {
                reachesProduct: true,
                reason: `Command "socat" address option "${key}=${val}" reaches GoodVibes state directory.`,
              };
            }
          }
        }
      }
    }
  }
  return null;
}

export function matchShortValueFlag(
  token: string,
  nextToken: string | undefined,
  targetChar: string,
  otherValueFlags: ReadonlySet<string>,
): { readonly value: string | undefined; readonly step: number } | undefined {
  if (!token.startsWith('-') || token.startsWith('--') || token.length < 2) return undefined;
  for (let pos = 1; pos < token.length; pos += 1) {
    const ch = token[pos]!;
    if (ch === targetChar) {
      if (pos === token.length - 1) {
        return { value: nextToken, step: nextToken !== undefined ? 2 : 1 };
      }
      return { value: token.slice(pos + 1), step: 1 };
    }
    if (!/[A-Za-z]/.test(ch) || otherValueFlags.has(ch) || otherValueFlags.has(`-${ch}`)) {
      return undefined;
    }
  }
  return undefined;
}

export function hasShortBoolFlag(
  token: string,
  targetChar: string,
  valueFlags: ReadonlySet<string>,
): boolean {
  if (!token.startsWith('-') || token.startsWith('--') || token.length < 2) return false;
  for (let pos = 1; pos < token.length; pos += 1) {
    const ch = token[pos]!;
    if (ch === targetChar) return true;
    if (!/[A-Za-z]/.test(ch) || valueFlags.has(ch) || valueFlags.has(`-${ch}`)) return false;
  }
  return false;
}

export function checkGitExecArgs(
  args: readonly string[],
  cmdBase?: string,
  homeDir?: string,
  gvHomes?: readonly string[],
  argBuiltFlags?: readonly boolean[],
  assignedValues?: ReadonlyMap<string, readonly string[]>,
): ProductReachResult | null {
  const gitConfigPairRuns = (pair: string | undefined, isBuilt?: boolean): boolean => {
    if (pair === undefined || isBuilt) return true;
    const key = (pair.split('=')[0] ?? '').trim().toLowerCase();
    if (key === '' || /[$`]/.test(key)) return true;
    return GIT_RUNNING_KEY_RE.test(key);
  };
  let effectiveGitCwd = cmdBase;
  const checkGitDirAncestor = (rawDir: string | undefined, isBuilt: boolean | undefined, label: string): ProductReachResult | null => {
    if (!cmdBase || !gvHomes || homeDir === undefined) return null;
    if (rawDir === undefined || rawDir.trim() === '') return null;
    if (shellPathCandidateReachesHomes(rawDir, effectiveGitCwd ?? cmdBase, gvHomes, homeDir, true, isBuilt, assignedValues, true)) {
      return { reachesProduct: true, reason: `Command git ${label} "${rawDir}" reaches or encloses GoodVibes state directory.` };
    }
    return null;
  };
  const GIT_GLOBAL_BOOL_FLAGS = new Set([
    '-p', '--paginate', '-P', '--no-pager', '--bare', '--no-replace-objects',
    '--literal-pathspecs', '--glob-pathspecs', '--noglob-pathspecs', '--icase-pathspecs',
    '--no-optional-locks', '-v', '--version', '-h', '--help', '--html-path', '--man-path', '--info-path',
  ]);
  let at = 0;
  let prevGlobalFlagCouldTakeValue = false;
  for (; at < args.length; at += 1) {
    const word = args[at]!;
    if (word === '--') {
      if (prevGlobalFlagCouldTakeValue) {
        prevGlobalFlagCouldTakeValue = false;
        continue;
      }
      return null;
    }
    prevGlobalFlagCouldTakeValue = false;
    if (argBuiltFlags?.[at]) {
      return { reachesProduct: true, reason: `Command "git" uses dynamic option or subcommand "${word}".` };
    }
    const isSeparateConfig = word === '-c' || word === '--config-env';
    const pair = isSeparateConfig
      ? args[++at]
      : word.startsWith('--config-env=')
        ? word.slice('--config-env='.length)
        : /^-c./.test(word)
          ? word.slice(2)
          : undefined;
    if (pair !== undefined || isSeparateConfig) {
      const pairBuilt = isSeparateConfig ? argBuiltFlags?.[at] : argBuiltFlags?.[at];
      if (gitConfigPairRuns(pair, pairBuilt)) {
        return { reachesProduct: true, reason: `Command sets git execution/hook config "${pair ?? word}".` };
      }
      continue;
    }
    if (word === '--exec-path' || word.startsWith('--exec-path=')) {
      if (word !== '--exec-path' || args[at + 1] !== undefined) {
        return { reachesProduct: true, reason: 'Command overrides git --exec-path.' };
      }
      continue;
    }
    if (word === '-C' || (/^-C./.test(word))) {
      const hasAttached = word.length > 2;
      const dirVal = hasAttached ? word.slice(2) : args[++at];
      const dirBuilt = argBuiltFlags?.[at];
      const hit = checkGitDirAncestor(dirVal, dirBuilt, '-C');
      if (hit) return hit;
      if (dirVal && effectiveGitCwd && homeDir !== undefined && !dirBuilt) {
        const nextDir = normalizeCandidatePath(dirVal, effectiveGitCwd, homeDir);
        if (nextDir) effectiveGitCwd = nextDir;
      }
      continue;
    }
    if (word === '--work-tree' || word.startsWith('--work-tree=')) {
      const hasEq = word.includes('=');
      const dirVal = hasEq ? word.slice('--work-tree='.length) : args[++at];
      const dirBuilt = argBuiltFlags?.[at];
      const hit = checkGitDirAncestor(dirVal, dirBuilt, '--work-tree');
      if (hit) return hit;
      continue;
    }
    if (word === '--git-dir' || word.startsWith('--git-dir=')) {
      const hasEq = word.includes('=');
      const dirVal = hasEq ? word.slice('--git-dir='.length) : args[++at];
      const dirBuilt = argBuiltFlags?.[at];
      const hit = checkGitDirAncestor(dirVal, dirBuilt, '--git-dir');
      if (hit) return hit;
      continue;
    }
    if (
      word === '--namespace'
      || word === '--super-prefix'
      || word === '--list-cmds'
      || word === '--attr-source'
    ) {
      at += 1;
      continue;
    }
    if (word.startsWith('-')) {
      if (!word.includes('=') && !GIT_GLOBAL_BOOL_FLAGS.has(word)) {
        prevGlobalFlagCouldTakeValue = true;
      }
      continue;
    }
    break;
  }

  const sub = args[at];
  if (sub === undefined) return null;
  if (argBuiltFlags?.[at]) {
    return { reachesProduct: true, reason: `Command "git" uses dynamic subcommand "${sub}".` };
  }
  const subArgs = args.slice(at + 1);
  const subBuiltFlags = argBuiltFlags?.slice(at + 1);

  if (sub === 'config') {
    const valuedLongSpecs: ReadonlyArray<readonly [string, number]> = [
      ['--file', 4],
      ['--blob', 4],
      ['--type', 3],
      ['--default', 3],
      ['--comment', 3],
      ['--value', 3],
      ['--url', 4],
    ];
    const readLongSpecs: ReadonlyArray<readonly [string, number]> = [
      ['--get', 4],
      ['--get-all', 4],
      ['--get-regexp', 4],
      ['--get-urlmatch', 4],
      ['--list', 4],
      ['--unset', 4],
      ['--unset-all', 8],
      ['--remove-section', 5],
    ];
    const GIT_CONFIG_SAFE_BOOL_FLAGS = new Set([
      '--global', '--system', '--local', '--worktree', '--list', '--get', '--get-all', '--get-regexp',
      '--unset', '--unset-all', '--remove-section', '--null', '--includes', '--no-includes',
      '--show-origin', '--show-scope', '--name-only', '--fixed-value', '--bool', '--int',
      '--bool-or-int', '--path', '--expiry-date', '--help', '-l', '-z', '-h',
    ]);
    const shortValueFlags = new Set(['f']);
    const plain: string[] = [];
    let reads = false;
    let renameSection = false;
    let afterDoubleDash = false;
    let prevCfgFlagCouldTakeValue = false;
    for (let index = 0; index < subArgs.length; index += 1) {
      const word = subArgs[index]!;
      if (afterDoubleDash) {
        plain.push(word);
        continue;
      }
      if (word === '--') {
        if (prevCfgFlagCouldTakeValue) {
          prevCfgFlagCouldTakeValue = false;
          continue;
        }
        afterDoubleDash = true;
        continue;
      }
      prevCfgFlagCouldTakeValue = false;
      if (subBuiltFlags?.[index]) {
        return { reachesProduct: true, reason: `Command "git config" uses dynamic option or key "${word}".` };
      }
      if (word === '-e' || matchesBoolLongOpt(word, '--edit', 3) || hasShortBoolFlag(word, 'e', shortValueFlags)) {
        return { reachesProduct: true, reason: 'Command opens interactive git config editor.' };
      }
      if (matchesBoolLongOpt(word, '--rename-section', 5)) {
        renameSection = true;
        continue;
      }
      if (
        word === '-l'
        || readLongSpecs.some(([full, min]) => matchesBoolLongOpt(word, full, min))
        || hasShortBoolFlag(word, 'l', shortValueFlags)
      ) {
        reads = true;
        continue;
      }
      if (word === '-f') {
        index += 1;
        continue;
      }
      const matchedValued = valuedLongSpecs.map(([full, min]) => matchLongOpt(word, full, min)).find((m) => m !== null);
      if (matchedValued) {
        if (!matchedValued.hasEq) index += 1;
        continue;
      }
      const shortF = matchShortValueFlag(word, subArgs[index + 1], 'f', new Set());
      if (shortF !== undefined) {
        index += shortF.step - 1;
        continue;
      }
      if (word.startsWith('-') && word !== '-') {
        if (!word.includes('=') && !GIT_CONFIG_SAFE_BOOL_FLAGS.has(word)) {
          prevCfgFlagCouldTakeValue = true;
        }
        continue;
      }
      plain.push(word);
    }
    if (plain[0] === 'edit') {
      return { reachesProduct: true, reason: 'Command opens interactive git config editor.' };
    }
    if (renameSection || plain[0] === 'rename-section') {
      const renameArgs = plain[0] === 'rename-section' ? plain.slice(1) : plain;
      const targetSection = renameArgs[1];
      if (targetSection === undefined || /[$`]/.test(targetSection)) {
        return { reachesProduct: true, reason: 'Command renames a git config section dynamically.' };
      }
      const prefix = (targetSection.split('.')[0] ?? '').trim().toLowerCase();
      if (prefix === '' || GIT_RUNNING_SECTIONS.has(prefix)) {
        return { reachesProduct: true, reason: `Command renames git execution/hook config section "${targetSection}".` };
      }
      return null;
    }
    const words = ['set', 'get', 'unset', 'list', 'remove-section'].includes(plain[0] ?? '') ? plain.slice(1) : plain;
    const sets = plain[0] === 'set' || (!reads && plain[0] !== 'get' && plain[0] !== 'list' && plain[0] !== 'unset' && plain[0] !== 'remove-section' && words.length >= 2);
    if (!sets) return null;
    const key = (words[0] ?? '').trim().toLowerCase();
    if (key === '' || /[$`]/.test(key) || GIT_RUNNING_KEY_RE.test(key)) {
      return { reachesProduct: true, reason: `Command configures git execution/hook key "${words[0] ?? ''}".` };
    }
    return null;
  }

  if (sub === 'filter-branch') {
    return { reachesProduct: true, reason: 'Command runs git filter-branch with arbitrary shell filters.' };
  }

  if (sub === 'submodule') {
    for (let index = 0; index < subArgs.length; index += 1) {
      const word = subArgs[index]!;
      if (subBuiltFlags?.[index]) {
        return { reachesProduct: true, reason: `Command "git submodule" uses dynamic subcommand or option "${word}".` };
      }
      if (word === '--') {
        if (subArgs[index + 1] === 'foreach' || subBuiltFlags?.[index + 1]) {
          return { reachesProduct: true, reason: 'Command runs arbitrary shell via git submodule foreach.' };
        }
        return null;
      }
      if (word.startsWith('-')) continue;
      if (word === 'foreach') {
        return { reachesProduct: true, reason: 'Command runs arbitrary shell via git submodule foreach.' };
      }
      return null;
    }
    return null;
  }

  if (sub === 'bisect') {
    const actionIdx = subArgs.findIndex((word, idx) => subBuiltFlags?.[idx] || !word.startsWith('-'));
    const action = actionIdx >= 0 ? subArgs[actionIdx] : undefined;
    if (action === 'run' || (actionIdx >= 0 && subBuiltFlags?.[actionIdx])) {
      return { reachesProduct: true, reason: 'Command runs arbitrary script via git bisect run.' };
    }
    return null;
  }

  if (sub === 'maintenance') {
    const actionIdx = subArgs.findIndex((word, idx) => subBuiltFlags?.[idx] || !word.startsWith('-'));
    const action = actionIdx >= 0 ? subArgs[actionIdx] : undefined;
    if (action === 'start' || action === 'register' || action === undefined || (actionIdx >= 0 && subBuiltFlags?.[actionIdx])) {
      return {
        reachesProduct: true,
        reason: 'Command installs persistent background git maintenance scheduler (cron/systemd/LaunchAgent) outside the gate.',
      };
    }
    return null;
  }

  const cloneOtherForU = new Set(['o', 'b', 'c', 'j']);
  const cloneOtherForC = new Set(['o', 'b', 'u', 'j']);
  const lsRemoteOtherForU: ReadonlySet<string> = new Set();
  const rebaseOtherForX = new Set(['C', 's', 'X', 'S']);
  const difftoolOtherForX = new Set(['t']);
  const grepOtherForO = new Set(['e', 'f', 'A', 'B', 'C', 'm']);
  const instawebOtherForB = new Set(['p', 'd', 'm']);
  const instawebOtherForD = new Set(['p', 'b', 'm']);

  if (sub === 'grep' && effectiveGitCwd && gvHomes && homeDir !== undefined) {
    if (pathTouchesOrContainsHome(effectiveGitCwd, gvHomes, true)) {
      return {
        reachesProduct: true,
        reason: `Command "git grep" searches directory "${effectiveGitCwd}" enclosing GoodVibes state.`,
      };
    }
    let afterDashGrep = false;
    for (let gi = 0; gi < subArgs.length; gi += 1) {
      const gw = subArgs[gi]!;
      const gwBuilt = subBuiltFlags?.[gi];
      if (!afterDashGrep && gw === '--') {
        afterDashGrep = true;
        continue;
      }
      if (!afterDashGrep && gwBuilt) {
        return { reachesProduct: true, reason: `Command "git grep" uses dynamic option or path "${gw}".` };
      }
      if (!afterDashGrep && gw.startsWith('-') && gw !== '-') continue;
      for (const cand of extractArgPathCandidates(gw)) {
        if (shellPathCandidateReachesHomes(cand, effectiveGitCwd, gvHomes, homeDir, true, gwBuilt, assignedValues, true)) {
          return {
            reachesProduct: true,
            reason: `Command "git grep" path operand "${cand}" reaches or encloses GoodVibes state directory.`,
          };
        }
      }
    }
  }

  const GIT_SUB_SAFE_BOOL_LONG_FLAGS = new Set([
    '--all', '--quiet', '--verbose', '--progress', '--no-progress', '--force', '--dry-run',
    '--prune', '--prune-tags', '--tags', '--no-tags', '--atomic', '--mirror', '--delete',
    '--bare', '--shared', '--local', '--no-hardlinks', '--no-checkout', '--single-branch',
    '--no-single-branch', '--shallow-submodules', '--no-shallow-submodules',
    '--dissociate', '--sparse', '--interactive', '--merge', '--continue', '--abort', '--skip',
    '--quit', '--autostash', '--no-autostash', '--keep-empty', '--autosquash', '--no-autosquash',
    '--rebase-merges', '--committer-date-is-author-date', '--ignore-date', '--signoff', '--no-stat',
    '--stat', '--ignore-whitespace', '--root', '--fork-point', '--no-fork-point', '--apply',
    '--heads', '--refs', '--symref', '--exit-code', '--get-url', '--cached', '--untracked',
    '--no-index', '--exclude-standard', '--text', '--textconv', '--no-textconv', '--ignore-case',
    '--invert-match', '--word-regexp', '--line-number', '--column', '--full-name', '--files-with-matches',
    '--files-without-match', '--count', '--extended-regexp', '--basic-regexp', '--perl-regexp',
    '--fixed-strings', '--null', '--no-color', '--break', '--heading', '--show-function',
    '--function-context', '--dir-diff', '--no-prompt', '--prompt', '--gui', '--no-gui', '--trust-exit-code',
    '--no-trust-exit-code', '--verify', '--no-verify', '--set-upstream', '--follow-tags',
    '--no-signed', '--thin', '--no-thin', '--ipv4', '--ipv6', '--porcelain', '--help',
    '--unshallow', '--refetch',
  ]);
  const GIT_SUB_VALUE_LONG_FLAGS = new Set([
    '--refmap', '--depth', '--shallow-since', '--shallow-exclude', '--negotiation-tip',
    '--server-option', '--jobs', '--origin', '--branch', '--reference', '--reference-if-able',
    '--separate-git-dir', '--filter', '--strategy', '--strategy-option', '--onto',
    '--repo', '--push-option', '--format', '--prefix', '--output',
    '--remote', '--tool', '--sort', '--max-count', '--max-depth', '--threads', '--after-context',
    '--before-context', '--context', '--to', '--cc', '--bcc', '--from', '--reply-to', '--subject',
    '--in-reply-to', '--smtp-user', '--smtp-pass', '--smtp-encryption', '--smtp-server-port',
    '--smtp-domain', '--port', '--module-path', '--bundle-uri',
    '--recurse-submodules-default', '--submodule-prefix', '--deepen',
  ]);
  const GIT_SUB_SAFE_BOOL_SHORT_CHARS: Readonly<Record<string, ReadonlySet<string>>> = {
    fetch: new Set(['a', 'f', 'k', 'm', 'n', 'p', 'P', 'q', 't', 'u', 'v', '4', '6']),
    clone: new Set(['l', 's', 'n', 'q', 'v', '4', '6']),
    rebase: new Set(['m', 'i', 'f', 'q', 'v', 'n', 'k', 'r']),
    push: new Set(['f', 'q', 'v', 'u', 'd', 'n', '4', '6']),
    grep: new Set(['a', 'I', 'i', 'w', 'v', 'h', 'H', 'n', 'l', 'L', 'c', 'E', 'G', 'P', 'F', 'z', 'p', 'W', 'q']),
    difftool: new Set(['d', 'y', 'g']),
    'ls-remote': new Set(['h', 't', 'q', '4', '6']),
    archive: new Set(['l', 'v', '0', '1', '2', '3', '4', '5', '6', '7', '8', '9']),
    instaweb: new Set(['l']),
  };
  const GIT_SUB_VALUE_SHORT_CHARS: Readonly<Record<string, ReadonlySet<string>>> = {
    fetch: new Set(['o', 'j']),
    clone: new Set(['o', 'b', 'j']),
    rebase: new Set(['C', 's', 'X']),
    push: new Set(['o']),
    grep: grepOtherForO,
    difftool: difftoolOtherForX,
    archive: new Set(['o']),
    instaweb: new Set(['p', 'm']),
    'web--browse': new Set(['t', 'c']),
  };
  const subBoolShorts = GIT_SUB_SAFE_BOOL_SHORT_CHARS[sub];
  const subValShorts = GIT_SUB_VALUE_SHORT_CHARS[sub];

  let prevSubFlagCouldTakeValue = false;
  for (let index = 0; index < subArgs.length; index += 1) {
    const word = subArgs[index]!;
    if (word === '--') {
      if (prevSubFlagCouldTakeValue) {
        prevSubFlagCouldTakeValue = false;
        continue;
      }
      break;
    }
    prevSubFlagCouldTakeValue = false;
    if (subBuiltFlags?.[index]) {
      return { reachesProduct: true, reason: `Command "git ${sub}" uses dynamic option or argument "${word}".` };
    }
    if (
      matchesLongOpt(word, '--upload-pack', 4)
      || matchesLongOpt(word, '--receive-pack', 5)
    ) {
      return { reachesProduct: true, reason: `Command overrides git executable via ${word}.` };
    }
    if (sub === 'grep') {
      if (matchesLongOpt(word, '--open-files-in-pager', 6)) {
        return { reachesProduct: true, reason: `Command executes arbitrary pager via git grep ${word}.` };
      }
      if (matchShortValueFlag(word, subArgs[index + 1], 'O', grepOtherForO) !== undefined) {
        return { reachesProduct: true, reason: `Command executes arbitrary pager via git grep ${word}.` };
      }
    }
    if (sub === 'send-email') {
      if (
        matchesLongOpt(word, '--sendmail-cmd', 6)
        || matchesLongOpt(word, '--to-cmd', 5)
        || matchesLongOpt(word, '--cc-cmd', 5)
        || matchesLongOpt(word, '--header-cmd', 6)
      ) {
        return { reachesProduct: true, reason: `Command executes arbitrary command via git send-email ${word}.` };
      }
      if (matchesLongOpt(word, '--smtp-server', 6)) {
        const eq = word.indexOf('=');
        if (eq > 0) {
          const val = word.slice(eq + 1);
          if (val === '' || val.startsWith('/') || /[$`]/.test(val)) {
            return { reachesProduct: true, reason: `Command executes local program via git send-email ${word}.` };
          }
          continue;
        }
        const next = subArgs[index + 1];
        if (next === undefined || next.startsWith('/') || /[$`]/.test(next)) {
          return { reachesProduct: true, reason: 'Command executes local program via git send-email --smtp-server.' };
        }
        index += 1;
        continue;
      }
    }
    if (sub === 'instaweb' || sub === 'web--browse') {
      if (
        matchesLongOpt(word, '--browser', 5)
        || (sub === 'web--browse' && matchesLongOpt(word, '--tool', 5))
        || (sub === 'instaweb' && matchesLongOpt(word, '--httpd', 5))
      ) {
        return { reachesProduct: true, reason: `Command executes arbitrary program via git ${sub} ${word}.` };
      }
      if (matchShortValueFlag(word, subArgs[index + 1], 'b', instawebOtherForB) !== undefined) {
        return { reachesProduct: true, reason: `Command executes arbitrary browser via git ${sub} -b.` };
      }
      if (sub === 'instaweb' && matchShortValueFlag(word, subArgs[index + 1], 'd', instawebOtherForD) !== undefined) {
        return { reachesProduct: true, reason: `Command executes arbitrary httpd via git ${sub} -d.` };
      }
    }
    if (
      (sub === 'clone' || sub === 'init')
      && matchesLongOpt(word, '--template', 5)
    ) {
      return { reachesProduct: true, reason: `Command overrides git template directory via ${word}.` };
    }
    if (
      (sub === 'push' || sub === 'send-pack' || sub === 'fetch-pack' || sub === 'archive' || sub === 'rebase')
      && matchesLongOpt(word, '--exec', 4)
    ) {
      return { reachesProduct: true, reason: `Command executes arbitrary command via git ${sub} ${word}.` };
    }
    if (sub === 'difftool') {
      if (matchesLongOpt(word, '--extcmd', 5)) {
        return { reachesProduct: true, reason: `Command executes arbitrary command via git difftool ${word}.` };
      }
      if (matchShortValueFlag(word, subArgs[index + 1], 'x', difftoolOtherForX) !== undefined) {
        return { reachesProduct: true, reason: 'Command executes arbitrary command via git difftool -x.' };
      }
    }
    if (sub === 'rebase') {
      if (matchShortValueFlag(word, subArgs[index + 1], 'x', rebaseOtherForX) !== undefined) {
        return { reachesProduct: true, reason: 'Command executes arbitrary command via git rebase -x.' };
      }
    }
    if (sub === 'ls-remote') {
      if (matchShortValueFlag(word, subArgs[index + 1], 'u', lsRemoteOtherForU) !== undefined) {
        return { reachesProduct: true, reason: 'Command overrides git upload-pack via git ls-remote -u.' };
      }
    }
    if (sub === 'clone') {
      if (matchShortValueFlag(word, subArgs[index + 1], 'u', cloneOtherForU) !== undefined) {
        return { reachesProduct: true, reason: 'Command overrides git upload-pack via git clone -u.' };
      }
      if (word === '-c' || matchesLongOpt(word, '--config', 5)) {
        const eq = word.indexOf('=');
        if (eq > 0) {
          if (gitConfigPairRuns(word.slice(eq + 1))) {
            return { reachesProduct: true, reason: `Command sets git clone execution/hook config "${word}".` };
          }
          continue;
        }
        if (gitConfigPairRuns(subArgs[index + 1])) {
          return { reachesProduct: true, reason: `Command sets git clone execution/hook config "${subArgs[index + 1] ?? ''}".` };
        }
        index += 1;
        continue;
      }
      const shortC = matchShortValueFlag(word, subArgs[index + 1], 'c', cloneOtherForC);
      if (shortC !== undefined) {
        if (gitConfigPairRuns(shortC.value)) {
          return { reachesProduct: true, reason: `Command sets git clone execution/hook config "${shortC.value ?? ''}".` };
        }
        index += shortC.step - 1;
        continue;
      }
    }
    // Consume known value-taking subcommand options and refuse to break on `--` immediately
    // following any non-`=` option outside the strict boolean-flag allowlist.
    if (word.startsWith('--')) {
      if (!word.includes('=')) {
        if (GIT_SUB_VALUE_LONG_FLAGS.has(word)) {
          if (index + 1 < subArgs.length) index += 1;
        } else if (!GIT_SUB_SAFE_BOOL_LONG_FLAGS.has(word)) {
          prevSubFlagCouldTakeValue = true;
        }
      }
    } else if (word.startsWith('-') && word.length >= 2) {
      for (let pos = 1; pos < word.length; pos += 1) {
        const ch = word[pos]!;
        if (subValShorts?.has(ch)) {
          if (pos === word.length - 1 && index + 1 < subArgs.length) index += 1;
          break;
        }
        if (!subBoolShorts?.has(ch)) {
          prevSubFlagCouldTakeValue = true;
          break;
        }
      }
    }
  }
  return null;
}
