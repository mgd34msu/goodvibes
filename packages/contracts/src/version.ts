import pkg from '../package.json' with { type: 'json' };

/** The version of this GoodVibes release, as every package of it states it. */
export const GOODVIBES_VERSION: string = pkg.version;
