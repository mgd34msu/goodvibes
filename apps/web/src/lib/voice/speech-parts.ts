/** Short enough that the first sound comes soon, long enough to make the next part while this one plays. */
const PART_CHARS = 600;
/** The daemon makes a piece of each sentence, and takes 64 pieces at a time. */
const PART_SENTENCES = 30;
/** Speech services take 4,096 characters at once. */
const LONGEST_WORD = 4_000;

/** Leaves out code and keys. A block without an end reaches to the end of the text. */
function withoutCode(text: string): string {
  let isCode = false;
  const lines: string[] = [];
  for (const line of text.split('\n')) {
    if (/^[ \t]*```/.test(line)) {
      isCode = !isCode;
      if (isCode) lines.push('(code omitted)');
    } else if (!isCode) {
      lines.push(line);
    }
  }
  return lines.join('\n').replace(/-----BEGIN [^\n-]+-----[\s\S]*?(?:-----END [^\n-]+-----|$)/g, '(key omitted)');
}

function endOfPart(text: string, maxChars: number): number {
  let sentences = 0;
  let end = 0;
  for (const match of text.matchAll(/[.!?](?=\s)|[。！？]|\n\s*\n/g)) {
    const after = match.index + match[0].length;
    if (after > maxChars || sentences === PART_SENTENCES) break;
    sentences += 1;
    end = after;
  }
  if (text.length <= maxChars && sentences < PART_SENTENCES) return text.length;
  if (end > 0) return end;
  // One long sentence ends after a word, and a long word stays whole.
  for (const match of text.matchAll(/\s|[，、；]/g)) {
    const after = match.index + 1;
    if (end > 0 && after > maxChars) break;
    end = after;
  }
  return Math.min(end || text.length, LONGEST_WORD);
}

/** Takes a text apart at the ends of sentences, for speaking one part after the other. */
export function splitForSpeech(text: string, maxChars = PART_CHARS): string[] {
  const parts: string[] = [];
  let rest = withoutCode(text).trim();
  while (rest) {
    const end = endOfPart(rest, maxChars);
    parts.push(rest.slice(0, end).trim());
    rest = rest.slice(end).trim();
  }
  return parts;
}
