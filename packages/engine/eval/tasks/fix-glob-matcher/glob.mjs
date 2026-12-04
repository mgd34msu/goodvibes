export function globMatch(pattern, path) {
  const re = new RegExp('^' + pattern.replaceAll('*', '.*') + '$');
  return re.test(path);
}
