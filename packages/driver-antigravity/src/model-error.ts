/**
 * What `agy` writes down when a request to the model fails, in words for the user. The text comes from
 * its Go code, with the service's answer somewhere in it: printed field by field, as a Go map, or as
 * the JSON the service sent. All of it is searched, because none of these forms is promised.
 */
import type { AcpPromptFailure } from '@goodvibes/driver-acp';
import { limitResetText } from '@goodvibes/driver-core';

interface ServiceError {
  /** The HTTP status. */
  readonly code: number;
  readonly name: string;
  readonly says: string;
}

const BEGINS_NEW = 'Your next message begins a new one with the history.';

/** The value of `key` in the service's details, as JSON or as a Go map. */
function detail(text: string, key: string): string | undefined {
  return new RegExp(`\\b${key}"?\\s*:\\s*"?([^\\s"\\],}]+)`).exec(text)?.[1];
}

function namesReason(text: string, reason: string): boolean {
  return new RegExp(`\\breason"?\\s*:\\s*"?${reason}\\b`).test(text);
}

/** `Error 429, Message: ..., Status: RESOURCE_EXHAUSTED` before 1.5, `RESOURCE_EXHAUSTED (code 429): ...` since. */
function serviceError(text: string): ServiceError | undefined {
  for (let end = text.indexOf(', Status: '); end >= 0; end = text.indexOf(', Status: ', end + 1)) {
    // An error can quote an earlier one: the status belongs to the last that was opened before it.
    const opened = [...text.slice(0, end).matchAll(/Error (\d{3}), Message: /g)].at(-1);
    const name = /^(?:[A-Z_]+|\d{3}[^,\n]*)/.exec(text.slice(end + ', Status: '.length))?.[0];
    if (opened && name) {
      return { code: Number(opened[1]), name, says: text.slice(opened.index + opened[0].length, end).trim() };
    }
  }
  const short = /([A-Z][A-Z_]+|\d{3}) \(code (\d{3})\): ([^\p{Cc}]+)/u.exec(text);
  return short ? { code: Number(short[2]), name: short[1]!, says: short[3]!.trim() } : undefined;
}

const UNIT_MS: Readonly<Record<string, number>> = { h: 3_600_000, m: 60_000, s: 1_000, ms: 1 };

/** A Go duration such as `4h12m3.5s`. What is shorter than a millisecond does not matter here. */
function goDurationMs(duration: string): number {
  return [...duration.matchAll(/([\d.]+)(ms|[hms])/g)].reduce((sum, [, n, unit]) => sum + Number(n) * UNIT_MS[unit!]!, 0);
}

/** `writtenJustNow`: only then a "resets in" can be counted from now. */
function resetsAt(text: string, writtenJustNow: boolean): string | undefined {
  const moment = Date.parse(detail(text, 'quotaResetTimeStamp') ?? '');
  if (!Number.isNaN(moment)) return new Date(moment).toISOString();
  const wait = detail(text, 'quotaResetDelay') ?? detail(text, 'retryDelay') ?? /\bResets in ((?:[\d.]+[a-z]+)+)/.exec(text)?.[1];
  const waitMs = wait && writtenJustNow ? goDurationMs(wait) : 0;
  return waitMs > 0 ? new Date(Date.now() + waitMs).toISOString() : undefined;
}

/** Google asks some accounts to prove who they are on a page of its own. */
function verificationPage(text: string): string | undefined {
  const quoted = detail(text, 'validation_url');
  if (!quoted) return undefined;
  try {
    const url = new URL(JSON.parse(`"${quoted}"`));
    return url.protocol === 'https:' && /(?:^|\.)google\.com$/.test(url.hostname) ? url.href : undefined;
  } catch {
    return undefined;
  }
}

const CONNECTION_LOST = new RegExp(
  'There was a network issue connecting to the server'
  + '|(?:stream reading error|request failed: (?:Get|Post) "[^"\\n]*"): [^\\n]*'
  + '(?:\\bEOF|reset by peer|broken pipe|network is unreachable|no such host|timeout|deadline exceeded|refused|closed network connection)',
);

export function limitReached(text: string, writtenJustNow: boolean): AcpPromptFailure {
  return { message: `Your Antigravity limit is used up.${limitResetText(resetsAt(text, writtenJustNow))}` };
}

/**
 * `hadAnswered`: the model has already answered within this turn. It can go on from there then, so what
 * was only a disturbance is tried once more.
 */
export function modelFailure(text: string, { hadAnswered, writtenJustNow }: {
  readonly hadAnswered: boolean;
  readonly writtenJustNow: boolean;
}): AcpPromptFailure {
  const passing = (message: string): AcpPromptFailure => ({ message, ...(hadAnswered && { goOnWith: 'continue' }) });
  const error = serviceError(text);

  if (namesReason(text, 'QUOTA_EXHAUSTED')) return limitReached(text, writtenJustNow);
  // The next three lie in the stored conversation, so every later message would fail as well.
  if (/\bmessages\.\d+\.content\.\d+\b[^\n]{0,30}\bsignature\b/.test(text)) {
    return {
      message: `The model no longer accepts its own earlier thinking in this Antigravity conversation. ${BEGINS_NEW}`,
      losesConversation: true,
    };
  }
  if (text.includes('inline media budget exceeded')) {
    return {
      message: `This Antigravity conversation holds more pictures, sound and video than can be sent to the model. ${BEGINS_NEW}`,
      losesConversation: true,
    };
  }
  if (error?.code === 400 && (namesReason(text, 'INVALID_MEDIA') || /\bfile or media data is empty, corrupted, or malformed\b/.test(error.says))) {
    return {
      message: `The model cannot read a picture, sound or video in this Antigravity conversation. ${BEGINS_NEW}`,
      losesConversation: true,
    };
  }
  if (namesReason(text, 'VALIDATION_REQUIRED')) {
    const page = verificationPage(text);
    return { message: `Google wants you to verify your account${page ? ` at ${page}` : ''}. Send your message again after that.` };
  }
  if (error) {
    // Before the model has answered, 404 means that the account does not have the model.
    if (error.code === 404) return passing(error.says);
    const isLimit = error.code === 429 || error.name.endsWith('RESOURCE_EXHAUSTED');
    return { message: `${error.says}${isLimit ? limitResetText(resetsAt(text, writtenJustNow)) : ''}` };
  }
  if (text.includes('stream idle timeout')) return passing('The model stopped answering Antigravity.');
  if (CONNECTION_LOST.test(text)) return passing('Antigravity lost its connection to the model.');
  return { message: 'Antigravity ended the reply with an error it does not explain.' };
}
