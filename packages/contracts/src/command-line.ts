/** Split a command a person wrote into its words, honoring single and double quotes and backslash escapes (never `sh -c`). */
export function splitCommandLine(text: string): string[] {
  const words: string[] = [];
  let cur = '';
  let quote: '"' | "'" | null = null;
  let hasWord = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]!;
    if (quote === "'") {
      if (ch === "'") quote = null;
      else cur += ch;
      continue;
    }
    if (quote === '"') {
      if (ch === '\\' && i + 1 < text.length && (text[i + 1] === '"' || text[i + 1] === '\\')) {
        cur += text[i + 1]!;
        i += 1;
      } else if (ch === '"') {
        quote = null;
      } else {
        cur += ch;
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      hasWord = true;
      continue;
    }
    if (ch === '\\' && i + 1 < text.length) {
      cur += text[i + 1]!;
      hasWord = true;
      i += 1;
      continue;
    }
    if (/\s/.test(ch)) {
      if (hasWord) words.push(cur);
      cur = '';
      hasWord = false;
      continue;
    }
    cur += ch;
    hasWord = true;
  }
  if (hasWord) words.push(cur);
  return words;
}

/** The command as a person writes it: `splitCommandLine` makes the same words of it again. */
export function joinCommandLine(words: readonly string[]): string {
  return words.map((word) => {
    if (/^[^\s'"\\]+$/.test(word)) return word;
    return word.includes("'") ? `"${word.replace(/[\\"]/g, '\\$&')}"` : `'${word}'`;
  }).join(' ');
}
