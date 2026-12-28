/** Browsers count their times from different years. These give the milliseconds since 1970, and 0 when there is no time. */

const since1970 = (ms: number): number => (Number.isFinite(ms) ? Math.max(0, Math.floor(ms)) : 0);

/** Chromium: microseconds since 1601. */
export const fromWebkit = (micros: number): number => since1970(micros / 1000 - 11_644_473_600_000);

/** Safari: seconds since 2001. */
export const fromCocoa = (seconds: number): number => (seconds > 0 ? since1970((seconds + 978_307_200) * 1000) : 0);

/** Firefox: microseconds since 1970. */
export const fromMicros = (micros: number): number => since1970(micros / 1000);
