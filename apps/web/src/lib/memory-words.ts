const REACH: Readonly<Record<string, string>> = { global: 'everywhere', project: 'one project', session: 'one chat' };

/** Where a memory is used, in words. */
export const reachOfMemory = (scope: string): string => REACH[scope] ?? scope;
