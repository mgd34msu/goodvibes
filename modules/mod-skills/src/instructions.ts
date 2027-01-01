/** Tells instructions, which can become a skill, from the other replies by their form. */
import { createHash } from 'node:crypto';

const HEADING = /^(?:#{1,6}\s+\S|\*\*[^*]+\*\*:?$)/;
/** `1. …`, `1) …`, `Step 1: …`, also as a heading or in bold. */
const STEP = /^(?:#{1,6}\s+)?\**(?:step\s+)?\d{1,3}[.):]\**\s+(\S.*)$/i;
const POINT = /^[-*+•]\s+(?:\[[ x]\]\s+)?(\S.*)$/i;
const CODE_BLOCK = /^(`{3,}|~{3,})\s*(\w*)/;

/** How a point begins that tells what is or what was done, such as "Added …" or "The …". */
const TELLS = /^(?:(?:i|we|it|the|an?|this|that|these|those|there|you)\b|[a-z]+(?<!e)ed\b)/i;

const DIRECTIONS = new Set((
  'add adjust allow always append apply ask assign attach avoid back begin bring build bump call cancel change check choose clean clear click clone close '
  + 'collect commit compare compile configure confirm connect convert copy create cut debug declare define delete deploy describe disable discard do document don\'t don’t '
  + 'download draft drop edit embed enable end ensure enter execute expand export extract fetch fill filter find finish fix follow format generate get give go '
  + 'group handle hold identify ignore import include increase initialize insert inspect install invoke keep launch leave limit link list load locate lock log look '
  + 'lower make mark match measure merge minimize mock monitor mount move name navigate never note notify omit open order organize pass paste perform pick pin place '
  + 'plan point post prefer prepare press preview print profile provide publish pull push put quit raise read rebase rebuild record reduce refactor register '
  + 'release reload remember remove rename repeat replace report request reset resolve restart restore retry return reuse review revert rewrite roll rotate run save '
  + 'scan schedule search see select send separate serve set share ship show sign skip sort specify split stage start state stay stick stop store submit summarize switch '
  + 'sync tag take tell test track treat trigger try turn type undo uninstall unpack update upgrade upload use validate verify view visit wait watch wrap write'
).split(' '));

/** Its first words without what stands before the direction: "If it fails, run …" is one to run something. */
const beginningOf = (point: string): string => point
  .replace(/^[*_`]+/, '')
  .replace(/^(?:if|when|before|after|once|for)\s[^,]*,\s+/i, '')
  .replace(/^(?:first|then|next|finally|also|please|now),?\s+/i, '');

/** Not one that names something: "Build: passes" tells how the build went. */
function isDirection(point: string): boolean {
  const word = /^([a-z]+(?:['’]t)?)(?![\w'’-]|:)/i.exec(beginningOf(point))?.[1];
  return word !== undefined && DIRECTIONS.has(word.toLowerCase());
}

/** The same for texts that differ only in their spaces and line breaks. */
export function hashOfText(text: string): string {
  return createHash('sha256').update(text.normalize('NFC').replace(/\s+/g, ' ').trim()).digest('hex');
}

/** The lines of a reply, without those in code blocks. */
export function linesOutsideCode(reply: string): string[] {
  let block: string | undefined;
  const lines: string[] = [];
  for (const written of reply.split('\n')) {
    const line = written.trim();
    const [, marks, language = ''] = CODE_BLOCK.exec(line) ?? [];
    if (block !== undefined) {
      if (marks?.startsWith(block) && !language) block = undefined;
    } else if (marks !== undefined) {
      // Instructions can be written down in one as a whole
      if (!/^(?:md|markdown)$/i.test(language)) block = marks;
    } else if (line) {
      lines.push(line);
    }
  }
  return lines;
}

/** Whether a reply has numbered steps below a heading, or a list of directions. */
export function isInstructions(reply: string): boolean {
  let hasHeading = false;
  let steps = 0;
  const points: string[] = [];
  for (const line of linesOutsideCode(reply)) {
    const step = STEP.exec(line)?.[1];
    if (step !== undefined && !TELLS.test(beginningOf(step))) steps += 1;
    if (HEADING.test(line)) hasHeading = true;
    const point = step ?? POINT.exec(line)?.[1];
    if (point !== undefined) points.push(point);
  }
  if (hasHeading && steps >= 2) return true;
  const directions = points.filter(isDirection).length;
  return directions >= 2 && directions * 2 > points.length;
}
