/** `goodvibes sessions import`: the conversations the other programs have, listed and imported by their ids. */
import {
  additionalFoldersText,
  conversationProgramKey,
  conversationTitle,
  newIdempotencyKey,
  pickedConversation,
  type GoodVibesClient,
} from '@goodvibes/client-runtime';
import {
  conversationSourceName,
  type ConversationImport,
  type ConversationPage,
  type ConversationSource,
  type ListedConversation,
} from '@goodvibes/contracts';
import { emitUsageError, IMPORT_USAGE, type ParsedCliArgs } from './cli-args.ts';
import { sanitizeDisplayText } from './tui/ansi-sanitize.ts';

const LIST_TIMEOUT_MS = 2 * 60_000;

type Row = ListedConversation & { readonly program: string; readonly account?: string | undefined };

interface ReadList {
  readonly rows: readonly Row[];
  readonly problem?: string | undefined;
}

const accountOf = ({ driverId, acpAgentId, profileId }: ConversationSource) => ({
  driverId,
  ...(acpAgentId ? { acpAgentId } : {}),
  ...(profileId ? { profileId } : {}),
});

/** All pages, or those up to where `isEnough` says so. */
async function readRows(
  client: GoodVibesClient,
  source: ConversationSource,
  cwd: string | undefined,
  isEnough: (rows: readonly Row[]) => boolean,
): Promise<ReadList> {
  const rows: Row[] = [];
  const from = { program: conversationProgramKey(source), ...(source.account === undefined ? {} : { account: source.account }) };
  let cursor: string | undefined;
  do {
    let page: ConversationPage;
    try {
      page = await client.call<ConversationPage>('conversations.list', {
        ...accountOf(source),
        ...(cwd ? { cwd } : {}),
        ...(cursor === undefined ? {} : { cursor }),
      }, { timeoutMs: LIST_TIMEOUT_MS });
    } catch (err) {
      return { rows, problem: `${conversationSourceName(source)}: ${err instanceof Error ? err.message : String(err)}` };
    }
    rows.push(...page.conversations.map((conversation) => ({ ...conversation, ...from })));
    if (page.problem) return { rows, problem: page.problem.message };
    cursor = page.cursor;
  } while (cursor !== undefined && !isEnough(rows));
  return { rows };
}

export async function runImportConversations(
  parsed: Pick<ParsedCliArgs, 'subArgs' | 'showAll' | 'output'>,
  client: GoodVibesClient,
  cwd: string,
  out: (text: string) => void,
  errOut: (text: string) => void,
): Promise<number> {
  const [, named, ...ids] = parsed.subArgs;
  const isJson = parsed.output === 'json';
  const say = (text: string): void => out(`${sanitizeDisplayText(text)}\n`);
  const complain = (text: string): void => errOut(`${sanitizeDisplayText(text)}\n`);

  const sources = await client.call<readonly ConversationSource[]>('conversations.programs', {});
  const chosen = named === undefined ? sources : sources.filter((source) => conversationProgramKey(source) === named);
  const [first] = chosen;
  if (!first) {
    const programs = [...new Set(sources.map(conversationProgramKey))].join(', ');
    return emitUsageError(`Usage: ${IMPORT_USAGE}. Programs: ${programs}`, parsed.output, out, errOut);
  }

  if (ids.length > 0) {
    let wanted: readonly string[] = [...new Set(ids)];
    const imported: Array<ConversationImport['imported'][number] & { readonly title: string }> = [];
    const failed: Array<ConversationImport['failed'][number]> = [];
    const problems: string[] = [];
    for (const source of chosen) {
      if (wanted.length === 0) break;
      const left = wanted;
      const { rows, problem } = await readRows(client, source, undefined, (read) => left.every((id) => read.some((row) => row.id === id)));
      if (problem) problems.push(problem);
      const found = left.flatMap((id) => rows.find((row) => row.id === id) ?? []);
      if (found.length === 0) continue;
      wanted = left.filter((id) => !found.some((row) => row.id === id));
      const answer = await client.call<ConversationImport>('conversations.import', {
        ...accountOf(source),
        conversations: found.map(pickedConversation),
      }, { timeoutMs: 0, idempotencyKey: newIdempotencyKey() });
      imported.push(...answer.imported.map((one) => ({ ...one, title: conversationTitle(found.find(({ id }) => id === one.id) ?? { title: '' }) })));
      failed.push(...answer.failed);
    }
    failed.push(...wanted.map((id) => ({ id, reason: problems.join(' ') || `${first.name} has no conversation with this id.` })));
    if (isJson) {
      out(`${JSON.stringify({ imported: imported.map(({ id, sessionId }) => ({ id, sessionId })), failed }, null, 2)}\n`);
    } else {
      for (const { title, sessionId } of imported) say(`Imported "${title}". Go on in it with: goodvibes --resume ${sessionId}`);
      for (const { id, reason } of failed) complain(`${id} was not imported: ${reason}`);
    }
    return failed.length === 0 ? 0 : 1;
  }

  const lists = await Promise.all(chosen.map((asked) => readRows(client, asked, parsed.showAll ? undefined : cwd, () => false)));
  // Two accounts of an agent may both know a conversation.
  const rows = [...new Map(lists.flatMap((list) => list.rows).map((row) => [`${row.program} ${row.id}`, row])).values()]
    .sort((a, b) => (b.lastUsedAt ?? 0) - (a.lastUsedAt ?? 0));
  const problems = lists.flatMap(({ problem }) => problem ?? []);
  if (isJson) {
    out(`${JSON.stringify({ conversations: rows, problems }, null, 2)}\n`);
    return 0;
  }
  for (const row of rows) {
    const at = row.lastUsedAt === undefined ? '' : new Date(row.lastUsedAt).toLocaleString();
    const state = row.sessionId ? `already here: ${row.sessionId}` : row.isFolderGone ? 'its folder no longer exists' : undefined;
    const program = row.account === undefined ? row.program : `${row.program} (${row.account})`;
    out(`${[program, row.id, at, conversationTitle(row), row.cwd, additionalFoldersText(row) ?? [], state ? `[${state}]` : []].flat().map(sanitizeDisplayText).join('  ')}\n`);
  }
  if (rows.length === 0 && problems.length < lists.length) say(parsed.showAll ? 'No conversations.' : `No conversations in ${cwd}. With --all you see those of all folders.`);
  for (const problem of problems) complain(problem);
  return 0;
}
