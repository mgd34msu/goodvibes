import { withReason } from '@goodvibes/sandbox';

/** Writes down what did not work while the service starts or ends, and does not keep it from that. See `withReason`. */
export function logProblem(what: string, err: unknown, folder: string): void {
  console.warn(`[goodvibes-daemon] ${withReason(what, err, folder)}`);
}
