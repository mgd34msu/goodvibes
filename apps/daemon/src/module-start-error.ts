import { failedModuleText } from '@goodvibes/contracts';
import { saysNoAnswer } from '@goodvibes/contracts/connection-failure-text';
import type { UndoReason } from './boot-rollback.ts';

/** What Bun throws for a package that is missing has a message and is no `Error`. */
export function thrownText(err: unknown): string {
  return String(err !== null && typeof err === 'object' && 'message' in err ? err.message : err);
}

/** A module that ran before an update does not start in the version that is there since. */
export class ModuleStartError extends Error {
  private readonly why: string;

  constructor(private readonly moduleName: string, reason: string) {
    // Its sentence goes on after it.
    const why = reason.replace(/\.$/, '');
    super(failedModuleText({ name: moduleName, reason: why }));
    this.name = 'ModuleStartError';
    this.why = why;
  }

  /** Why `version`, in which that is so, has to go. */
  in(version: string): UndoReason {
    return {
      message: `The module "${this.moduleName}" does not start in ${version}: ${this.why}`,
      reason: `the module "${this.moduleName}" does not start in it: ${this.why}`,
    };
  }
}

/** The network, a service, the disk, another program: what a version of GoodVibes has no part in. */
const OUTSIDE_CODES = new Set([
  'ECONNREFUSED', 'ConnectionRefused', 'ECONNRESET', 'ConnectionClosed', 'ECONNABORTED', 'EPIPE', 'FailedToOpenSocket',
  'ENOTFOUND', 'EAI_AGAIN', 'EAI_FAIL', 'EHOSTUNREACH', 'EHOSTDOWN', 'ENETUNREACH', 'ENETDOWN', 'ETIMEDOUT', 'ETIMEOUT',
  'EADDRINUSE', 'EADDRNOTAVAIL',
  'ENOSPC', 'EDQUOT', 'EROFS', 'EIO', 'EMFILE', 'ENFILE',
]);
const OUTSIDE_NAMES = new Set(['TimeoutError', 'AbortError']);
/** For errors that only pass the text of another one on. */
const OUTSIDE_TEXT = new RegExp([
  ...[...OUTSIDE_CODES].map((code) => `\\b${code}\\b`),
  'unable to connect', 'fetch failed', 'socket hang up', 'connection (?:refused|reset|closed|timed out)', 'timed out',
  'network is unreachable', 'could not resolve host', 'address already in use', 'certificate has expired', 'self.signed certificate',
  'no space left on device', 'disk is full', 'disk i/o error', 'database is locked', 'executable not found in \\$path',
].join('|'), 'i');
const saysOutside = (text: string): boolean => OUTSIDE_TEXT.test(text) || saysNoAnswer(text);

/** Whether something outside GoodVibes has kept a module from starting, so that another version would not start it either. */
export function isOutside(err: unknown): boolean {
  if (err === null || typeof err !== 'object') return saysOutside(String(err));
  const { code, name, status, statusCode, cause, errors } = err as Partial<Record<'code' | 'name' | 'status' | 'statusCode' | 'cause' | 'errors', unknown>>;
  if (OUTSIDE_CODES.has(String(code)) || OUTSIDE_NAMES.has(String(name))) return true;
  // The answer of a service.
  if (typeof status === 'number' || typeof statusCode === 'number') return true;
  if (saysOutside(thrownText(err))) return true;
  return (cause !== undefined && cause !== err && isOutside(cause)) || (Array.isArray(errors) && errors.some(isOutside));
}
