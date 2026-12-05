/**
 * Leaf module for sandbox containment error types shared by backend planning
 * and contained-spawn execution without circular imports.
 */
export class ContainmentUnavailableError extends Error {
  readonly code = 'CONTAINMENT_UNAVAILABLE';
  readonly reason: string;
  readonly next: string;
  constructor(reason: string, next: string) {
    super(`${reason} ${next}`);
    this.name = 'ContainmentUnavailableError';
    this.reason = reason;
    this.next = next;
  }
}
