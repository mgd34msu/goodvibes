/**
 * The user's own never-run entries in what a command doesn't run: a text that is only shown, looked for or kept as a message of Git, and
 * a comment. An entry can also be the name of a server or a project, so what is sent or written to a file counts as well.
 */

import { plainCommand } from './command-normalization.ts';
import { withoutShownTexts } from './never-run-in-code.ts';
import { onlyShows, wordsIn } from './shell-ast/output-destination.ts';
import { parseCommandASTBounded, type ShellNode, type ShellRedirect } from './shell-ast/parser.ts';

interface CodeOfCommand {
  readonly code: string;
  readonly language: string;
  /** The file it stands in, when it doesn't stand in the command. */
  readonly path?: string | undefined;
}

/** They send or write what they are given, or make the text for another program that does. */
const HANDS_ON_RE = /^(?:curl|gh|glab|jq|logger|notify-send|tee|wget)$/;

/** An entry such as `echo secret` is about the text itself. */
export const isAboutText = (entry: string): boolean => plainCommand(entry, undefined) !== entry;

const isSeen = ({ operator, target }: ShellRedirect): boolean =>
  !operator.includes('>') || (operator.endsWith('&') ? /^\d$/ : /^\/dev\/(?:null|stderr|stdout|tty)$/).test(target.raw);

const every = (node: ShellNode, test: (node: ShellNode) => boolean): boolean => test(node) && (
  node.kind === 'command' ? true
  : node.kind === 'pipeline' ? node.commands.every((part) => every(part, test))
  : node.kind === 'list' ? node.items.every((item) => every(item.node, test))
  : node.kind === 'compound' ? node.body.every((part) => every(part, test))
  : every(node.body, test));

/** The command without such texts, and the code it runs without them. Nothing when all that stands in it counts. */
export function withoutTextsOf(
  command: string, cwd: string | undefined, programs: readonly { readonly program: string }[], codes: readonly CodeOfCommand[], runsScripts: boolean,
): { readonly command: string; readonly codes: readonly string[] } | undefined {
  const parsed = parseCommandASTBounded(command);
  if (!parsed.ok || !parsed.ast || parsed.endsOtherwise || programs.some(({ program }) => HANDS_ON_RE.test(program))) return undefined;
  if (!every(parsed.ast, (node) => !('redirects' in node) || node.redirects.every(isSeen))) return undefined;
  // What code prints is only shown when nothing takes it. In a script of the shell something could.
  const isShown = !runsScripts && wordsIn(parsed.ast).every(({ substitutions }) => substitutions.length === 0)
    && every(parsed.ast, (node) => node.kind !== 'pipeline' || node.commands.slice(1).every((next) => onlyShows(next)));
  let rest = command;
  for (const { code, path } of codes) if (path === undefined) rest = withoutCode(rest, code);
  return {
    command: plainCommand(rest, cwd),
    codes: codes.flatMap(({ code, language }) => {
      const left = !isShown ? code : language === 'shell' ? plainCommand(code, cwd) : withoutShownTexts(code, language);
      return [left, left.replace(/\\([^\r\n])/g, '$1').replace(/["']/g, '')];
    }),
  };
}

/** With `x` for code that stands in the command once, between quotes or as a here-document. */
function withoutCode(command: string, code: string): string {
  for (const [written, put] of [[` '${code}'`, ' x'], [` "${code.replace(/["\\$`]/g, '\\$&')}"`, ' x'], [`\n${code.replace(/\n$/, '')}\n`, '\nx\n']] as const) {
    const at = command.indexOf(written);
    if (at >= 0 && command.indexOf(written, at + 1) < 0) return command.slice(0, at) + put + command.slice(at + written.length);
  }
  return command;
}
