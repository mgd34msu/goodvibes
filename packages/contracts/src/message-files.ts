/**
 * The files that a message names with an `@`. Their texts stand behind it, and in the messages of services up to 4.4.0
 * before it. Without zod, for the web app's first load.
 */

export interface FileInMessage {
  readonly name: string;
  /** Only its beginning is in the message. */
  readonly isCut: boolean;
  /** Why its text is not in the message, in a few words. */
  readonly missing?: string | undefined;
  /** As it stands in the message. */
  readonly block: string;
}

const inAttribute = (text: string): string => text
  .replace(/[\r\n]+/g, ' ')
  .replace(/&/g, '&amp;')
  .replace(/"/g, '&quot;')
  .replace(/</g, '&lt;')
  .replace(/>/g, '&gt;');

const fromAttribute = (text: string): string => text
  .replace(/&gt;/g, '>')
  .replace(/&lt;/g, '<')
  .replace(/&quot;/g, '"')
  .replace(/&amp;/g, '&');

const BEGIN = '<file path="';
const BLOCK = /<file path="([^"\n]*)"(?: missing="([^"\n]*)"\/>|( truncated="true")?>\n)/y;
const TEXT_END = '\n</file>';
const BETWEEN = '\n\n';

/** How a file stands in a message. */
export const fileInMessage = (name: string, text: string, isCut = false): string =>
  `${BEGIN}${inAttribute(name)}"${isCut ? ' truncated="true"' : ''}>\n${text.replace(/<\/file>/gi, '<\\/file>')}${TEXT_END}`;

/** How a file stands in a message that goes without its text. */
export const fileLeftOut = (name: string, why: string): string => `${BEGIN}${inAttribute(name)}" missing="${inAttribute(why)}"/>`;

interface Block extends FileInMessage {
  readonly start: number;
  readonly end: number;
}

/** The files that stand one after the other from this place on. */
function blocksFrom(content: string, start: number): readonly Block[] {
  const blocks: Block[] = [];
  for (let at = start; ; at += BETWEEN.length) {
    BLOCK.lastIndex = at;
    const [, name, missing, truncated] = BLOCK.exec(content) ?? [];
    if (name === undefined) return blocks;
    let end = BLOCK.lastIndex;
    if (missing === undefined) {
      const textEnd = content.indexOf(TEXT_END, end);
      if (textEnd < 0) return blocks;
      end = textEnd + TEXT_END.length;
    }
    blocks.push({
      name: fromAttribute(name),
      isCut: truncated !== undefined,
      missing: missing === undefined ? undefined : fromAttribute(missing),
      block: content.slice(at, end),
      start: at,
      end,
    });
    at = end;
    if (!content.startsWith(BETWEEN, at)) return blocks;
  }
}

/** What somebody pasted can look the same, but is not named in the message. */
const isNamedIn = (text: string) => ({ name }: FileInMessage): boolean => text.includes(`@${name}`) || text.includes(`@"${name}"`);

/** The files behind a text, up to its end. */
function filesBehind(content: string): readonly Block[] {
  if (!content.endsWith(TEXT_END) && !content.endsWith('"/>')) return [];
  for (let at = content.indexOf(BETWEEN + BEGIN); at >= 0; at = content.indexOf(BETWEEN + BEGIN, at)) {
    const blocks = blocksFrom(content, at + BETWEEN.length);
    const end = blocks.at(-1)?.end;
    if (end === content.length) {
      const isNamed = isNamedIn(content.slice(0, at));
      return blocks.slice(blocks.findLastIndex((file) => !isNamed(file)) + 1);
    }
    at = end ?? at + 1;
  }
  return [];
}

/** The files before a text. */
function filesBefore(content: string): readonly Block[] {
  if (!content.startsWith(BEGIN)) return [];
  const blocks = blocksFrom(content, 0);
  const isNamed = isNamedIn(content.slice(blocks.at(-1)?.end ?? 0));
  const other = blocks.findIndex((file) => !isNamed(file));
  return other < 0 ? blocks : blocks.slice(0, other);
}

/** What was written in a message, and the files it names that came with it. */
export function withoutFileTexts(content: string): { readonly text: string; readonly files: readonly FileInMessage[] } {
  if (!content.includes(BEGIN)) return { text: content, files: [] };
  const behind = filesBehind(content);
  const upTo = behind[0] ? content.slice(0, behind[0].start - BETWEEN.length) : content;
  const before = filesBefore(upTo);
  const last = before.at(-1);
  return {
    text: last ? upTo.slice(last.end + BETWEEN.length) : upTo,
    files: [...before, ...behind].map(({ name, isCut, missing, block }) => ({ name, isCut, missing, block })),
  };
}

/**
 * Another text for a message, with the files of the old one that it still names. For those that went without their text the
 * service looks anew.
 */
export function withOtherText(content: string, text: string): string {
  const { text: written, files } = withoutFileTexts(text);
  const blocks = new Map([...withoutFileTexts(content).files.filter(isNamedIn(written)), ...files]
    .flatMap(({ name, missing, block }): [string, string][] => (missing === undefined ? [[name, block]] : [])));
  return [written, ...blocks.values()].join(BETWEEN);
}
