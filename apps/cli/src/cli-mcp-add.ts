/** `goodvibes mcp add` and `goodvibes mcp change`: an MCP server with its key or its variables. */
import type { GoodVibesClient } from '@goodvibes/client-runtime';
import { mcpNotKeptLine, mcpServerAfterCallsLine, mcpServerSignInLine, toolCountText, typedSecret, type McpNotKept, type McpServerSignIn } from '@goodvibes/contracts';
import { emitUsageError, type ParsedCliArgs } from './cli-args.ts';
import { accessHints, tellMcpServerStarts } from './mcp-server-lines.ts';
import { readHiddenSecretFromTty } from './subcommands.ts';
import { sanitizeDisplayText } from './tui/ansi-sanitize.ts';

const USAGE = 'goodvibes mcp <add|change> <id> [options] <url | command...>';
const ADDRESS_RE = /^https?:\/\//i;
/** Names where the value is, and is no secret itself. */
const REFERENCE_RE = /^(?:(?:env|file):|[a-z][\w+.-]*:\/\/)/i;

/** A value that is to be typed or read, and isn't in the command. */
export interface Secret {
  readonly label: string;
  value?: string | undefined;
}

interface Wanted {
  readonly id: string;
  readonly address?: string | undefined;
  readonly command?: readonly string[] | undefined;
  readonly isSse: boolean;
  readonly project?: 'this' | 'all' | undefined;
  readonly key?: Secret | null | undefined;
  readonly header?: string | undefined;
  readonly variables: ReadonlyMap<string, Secret | { readonly value: string; readonly isShown: true } | null>;
  readonly secrets: readonly Secret[];
}

function readWanted(args: readonly string[], isChange: boolean): Wanted | { readonly problem: string } {
  const variables = new Map<string, Secret | { value: string; isShown: true } | null>();
  const secrets: Secret[] = [];
  let id: string | undefined;
  let address: string | undefined;
  let command: readonly string[] | undefined;
  let isSse = false;
  let project: 'this' | 'all' | undefined;
  let key: Secret | null | undefined;
  let header: string | undefined;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if (!arg.startsWith('--')) {
      if (id === undefined) {
        id = arg;
      } else if (ADDRESS_RE.test(arg) && address === undefined) {
        address = arg;
      } else if (address !== undefined) {
        return { problem: `"${arg}" is not expected after the address.` };
      } else {
        // From its first word on, everything belongs to the program.
        command = args.slice(i);
        break;
      }
      continue;
    }
    const at = arg.indexOf('=');
    const option = at === -1 ? arg : arg.slice(0, at);
    const inline = at === -1 ? undefined : arg.slice(at + 1);
    if (option === '--key') {
      key = { label: 'the key', value: inline };
      secrets.push(key);
    } else if (option === '--no-key') {
      key = null;
    } else if (option === '--sse') {
      isSse = true;
    } else if (option === '--all-projects' || option === '--this-project') {
      project = option === '--all-projects' ? 'all' : 'this';
    } else {
      const text = inline ?? args[++i];
      if (!text) return { problem: `${option} needs ${option === '--header' ? 'the name of a header' : 'the name of a variable'}.` };
      const [name = '', ...rest] = text.split('=');
      const value = rest.length > 0 ? rest.join('=') : undefined;
      if (option === '--header') {
        header = text;
      } else if (option === '--unset') {
        variables.set(text, null);
      } else if (option === '--env') {
        if (value === undefined) return { problem: `Write it as --env ${name}=value, or --secret ${name} for a value that isn't shown.` };
        variables.set(name, { value, isShown: true });
      } else {
        const secret: Secret = { label: name, value };
        variables.set(name, secret);
        secrets.push(secret);
      }
    }
  }
  if (id === undefined) return { problem: 'Which server?' };
  if (header !== undefined && (key === null || (!key && !isChange))) return { problem: '--header says where the key is sent; give the key with --key.' };
  return { id, address, command, isSse, project, key, header, variables, secrets };
}

/** The values that aren't in the command: from standard input, one a line, or typed without being seen. */
export async function readSecrets(
  missing: readonly Secret[],
  input: Pick<Parameters<typeof handleMcpAddCommand>[0], 'parsed' | 'out' | 'stdin' | 'stdinText' | 'isTty'>,
): Promise<{ readonly problem: string } | 'stopped' | undefined> {
  const { parsed, out, stdin, stdinText, isTty } = input;
  if (parsed.readStdin) {
    if (missing.length === 0) return { problem: '--stdin gives the value for --key or --secret NAME; name one of them without a value.' };
    const text = typedSecret(stdinText ?? await new Response(Bun.stdin.stream()).text());
    const values = missing.length === 1 ? [text] : text.split(/\r?\n/).map(typedSecret);
    for (const [at, secret] of missing.entries()) secret.value = values[at];
  } else if (missing.length > 0 && isTty && parsed.output === 'text') {
    for (const secret of missing) {
      const typed = await readHiddenSecretFromTty(secret.label, out, stdin);
      if (typed === null) return 'stopped';
      secret.value = typed;
    }
  }
  const empty = missing.find(({ value }) => !value);
  return empty && { problem: `There is no value for ${empty.label}. Run this in a terminal to be asked for it, or give it with --stdin, one line for each.` };
}

export async function handleMcpAddCommand(input: {
  readonly parsed: ParsedCliArgs;
  readonly cwd: string;
  readonly client: GoodVibesClient;
  readonly isTty: boolean;
  readonly stdin?: NodeJS.ReadableStream | undefined;
  readonly stdinText?: string | undefined;
  readonly out: (s: string) => void;
  readonly errOut: (s: string) => void;
}): Promise<number> {
  const { parsed, cwd, client, out, errOut } = input;
  const isChange = parsed.subArgs[0] === 'change';
  const refuse = (problem: string): number => emitUsageError(`${problem} Usage: ${USAGE} (options: goodvibes mcp --help)`, parsed.output, out, errOut);
  const wanted = readWanted(parsed.subArgs.slice(1), isChange);
  if ('problem' in wanted) return refuse(wanted.problem);
  const { id, address, command, isSse, project, key, header, variables, secrets } = wanted;
  if (!isChange && !address && !command) return refuse('Give the address of the server, or the command that starts it.');
  if (isChange && !address && !command && !isSse && !project && key === undefined && header === undefined && variables.size === 0) {
    return refuse('Say what is to change.');
  }
  if (isChange) {
    const { servers } = await client.call<{ readonly servers: ReadonlyArray<{ readonly id: string }> }>('mcp.servers.list', {});
    const names = servers.map((server) => server.id);
    if (!names.includes(id)) {
      throw new Error(sanitizeDisplayText(`There is no MCP server "${id}".${names.length > 0 ? ` There are: ${names.join(', ')}.` : ''} \`goodvibes mcp add\` adds a new one.`));
    }
  }
  if (secrets.some(({ value }) => value && !REFERENCE_RE.test(value))) {
    errOut('Warning: a key or password in the command itself stays in the history of your shell, and other programs can read it. Give --key or --secret NAME without the value: you are asked for it, or give it with --stdin.\n');
  }
  const problem = await readSecrets(secrets.filter(({ value }) => !value), input);
  if (problem === 'stopped') return 130;
  if (problem) return refuse(problem.problem);

  const isText = parsed.output === 'text';
  const res = await client.call<{
    toolNames?: readonly string[];
    notKept?: readonly McpNotKept[];
    afterCalls?: boolean;
    isStarting?: boolean;
  } & McpServerSignIn>('mcp.servers.add', {
    id,
    ...(isText ? { waitForStart: false } : {}),
    ...(isChange ? { replace: true } : {}),
    ...(address ? { url: address } : {}),
    ...(command ? { command, ...(isChange ? {} : { cwd }) } : {}),
    ...(isSse ? { transport: 'sse' } : {}),
    ...(project === 'all' ? { project: '' } : project === 'this' || !isChange ? { project: cwd } : {}),
    ...(key === undefined && !header ? {} : { key: key === null ? null : { ...(key ? { value: key.value } : {}), ...(header ? { header } : {}) } }),
    ...(variables.size > 0
      ? { variables: Object.fromEntries([...variables].map(([name, one]) => [name, one && { value: one.value, ...('isShown' in one ? { isShown: true } : {}) }])) }
      : {}),
  });
  if (!isText) {
    out(`${JSON.stringify({ ok: true, ...res }, null, 2)}\n`);
    return 0;
  }
  const name = sanitizeDisplayText(id);
  const { isStarting } = res;
  const need = mcpServerSignInLine(res);
  const place = project === 'all' ? ' for all projects' : project === 'this' || !isChange ? ' for this project' : '';
  const notKept = mcpNotKeptLine(res.notKept);
  const isDone = !isStarting && !need && !res.afterCalls;
  out([
    `${isChange ? 'Changed' : isDone ? 'Connected' : 'Saved'} MCP server "${name}"${place}${isDone ? ` (${toolCountText(res.toolNames?.length ?? 0)})` : ''}.${isStarting ? ' Starting…' : need ? ` ${need}` : ''}`,
    ...(notKept ? [`  ${notKept}`] : []),
    ...(res.afterCalls ? [`  ${mcpServerAfterCallsLine('change')}`] : []),
    ...accessHints(name, res),
  ].join('\n').concat('\n'));
  return !isStarting || await tellMcpServerStarts(client, [id], out) ? 0 : 1;
}
