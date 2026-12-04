export function applyJsonPatch(doc, ops) {
  for (const op of ops) {
    const keys = op.path.slice(1).split('/');
    let cur = doc;
    for (let i = 0; i < keys.length - 1; i++) cur = cur[keys[i]];
    cur[keys[keys.length - 1]] = op.value;
  }
  return doc;
}
