export function dedupeNdjson(text, keyField) {
  const lines = text.split('\n');
  return [...new Set(lines)].join('\n');
}
