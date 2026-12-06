/**
 * The shell command text an exec-style call carries, read the way the exec
 * tool reads it: `cmd_base64` wins over `cmd`. This module is the one reading
 * of an entry: the exec runtime runs `execCommandText`, and permission rules,
 * the safety check and approval cards judge `execEntryTexts`, so nothing is
 * judged by a decoy `cmd` beside a different `cmd_base64`.
 */
import { isAbsolute, join } from 'node:path';

/** Shown in place of an entry whose `cmd_base64` is malformed; the exec tool refuses to run it. */
export const INVALID_CMD_BASE64_TEXT = '(cmd_base64 is not valid base64)';

/** Whether `value` is standard base64 (padding optional), so a malformed command is refused rather than half-decoded. */
export function isExecBase64(value: string): boolean {
  const compact = value.replace(/\s+/g, '');
  return /^[A-Za-z0-9+/]*={0,2}$/.test(compact) && compact.replace(/=+$/, '').length % 4 !== 1;
}

/**
 * The command text one exec entry runs: `cmd_base64` decoded when present, else
 * `cmd`. Throws when neither is given, when the base64 is malformed, or when
 * both are given and disagree, so no entry can run text other than the text it
 * shows.
 */
export function execCommandText(entry: { readonly cmd?: string | undefined; readonly cmd_base64?: string | undefined }): string {
  const { cmd, cmd_base64: encoded } = entry;
  if (encoded) {
    if (!isExecBase64(encoded)) throw new Error('cmd_base64 is not valid base64; nothing was run');
    const decoded = Buffer.from(encoded, 'base64').toString('utf-8');
    if (cmd && cmd !== decoded) throw new Error('A command entry gave both cmd and cmd_base64 with different text; give one of them. Nothing was run.');
    return decoded;
  }
  if (cmd) return cmd;
  throw new Error('Each command must have either cmd or cmd_base64');
}

/**
 * The text(s) a reader judges for one `commands` entry. Both texts when `cmd`
 * and `cmd_base64` disagree (the exec tool refuses that entry), so a rule never
 * vouches for one of them; a malformed `cmd_base64` is named, never decoded.
 */
export function execEntryTexts(entry: unknown): string[] {
  if (!entry || typeof entry !== 'object') return [];
  const record = entry as Record<string, unknown>;
  const rawCmd = record['cmd'];
  const rawEncoded = record['cmd_base64'];
  const cmd = typeof rawCmd === 'string' ? rawCmd : undefined;
  if (typeof rawEncoded === 'string' && rawEncoded.length > 0) {
    if (!isExecBase64(rawEncoded)) return [INVALID_CMD_BASE64_TEXT];
    const encoded = Buffer.from(rawEncoded, 'base64').toString('utf-8');
    return cmd !== undefined && cmd.length > 0 && cmd !== encoded ? [encoded, cmd] : [encoded];
  }
  return cmd !== undefined ? [cmd] : [];
}

/** Every command text in a `commands` list, or an empty list when the call has none. */
export function execListedCommandTexts(args: Record<string, unknown>): string[] {
  const commands = args['commands'];
  return Array.isArray(commands) ? commands.flatMap(execEntryTexts) : [];
}

/**
 * The shell commands a call carries: a `commands` list of `{ cmd | cmd_base64 }`,
 * a flat `command` / `cmd`, or a command the call installs to run later (a
 * workflow schedule's `scheduleCommand`, a hook action's
 * `hookActionDefinition.action`). An installed command is judged as a command
 * when it is added, by the same gate questions an exec call gets, because
 * nothing asks again when it runs.
 *
 * Every command-bearing field is returned, not the first one found: a tool may
 * ignore the fields its mode does not use, so a harmless `command` beside a
 * destructive `scheduleCommand` must not be the only text judged.
 */
export function execShellCommands(args: Record<string, unknown>): string[] {
  return [...new Set(execShellCommandsAt(args).map((entry) => entry.text))];
}

/** A shell command text and the directory it runs in when it names its own. */
export interface ShellCommandAt {
  readonly text: string;
  /**
   * The directory the command names for itself (an exec call's `working_dir`,
   * an entry's `cwd` or `working_dir` under it), relative to the call's
   * working directory or absolute; undefined when it names none.
   */
  readonly cwd?: string | undefined;
  /**
   * Per-command or top-level environment overrides supplied alongside the
   * command, preserved raw so the gate can inspect keys, values and malformed
   * shapes.
   */
  readonly env?: unknown;
}

/** Whether a directory operand is already rooted or uses a home/variable/URI prefix that must not be joined under a parent dir. */
function isStandaloneDirRef(dir: string): boolean {
  return isAbsolute(dir)
    || dir.startsWith('~')
    || dir.startsWith('$')
    || /^[a-z][a-z0-9+.-]*:\/\//i.test(dir);
}

/** A directory named under another, as the exec tool resolves it: an absolute/standalone one replaces the one above it. */
function under(parent: string | undefined, child: string | undefined): string | undefined {
  if (child === undefined) return parent;
  if (parent === undefined || isStandaloneDirRef(child)) return child;
  return join(parent, child);
}

const nonEmpty = (value: unknown): string | undefined =>
  typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined;

function isPlainEnvRecord(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function mergeEnv(callEnv: unknown, ownEnv: unknown): unknown {
  if (callEnv === undefined) return ownEnv;
  if (ownEnv === undefined) return callEnv;
  if (!isPlainEnvRecord(callEnv)) return callEnv;
  if (!isPlainEnvRecord(ownEnv)) return ownEnv;
  return { ...callEnv, ...ownEnv };
}

/**
 * The shell commands a call carries (as execShellCommands) with the directory
 * each runs in: a `commands` entry in its own `cwd` (or `working_dir`) under
 * the call's `working_dir`, every other command in the call's `working_dir`.
 * One entry per distinct text and directory (entries carrying `env` are always
 * kept so distinct environment overrides cannot be deduplicated away).
 */
export function execShellCommandsAt(args: Record<string, unknown>): ShellCommandAt[] {
  const rawTopWorkingDir = nonEmpty(args['working_dir']);
  const rawTopCwd = nonEmpty(args['cwd']);
  const topLevelWorkingDir = rawTopWorkingDir ?? rawTopCwd;
  const topLevelDirs: string[] = [];
  const addTopDir = (dir: string | undefined): void => {
    if (dir !== undefined && !topLevelDirs.includes(dir)) topLevelDirs.push(dir);
  };
  addTopDir(topLevelWorkingDir);
  if (rawTopWorkingDir !== undefined && rawTopCwd !== undefined) {
    addTopDir(rawTopCwd);
    addTopDir(under(rawTopWorkingDir, rawTopCwd));
  }
  const callEnv = Object.prototype.hasOwnProperty.call(args, 'env') ? args['env'] : undefined;
  const out: ShellCommandAt[] = [];
  const seen = new Set<string>();
  const add = (text: string, cwd: string | undefined, env: unknown): void => {
    if (env === undefined) {
      const key = `${cwd ?? ''}\u0000${text}`;
      if (seen.has(key)) return;
      seen.add(key);
      out.push({ text, cwd });
      return;
    }
    out.push({ text, cwd, env });
  };
  const commands = args['commands'];
  if (Array.isArray(commands)) {
    const singleNoTop = topLevelWorkingDir === undefined && commands.length === 1;
    let promotedDir: string | undefined;
    if (singleNoTop) {
      const first = commands[0];
      if (first && typeof first === 'object') {
        const rec = first as Record<string, unknown>;
        promotedDir = nonEmpty(rec['working_dir']) ?? nonEmpty(rec['cwd']);
      }
    }
    for (const entry of commands) {
      const record = entry && typeof entry === 'object' ? entry as Record<string, unknown> : undefined;
      const cmdWorkingDir = record ? nonEmpty(record['working_dir']) : undefined;
      const cmdCwd = record ? nonEmpty(record['cwd']) : undefined;
      // Mirror normalizeExecInput + resolveCwd exactly: when a single command promotes its
      // working_dir/cwd to top-level working_dir, a relative cwd on that same entry resolves
      // under promotedDir (and an entry that only gave cwd does not double-join against itself).
      const entryCwd = singleNoTop
        ? (cmdWorkingDir !== undefined ? under(promotedDir, cmdCwd) : promotedDir)
        : under(topLevelWorkingDir, cmdCwd ?? cmdWorkingDir);
      const entryDirs: Array<string | undefined> = [];
      const addEntryDir = (dir: string | undefined): void => {
        if (!entryDirs.includes(dir)) entryDirs.push(dir);
      };
      addEntryDir(entryCwd);
      for (const altTopDir of topLevelDirs) {
        if (altTopDir === topLevelWorkingDir) continue;
        addEntryDir(under(altTopDir, cmdCwd ?? cmdWorkingDir));
      }
      const ownEnv = record && Object.prototype.hasOwnProperty.call(record, 'env') ? record['env'] : undefined;
      const env = mergeEnv(callEnv, ownEnv);
      for (const text of execEntryTexts(entry)) {
        for (const dir of entryDirs) add(text, dir, env);
      }
    }
  }
  const flatDirs: readonly (string | undefined)[] = topLevelDirs.length > 0 ? topLevelDirs : [undefined];
  for (const key of ['command', 'cmd']) {
    if (typeof args[key] === 'string') {
      for (const dir of flatDirs) add(args[key] as string, dir, callEnv);
    }
  }
  for (const text of installedCommandTexts(args)) {
    for (const dir of flatDirs) add(text, dir, callEnv);
  }
  return out;
}

function installedCommandTexts(args: Record<string, unknown>): string[] {
  const installed: string[] = [];
  const scheduled = args['scheduleCommand'];
  if (typeof scheduled === 'string' && scheduled.trim().length > 0) installed.push(scheduled);
  const hookAction = args['hookActionDefinition'];
  const action = hookAction && typeof hookAction === 'object' ? (hookAction as Record<string, unknown>)['action'] : undefined;
  if (typeof action === 'string' && action.trim().length > 0) installed.push(action);
  return installed;
}
