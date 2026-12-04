export function deepMerge(base, override) {
  for (const key of Object.keys(override)) {
    if (typeof override[key] === 'object' && override[key] !== null) {
      base[key] = deepMerge(base[key] || {}, override[key]);
    } else {
      base[key] = override[key];
    }
  }
  return base;
}
