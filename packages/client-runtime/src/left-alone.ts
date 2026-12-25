/** Says what a rewind left alone because it is, or belongs to, another repository inside the project. Empty for nothing. */
export function describeLeftAlone(paths: readonly string[] | undefined): string {
  if (!paths || paths.length === 0) return '';
  const more = paths.length > 5 ? ` and ${paths.length - 5} more` : '';
  return `Left alone, as part of another repository: ${paths.slice(0, 5).join(', ')}${more}`;
}
