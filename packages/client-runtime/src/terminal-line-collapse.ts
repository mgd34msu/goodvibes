/** What a terminal shows in the end of a line that a command draws over itself, such as the bar of a download. */
export function asDrawn(line: string): string {
  let end = line.length;
  while (line[end - 1] === '\r') end -= 1;
  return line.slice(end === 0 ? 0 : line.lastIndexOf('\r', end - 1) + 1, end);
}

/** The same for each line of a text. */
export const linesAsDrawn = (text: string): string => (text.includes('\r') ? text.split('\n').map(asDrawn).join('\n') : text);
