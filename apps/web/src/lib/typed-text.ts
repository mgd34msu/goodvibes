/** Empties a field when what it held is saved, unless something else was typed there in the meantime. */
export const emptied = (saved: string) => (now: string): string => (now === saved ? '' : now);
