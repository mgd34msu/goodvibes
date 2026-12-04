import { resolve } from 'node:path';
export function safeJoin(rootDir, userPath) {
  const full = resolve(rootDir, userPath);
  if (!full.startsWith(rootDir)) throw new Error('escape');
  return full;
}
