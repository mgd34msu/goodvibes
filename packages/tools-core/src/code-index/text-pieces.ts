/** Shows the place of a text that a search found. */
import { cutAt, foldSearchText } from '@goodvibes/contracts';

/** Where in a text stands what has the place `at` in its folded form. Folding can change the length of a text. */
function placeBeforeFolding(text: string, folded: string, at: number): number {
  if (folded.length === text.length) return at;
  let start = 0;
  for (let [left, size] = [at, 4_096]; size > 0;) {
    const { length } = foldSearchText(text.slice(start, start + size));
    if (length > left || start + size > text.length) {
      size = Math.floor(size / 2);
    } else {
      start += size;
      left -= length;
    }
  }
  return start;
}

/**
 * Where to begin with a text of which only `shownChars` are shown for a search: where most of its words stand together. A text
 * that was found by its meaning may hardly have them: then `closest` is the place that is closest in meaning.
 */
export function whereFound(text: string, query: string, shownChars: number, closest?: number): number {
  if (text.length <= shownChars) return 0;
  const words = [...new Set(foldSearchText(query).split(/[^\p{L}\p{N}]+/u).filter(Boolean))];
  const telling = words.filter((word) => !/^[a-z0-9]{1,2}$/.test(word));
  const wanted = telling.length > 0 ? telling : words;
  const folded = foldSearchText(text);
  // The text in steps of half of what is shown: for each, how many of the words begin in it or in the next one, and the first of them
  const step = Math.ceil(shownChars / 2);
  const counts: number[] = [];
  const firsts: number[] = [];
  for (const word of wanted) {
    let counted = -1;
    for (let at = folded.indexOf(word); at >= 0; at = folded.indexOf(word, (counted + 1) * step)) {
      const last = Math.floor(at / step);
      for (let one = Math.max(counted + 1, last - 1); one <= last; one += 1) {
        counts[one] = (counts[one] ?? 0) + 1;
        firsts[one] = Math.min(firsts[one] ?? at, at);
      }
      counted = last;
    }
  }
  const [most, best] = counts.reduce(([most, best], count, one) => (count > most ? [count, one] : [most, best]), [0, 0]);
  if (closest !== undefined && most * 2 < wanted.length) return closest;
  if (best === 0) return 0;
  const found = placeBeforeFolding(text, folded, firsts[best]!);
  // With what stands before it in its line, or some words of it.
  const before = text.slice(Math.max(0, found - Math.floor(shownChars / 4)), found);
  const begin = before.lastIndexOf('\n') + 1 || before.search(/\s\S/) + 1;
  return cutAt(text, found - before.length + begin);
}
