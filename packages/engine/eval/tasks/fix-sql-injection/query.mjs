export const ALLOWED_SORT_COLUMNS = ['created_at', 'email', 'id'];

export function buildUserQuery(filters = {}) {
  let sql = 'SELECT id, email, role FROM users WHERE 1=1';
  if (filters.role) sql += ` AND role = '${filters.role}'`;
  if (filters.email) sql += ` AND email = '${filters.email}'`;
  if (filters.sortBy) sql += ` ORDER BY ${filters.sortBy} ASC`;
  return { sql, params: [] };
}
