export function normalizeUser(raw) {
  return { id: raw.id, fullName: raw.fullName };
}
