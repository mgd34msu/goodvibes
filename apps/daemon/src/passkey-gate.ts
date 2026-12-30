/** Which calls from another place have to be confirmed with a passkey, where the settings ask for one. */
import { SPOKEN_CALLS } from '@goodvibes/contracts/spoken-calls';
import { toPrincipalKey, type AuthPrincipal } from './auth-principals.ts';
import type { DaemonLiveServices } from './daemon-context.ts';
import { PASSKEY_OFFER_RPC_METHODS } from './principal-isolation.ts';

export const PASSKEYS_ARE_OFF = 'This needs a passkey, and the module “Remote Access”, which checks passkeys, is switched off.';
export const PASSKEY_NOT_CHECKED = 'The passkey could not be checked. Try again.';
export const RELAY_KEY_IS_NEW = 'The relay got a new key while the passkey was checked. Try again.';

export interface CallFromElsewhere {
  readonly method: string;
  readonly riskClass: string;
  readonly params: unknown;
  /** Whose passkeys count for it, as `passkeyHolder` says. */
  readonly holder: string;
}

/** Passkeys belong to the owner or to one device. What GoodVibes does by itself is the owner's. */
export function passkeyHolder(principal: AuthPrincipal | undefined): string {
  if (principal === undefined || principal.kind === 'owner') return 'owner';
  return principal.kind === 'device' ? principal.deviceId : toPrincipalKey(principal);
}

/** What is only a part of something that asks itself. */
const PARTS: ReadonlySet<string> = new Set([
  // Which models stand first in the list. The choice of one asks.
  'models.pin',
  // How far a sign-in is that was begun with a passkey
  'drivers.auth.flow',
  // What became of a draft that was sent or deleted with a passkey
  'email.drafts.gone',
  // What this device has typed. It changes no mail and goes nowhere: it only becomes a draft once the one it was typed into is gone.
  'email.drafts.keepTyped',
  // Ends what was opened with a passkey
  'email.attachments.close',
  'browser.view.handBack',
  'browser.view.leave',
  // Whether the agent may ask a device is set on that device, and it answers with "no" by itself. What it gives the agent asks.
  'phone.decline',
  'phone.lend',
  'phone.takeBack',
  // A file in many calls. It does nothing until a mail or a message is sent with it, or it is given to a page in the browser.
  'browser.view.addFile',
  'email.files.add',
  'session.addFile',
  // A chat on its way to another machine, in many calls. It does nothing until `session.handoff.commit` takes it in.
  'session.handoff.chunk',
  'session.handoff.files',
  // That this device shows the reminder of a date. The reminder stays until it is acknowledged, and that asks.
  'occasions.shown',
  // A dictation in many calls. Its text is only given out by `voice.transcribe`.
  'voice.recordings.add',
  'voice.recordings.discard',
  'voice.recordings.stop',
  // A call that was begun with a passkey
  SPOKEN_CALLS.sound,
  SPOKEN_CALLS.say,
  SPOKEN_CALLS.next,
  SPOKEN_CALLS.end,
]);

/** These give out a file of a mail. The first call asks, and the rest of what this device has opened with it follows without. */
const MAIL_FILES: ReadonlySet<string> = new Set(['email.attachments.get', 'email.attachments.pdf', 'email.attachments.picture']);

/** What the user does in a page of the agent's browser. Taking it over asks, and the rest follows without until they hand it back. */
const IN_THE_BROWSER = 'browser.view.act';

/** A calendar file in many calls. Each part is only kept until the last one is there, which imports the file and asks. */
function isCalendarFilePart(method: string, params: unknown): boolean {
  const part = method === 'calendar.importIcs' && params && typeof params === 'object' && 'part' in params ? params.part : undefined;
  return part !== null && typeof part === 'object' && 'index' in part && 'count' in part
    && typeof part.index === 'number' && typeof part.count === 'number' && part.index < part.count - 1;
}

/** Everything but reading and the parts above asks. Only this decides it: no module or plugin can say it of its calls. */
export function needsPasskey(
  { method, riskClass, params, holder }: CallFromElsewhere, live: Pick<DaemonLiveServices, 'voice' | 'mailFiles' | 'remoteAccessService' | 'activeBrowserHandle' | 'assistantBrowsers'>,
): boolean {
  if (riskClass === 'read' || isCalendarFilePart(method, params)) return false;
  // A device that was let make its first one has none to confirm that with
  if (PASSKEY_OFFER_RPC_METHODS.has(method)) return live.remoteAccessService?.stepUp.hasValidRegistrationOffer(holder) !== true;
  if (MAIL_FILES.has(method)) return live.mailFiles?.covers(method, params, holder) !== true;
  if (method === IN_THE_BROWSER) {
    const viewId = params && typeof params === 'object' && 'viewId' in params ? params.viewId : undefined;
    return live.activeBrowserHandle?.views.covers(viewId, holder) !== true && live.assistantBrowsers?.covers(viewId, holder) !== true;
  }
  if (!PARTS.has(method)) return true;
  // The dictation or the call of another device is no part of what this one has asked for
  const { recordingId, callId } = { ...params as { readonly recordingId?: unknown; readonly callId?: unknown } | undefined };
  if (method.startsWith('voice.recordings.')) return typeof recordingId !== 'string' || live.voice?.recordings.isFree(recordingId, holder) !== true;
  if (method.startsWith('voice.call.')) return typeof callId !== 'string' || live.voice?.calls.isFree(callId, holder) !== true;
  return false;
}
