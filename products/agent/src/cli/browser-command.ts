/**
 * `goodvibes-agent browser …`, the scriptable mirror of the `browser` model
 * tool.
 *
 * It exists because of how the 1.18.1 browser failure was found and how long it
 * took to explain. Browser control lived behind a model turn: the only way to
 * learn whether a downloaded binary could drive a page was to ask a model to
 * try, and the only thing the owner got back was the model's paraphrase of a
 * capability line. There was no way to ask the binary itself.
 *
 * This is that way. It builds the SAME tool the model calls, not a parallel
 * implementation, and prints its JSON, so what this reports and what the model
 * gets are the same bytes by construction. `browser status` answers "is the
 * driver there, where, and what happens if it is not"; `browser provision`
 * performs the one-act setup with its steps visible; `browser open <url>` proves
 * the whole path end to end without a provider, an API key, or a network round
 * trip to a model.
 */
import { createAgentBrowserTool, BROWSER_TOOL_ACTIONS } from '@goodvibes/engine/terminal-shell/agent-turn/browser-tool';
import { cliCommandRefusal } from '@goodvibes/engine/terminal-shell/cli-output';
import { optionArgsOf } from '@goodvibes/engine/terminal-shell/cli-parser-engine';
import { agentBrowserProfileRoot, agentBrowserScreenshotRoot, agentBrowserToolBackend, shutdownAgentBrowserSessions } from '../runtime/agent-browser.ts';
import type { CliCommandOutput } from './types.ts';
import type { CliCommandRuntime } from './management.ts';

const USAGE = [
  'Usage: goodvibes-agent browser <action> [options]',
  '',
  '  status                  Report driver, browser, and open sessions (installs nothing)',
  '  provision [--repair]    Install the browser driver and browser if they are missing',
  '  open <url> [--visible]  Open a page and report its title (headless unless --visible)',
  '  read <url> [--visible]  Open a page and print its text',
  '  <action> [--arg k=v]    Any browser tool action, with raw arguments',
  '',
  `Actions: ${BROWSER_TOOL_ACTIONS.join(', ')}`,
].join('\n');

/** `--arg key=value` / `--arg=key=value` pairs and non-flag positionals, for actions this command runs. */
export function parseBrowserRest(
  optionRest: readonly string[],
  literalArgs: readonly string[],
): { readonly rawArgs: Record<string, unknown>; readonly positional: readonly string[]; readonly invalidArgs: readonly string[] } {
  const rawArgs: Record<string, unknown> = {};
  const positional: string[] = [];
  const invalidArgs: string[] = [];
  const assignPair = (pair: string, rawToken: string): void => {
    const split = pair.indexOf('=');
    const key = split > 0 ? pair.slice(0, split) : '';
    if (split <= 0 || key.trim().length === 0) {
      invalidArgs.push(rawToken);
      return;
    }
    const raw = pair.slice(split + 1);
    rawArgs[key] = raw === 'true' ? true : raw === 'false' ? false : Number.isFinite(Number(raw)) && raw.trim() !== '' ? Number(raw) : raw;
  };
  for (let index = 0; index < optionRest.length; index += 1) {
    const token = optionRest[index]!;
    if (token === '--arg') {
      const pair = optionRest[index + 1];
      if (pair === undefined) {
        invalidArgs.push(token);
      } else {
        assignPair(pair, pair);
        index += 1;
      }
      continue;
    }
    if (token.startsWith('--arg=')) {
      assignPair(token.slice('--arg='.length), token);
      continue;
    }
    if (token.startsWith('-') && token !== '-') continue;
    positional.push(token);
  }
  positional.push(...literalArgs);
  return { rawArgs, positional, invalidArgs };
}

function parsePayload(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

function renderStatus(payload: Record<string, unknown>): string {
  const steps = Array.isArray(payload['provisionSteps']) ? payload['provisionSteps'] : [];
  return [
    'GoodVibes Agent browser',
    `  browser available  ${payload['browserAvailable'] === true ? 'yes' : 'no'}`,
    `  driver version     ${String(payload['driverVersion'] ?? 'not resolved')}`,
    `  browser executable ${String(payload['executablePath'] ?? 'none')}`,
    `  browser source     ${String(payload['binarySource'] ?? 'none')}`,
    `  browser cache      ${String(payload['browsersPath'] ?? '')}`,
    `  display            ${payload['displayAvailable'] === true ? 'available' : 'none (headless only)'}`,
    ...(payload['problem'] ? [`  problem            ${String(payload['problem'])}`] : []),
    ...(payload['fix'] ? [`  fix                ${String(payload['fix'])}`] : []),
    ...(steps.length > 0 ? ['  steps'] : []),
    ...steps.map((step) => {
      const entry = step as { step?: unknown; ok?: unknown; detail?: unknown };
      return `    ${entry.ok === true ? 'ok  ' : 'fail'} ${String(entry.step ?? '')}: ${String(entry.detail ?? '')}`;
    }),
  ].join('\n');
}

export type BrowserCommandResolution =
  | { readonly kind: 'output'; readonly result: CliCommandOutput }
  | {
      readonly kind: 'execute';
      readonly action: string;
      readonly args: Record<string, unknown>;
      readonly readNavigateArgs?: Record<string, unknown>;
    };

/** Pure option/action resolution for `goodvibes-agent browser`, shared by execution and tests. */
export function resolveBrowserCommandPlan(
  optionArgs: readonly string[],
  literalArgs: readonly string[],
): BrowserCommandResolution {
  if (optionArgs.includes('--help') || optionArgs.includes('-h')) {
    return { kind: 'output', result: { output: USAGE, exitCode: 0 } };
  }
  const { rawArgs, positional: preLiteralPositionals, invalidArgs } = parseBrowserRest(optionArgs, []);
  if (invalidArgs.length > 0) {
    return {
      kind: 'output',
      result: {
        output: `Malformed --arg value${invalidArgs.length === 1 ? '' : 's'}: ${invalidArgs.join(', ')}. Expected --arg key=value.\n\n${USAGE}`,
        exitCode: 2,
      },
    };
  }
  if (preLiteralPositionals.length === 0 && literalArgs.length > 0) {
    return { kind: 'output', result: { output: USAGE, exitCode: 2 } };
  }
  const [rawAction, ...restPositionals] = preLiteralPositionals;
  const action = (rawAction ?? 'status').toLowerCase();
  if (action === 'help') {
    return { kind: 'output', result: { output: USAGE, exitCode: 0 } };
  }
  const positional = [...restPositionals, ...literalArgs];
  const visible = optionArgs.includes('--visible');
  const repair = optionArgs.includes('--repair');
  const url = positional[0] ?? (typeof rawArgs['url'] === 'string' ? rawArgs['url'] : '');
  const headless = visible ? false : (typeof rawArgs['headless'] === 'boolean' ? rawArgs['headless'] : true);

  if ((action === 'open' || action === 'navigate') && !url) {
    return { kind: 'output', result: { output: `browser ${action} needs a URL.\n\n${USAGE}`, exitCode: 2 } };
  }
  if (action === 'read' && !url) {
    return { kind: 'output', result: { output: `browser read needs a URL.\n\n${USAGE}`, exitCode: 2 } };
  }

  switch (action) {
    case 'status':
      return { kind: 'execute', action, args: { action: 'status' } };
    case 'provision':
      return { kind: 'execute', action, args: { ...rawArgs, action: 'provision', ...(repair ? { repair: true } : {}) } };
    case 'open':
    case 'navigate':
      return { kind: 'execute', action, args: { ...rawArgs, action: 'navigate', url, headless } };
    case 'read':
      return {
        kind: 'execute',
        action,
        readNavigateArgs: { ...rawArgs, action: 'navigate', url, headless },
        args: { ...rawArgs, action: 'read_text' },
      };
    default:
      return { kind: 'execute', action, args: { ...rawArgs, action } };
  }
}

/**
 * Runs one browser tool action and prints the result.
 *
 * The engine is shut down before returning so a CLI invocation never leaves a
 * browser process behind, and, per the engine's ownership rule, only browsers
 * this call launched are ever closed.
 */
export async function handleBrowserCommand(runtime: CliCommandRuntime): Promise<CliCommandOutput> {
  const optionArgs = optionArgsOf(runtime.cli);
  const literalArgs = runtime.cli.literalArgs ?? [];
  const plan = resolveBrowserCommandPlan(optionArgs, literalArgs);
  if (plan.kind === 'output') {
    if (plan.result.exitCode === 2) {
      return cliCommandRefusal(runtime.cli, 'usage', plan.result.output);
    }
    return plan.result;
  }
  const { action, args, readNavigateArgs } = plan;

  const home = runtime.homeDirectory;
  const tool = createAgentBrowserTool({
    browser: agentBrowserToolBackend({
      screenshotDirectory: agentBrowserScreenshotRoot(home),
      profileRoot: agentBrowserProfileRoot(home),
      homeDirectory: home,
      destinationConfig: runtime.configManager,
    }),
    // The owner typed this command: a file: address is their own read, so the
    // model's read policy has nothing to decide here.
    readAccess: async () => true,
  });

  try {
    // `read` opens the page first, so a single command proves the whole path.
    if (readNavigateArgs) {
      const opened = await tool.execute(readNavigateArgs);
      if (!opened.success) return cliCommandRefusal(runtime.cli, 'browser_failed', opened.error ?? 'navigate failed');
    }
    const result = await tool.execute(args);
    if (!result.success) {
      return cliCommandRefusal(runtime.cli, 'browser_failed', result.error ?? `browser ${action} failed`);
    }
    const payload = parsePayload(result.output ?? '');
    if (runtime.cli.flags.outputFormat === 'json') {
      return { output: JSON.stringify(payload, null, 2), exitCode: 0 };
    }
    if (action === 'status' && payload && typeof payload === 'object') {
      return { output: renderStatus(payload as Record<string, unknown>), exitCode: 0 };
    }
    return { output: JSON.stringify(payload, null, 2), exitCode: 0 };
  } finally {
    await shutdownAgentBrowserSessions();
  }
}
