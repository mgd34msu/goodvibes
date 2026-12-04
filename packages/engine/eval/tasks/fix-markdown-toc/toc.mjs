export function generateToc(markdown) {
  return markdown.split('\n')
    .filter((l) => l.startsWith('#'))
    .map((l) => '- ' + l.replace(/^#+\s*/, ''))
    .join('\n');
}
