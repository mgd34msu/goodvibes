import { normalizeUser } from './types.mjs';
import { formatDisplayName } from './format.mjs';
export function createUserPayload(raw) {
  const user = normalizeUser(raw);
  return { ...user, display: formatDisplayName(user) };
}
