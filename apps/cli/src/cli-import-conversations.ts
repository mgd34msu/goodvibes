/** `goodvibes sessions import`: the conversations the other programs have, listed and imported by their ids. */
import { conversationProgramKey, conversationTitle, newIdempotencyKey, type GoodVibesClient } from '@goodvibes/client-runtime';
import type { ConversationImport, ConversationPage, ConversationSource, ListedConversation } from '@goodvibes/contracts';
import { emitUsageError, IMPORT_USAGE, type ParsedCliArgs } from './cli-args.ts';
import { sanitizeDisplayText } from './tui/ansi-sanitize.ts';

const LIST_TIMEOUT_MS = 2 * 60_000;

type Row = ListedConversation & { readonly program: string };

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
): Promise<{ readonly rows: readonly Row[]; readonly problem?: string | undefined }> {
  const rows: Row[] = [];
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
      return { rows, problem: `${source.name}: ${err instanceof Error ? err.message : String(err)}` };
    }
    rows.push(...page.conversations.map((conversation) => ({ ...conversation, program: conversationProgramKey(source) })));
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
  if (chosen.length === 0) {
    return emitUsageError(`Usage: ${IMPORT_USAGE}. Programs: ${sources.map(conversationProgramKey).join(', ')}`, parsed.output, out, errOut);
  }

  const [source] = chosen;
  if (source && ids.length > 0) {
    const wanted = [...new Set(ids)];
    const { rows, problem } = await readRows(client, source, undefined, (read) => wanted.every((id) => read.some((row) => row.id === id)));
    const found = wanted.flatMap((id) => rows.find((row) => row.id === id) ?? []);
    const missing = wanted.filter((id) => !found.some((row) => row.id === id));
    const answer: ConversationImport = found.length === 0 ? { imported: [], failed: [] } : await client.call<ConversationImport>('conversations.import', {
      ...accountOf(source),
      conversations: found.map(({ id, cwd: folder, title, lastUsedAt }) => ({
        id, cwd: folder, ...(title ? { title } : {}), ...(lastUsedAt === undefined ? {} : { lastUsedAt }),
      })),
    }, { timeoutMs: 0, idempotencyKey: newIdempotencyKey() });
    const failed = [...answer.failed, ...missing.map((id) => ({ id, reason: problem ?? `${source.name} has no conversation with this id.` }))];
    if (isJson) {
      out(`${JSON.stringify({ imported: answer.imported, failed }, null, 2)}\n`);
    } else {
      for (const { id, sessionId } of answer.imported) {
        say(`Imported "${conversationTitle(found.find((row) => row.id === id) ?? { title: '' })}". Go on in it with: goodvibes --resume ${sessionId}`);
      }
      for (const { id, reason } of failed) complain(`${id} was not imported: ${reason}`);
    }
    return failed.length === 0 ? 0 : 1;
  }

  const lists = await Promise.all(chosen.map((asked) => readRows(client, asked, parsed.showAll ? undefined : cwd, () => false)));
  const rows = lists.flatMap((list) => list.rows).sort((a, b) => (b.lastUsedAt ?? 0) - (a.lastUsedAt ?? 0));
  const problems = lists.flatMap(({ problem }) => problem ?? []);
  if (isJson) {
    out(`${JSON.stringify({ conversations: rows, problems }, null, 2)}\n`);
    return 0;
  }
  for (const row of rows) {
    const at = row.lastUsedAt === undefined ? '' : new Date(row.lastUsedAt).toLocaleString();
    const state = row.sessionId ? `already here: ${row.sessionId}` : row.isFolderGone ? 'its folder no longer exists' : undefined;
    out(`${[row.program, row.id, at, conversationTitle(row), row.cwd, ...(state ? [`[${state}]`] : [])].map(sanitizeDisplayText).join('  ')}\n`);
  }
  if (rows.length === 0 && problems.length < lists.length) say(parsed.showAll ? 'No conversations.' : `No conversations in ${cwd}. With --all you see those of all folders.`);
  for (const problem of problems) complain(problem);
  return 0;
}
