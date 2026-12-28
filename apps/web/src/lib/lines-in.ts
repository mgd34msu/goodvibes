/** About how many lines a text takes in a field that is as wide as the chat, for browsers in which a field doesn't grow with its text. */
export function linesIn(text: string, least: number, most: number): number {
  const columns = Math.min(700, (globalThis.innerWidth ?? 1280) - 60) / 7.4;
  let lines = 0;
  for (let at = 0; lines < most;) {
    const end = text.indexOf('\n', at);
    lines += Math.max(1, Math.ceil(((end < 0 ? text.length : end) - at) / columns));
    if (end < 0) break;
    at = end + 1;
  }
  return Math.max(least, Math.min(lines, most));
}
