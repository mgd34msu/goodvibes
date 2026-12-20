import type { DriverId } from '@goodvibes/contracts';
import { scrubInlineCredentials, type ObservedExternalProcess } from './remote-proxy.ts';

interface HarnessMatchSpec {
  readonly driverId: DriverId;
  readonly label: string;
}

const HARNESS_EXECUTABLES: Readonly<Record<string, HarnessMatchSpec>> = {
  claude: { driverId: 'claude-code', label: 'Observed Claude Code' },
  codex: { driverId: 'codex', label: 'Observed Codex' },
  opencode: { driverId: 'opencode', label: 'Observed OpenCode' },
  muse: { driverId: 'muse', label: 'Observed Muse' },
};

const HARNESS_SCRIPT_PATH_PATTERNS: ReadonlyArray<{ readonly re: RegExp; readonly spec: HarnessMatchSpec }> = [
  { re: /(?:^|[\\/])@anthropic-ai[\\/]claude-code(?:[\\/]|$)/i, spec: HARNESS_EXECUTABLES['claude']! },
  { re: /(?:^|[\\/])@openai[\\/]codex(?:[\\/]|$)/i, spec: HARNESS_EXECUTABLES['codex']! },
  { re: /(?:^|[\\/])opencode(?:-ai)?(?:[\\/]|$)/i, spec: HARNESS_EXECUTABLES['opencode']! },
];

const JS_RUNTIME_WRAPPERS = new Set(['node', 'bun', 'deno', 'npx', 'bunx', 'tsx']);
const ENV_ASSIGNMENT_RE = /^[A-Za-z_][A-Za-z0-9_]*=/;
const SAFE_HARNESS_SUBCOMMANDS = new Set([
  'exec',
  'chat',
  'run',
  'mcp',
  'serve',
  'acp',
  'app-server',
  'login',
  'logout',
  'auth',
  'status',
  'version',
  'help',
  'resume',
  'continue',
  'review',
  'plan',
  'code',
  'tui',
  'cli',
  'agent',
  'models',
  'config',
  'session',
  'sessions',
]);

function tokenizeCommandLine(raw: string): string[] {
  const tokens: string[] = [];
  let cur = '';
  let quote: '"' | "'" | null = null;
  let escaped = false;
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i]!;
    if (escaped) {
      cur += ch;
      escaped = false;
      continue;
    }
    if (ch === '\\' && quote !== "'") {
      escaped = true;
      continue;
    }
    if (quote !== null) {
      if (ch === quote) {
        quote = null;
      } else {
        cur += ch;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === ' ' || ch === '\t') {
      if (cur.length > 0) {
        tokens.push(cur);
        cur = '';
      }
      continue;
    }
    cur += ch;
  }
  if (cur.length > 0) tokens.push(cur);
  return tokens;
}

function executableBasename(token: string, stripScriptExt = false): string {
  const trimmed = token.trim();
  if (!trimmed || trimmed.includes('://')) return '';
  const lastSep = Math.max(trimmed.lastIndexOf('/'), trimmed.lastIndexOf('\\'));
  let base = (lastSep >= 0 ? trimmed.slice(lastSep + 1) : trimmed).toLowerCase();
  base = base.replace(/\.(?:exe|cmd|bat)$/i, '');
  if (stripScriptExt) {
    base = base.replace(/\.(?:[cm]?js|[cm]?ts)$/i, '');
  }
  return base;
}

function matchHarnessFromTokens(tokens: readonly string[]): { readonly spec: HarnessMatchSpec; readonly execIndex: number } | null {
  let idx = 0;
  // Skip leading inline KEY=VALUE env assignments
  while (idx < tokens.length && ENV_ASSIGNMENT_RE.test(tokens[idx]!)) {
    idx += 1;
  }
  if (idx >= tokens.length) return null;

  // Unwrap `env [flags] [KEY=VALUE ...] <cmd>`
  if (executableBasename(tokens[idx]!) === 'env') {
    idx += 1;
    while (idx < tokens.length) {
      const tok = tokens[idx]!;
      if (tok === '--') {
        idx += 1;
        break;
      }
      if (tok === '-u' || tok === '-C' || tok === '-S' || tok === '--unset' || tok === '--chdir') {
        idx += 2;
        continue;
      }
      if (tok.startsWith('-') || ENV_ASSIGNMENT_RE.test(tok)) {
        idx += 1;
        continue;
      }
      break;
    }
  }
  if (idx >= tokens.length) return null;

  const execToken = tokens[idx]!;
  const execBase = executableBasename(execToken);
  const direct = HARNESS_EXECUTABLES[execBase];
  if (direct) {
    return { spec: direct, execIndex: idx };
  }

  // Unwrap JS runtime launchers (`node`, `bun`, `deno`, `npx`, `bunx`, `tsx`) checking ONLY
  // the target script/package argument, never arbitrary trailing user flags or prompts.
  if (JS_RUNTIME_WRAPPERS.has(execBase)) {
    let argIdx = idx + 1;
    while (argIdx < tokens.length) {
      const tok = tokens[argIdx]!;
      if (tok === '--') {
        argIdx += 1;
        break;
      }
      if (tok.startsWith('-')) {
        // Skip flag value for common single-arg runtime flags (e.g. `node -r mod`, `bun --cwd dir`)
        if (
          (tok === '-r' || tok === '--require' || tok === '--import' || tok === '--loader' || tok === '--cwd' || tok === '--env-file' || tok === '-e' || tok === '--eval')
          && !tok.includes('=')
        ) {
          argIdx += 2;
          continue;
        }
        argIdx += 1;
        continue;
      }
      if ((execBase === 'bun' || execBase === 'deno') && (tok === 'run' || tok === 'x')) {
        argIdx += 1;
        continue;
      }
      break;
    }
    if (argIdx < tokens.length) {
      const scriptTok = tokens[argIdx]!;
      const scriptBase = executableBasename(scriptTok, true);
      const fromBase = HARNESS_EXECUTABLES[scriptBase];
      if (fromBase) {
        return { spec: fromBase, execIndex: argIdx };
      }
      for (const pat of HARNESS_SCRIPT_PATH_PATTERNS) {
        if (pat.re.test(scriptTok)) {
          return { spec: pat.spec, execIndex: argIdx };
        }
      }
    }
  }

  return null;
}

/**
 * Produce a leak-safe summary of an observed external process command line:
 * strips all environment variable assignments, CLI flags, flag values, URLs, and arbitrary
 * arguments, keeping only the executable token and at most one safe bare subcommand token.
 */
export function sanitizeObservedCommandSummary(rawCmd: string, redactText?: (text: string) => string): string {
  const tokens = tokenizeCommandLine(rawCmd.trim());
  if (tokens.length === 0) return '';
  const matched = matchHarnessFromTokens(tokens);
  const execIdx = matched?.execIndex ?? tokens.findIndex((t) => !ENV_ASSIGNMENT_RE.test(t));
  if (execIdx < 0 || execIdx >= tokens.length) {
    return '';
  }
  const execTok = scrubInlineCredentials(tokens[execIdx]!, redactText);
  const nextTok = tokens[execIdx + 1];
  const safeNextTok =
    nextTok !== undefined
    && !ENV_ASSIGNMENT_RE.test(nextTok)
    && SAFE_HARNESS_SUBCOMMANDS.has(nextTok.toLowerCase())
      ? scrubInlineCredentials(nextTok, redactText)
      : undefined;
  const summary = safeNextTok !== undefined ? `${execTok} ${safeNextTok}` : execTok;
  return scrubInlineCredentials(summary, redactText).slice(0, 120);
}

/**
 * Parse `ps -eo pid,command` (or `ps -axo pid=,command=`) output to detect
 * external CLI coding harnesses running outside GoodVibes's own process tree.
 * Matches only the actual executable (`argv[0]` or runtime-launched harness script)
 * and redacts/strips CLI arguments so host command-line secrets are never exposed.
 */
export function detectObservedExternalProcesses(
  psOutput: string,
  excludePids: ReadonlySet<number> = new Set([process.pid]),
  redactText?: (text: string) => string,
): ObservedExternalProcess[] {
  const out: ObservedExternalProcess[] = [];
  for (const rawLine of psOutput.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const m = /^(\d+)\s+(.+)$/.exec(line);
    if (!m) continue;
    const pid = Number.parseInt(m[1]!, 10);
    if (!Number.isInteger(pid) || pid <= 0 || excludePids.has(pid)) continue;
    const cmd = m[2]!.trim();
    if (!cmd) continue;
    const tokens = tokenizeCommandLine(cmd);
    const matched = matchHarnessFromTokens(tokens);
    if (matched) {
      out.push({
        pid,
        driverId: matched.spec.driverId,
        command: sanitizeObservedCommandSummary(cmd, redactText),
        label: `${matched.spec.label} (pid ${pid})`,
      });
    }
  }
  return out;
}
