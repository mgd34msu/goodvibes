/**
 * What the user writes for the assistant on a machine it doesn't work on. That one passes it on, and keeps it until it is
 * in the chat here too: the machine that has taken it can go off in the same moment, and then it goes to the next one.
 */
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { ARRIVED_CALL } from './assistant-channels.ts';
import type { DaemonContext } from './daemon-context.ts';
import { LimitedCallerSchema, type LimitedCaller } from './limited-caller.ts';

/**
 * The calls that send a message, and where its id stands. The chat has it once by that, however often it comes. One from a
 * channel is kept by the channel itself until it has been taken.
 */
const ID_OF: ReadonlyMap<string, string> = new Map([
  ['turn.send', 'messageId'], ['turn.steer', 'messageId'], ['turn.resend', 'newMessageId'], [ARRIVED_CALL, 'id'],
]);

const ParamsSchema = z.record(z.string(), z.unknown());
type Params = z.infer<typeof ParamsSchema>;

export interface PassedMessage {
  readonly id: string;
  readonly method: string;
  readonly params: Params;
}

/** The message that a call sends, with an id, which is `newId` when it has none. Undefined for any other call. */
export function messageIn(method: string, given: unknown, newId: () => string = randomUUID): PassedMessage | undefined {
  const name = ID_OF.get(method);
  const params = ParamsSchema.safeParse(given).data;
  // The rest of one that is being said becomes part of that one, or isn't sent.
  if (name === undefined || !params || params['goesOnWith'] !== undefined) return undefined;
  const id = typeof params[name] === 'string' ? params[name] : newId();
  return { id, method, params: { ...params, [name]: id } };
}

/** What the chat says when a message can't be sent any more after the app took it for sent. */
export function notSent({ params: { content } }: PassedMessage, why: string): string {
  return typeof content === 'string' ? `This message could not be sent: ${why}\n\n${content}` : `A message could not be sent again: ${why}`;
}

export class PassedMessages {
  constructor(private readonly sink: DaemonContext['sink']) {}

  /** `caller` is missing when it was written with all rights. */
  keep({ id, method, params }: PassedMessage, caller: LimitedCaller | undefined): void {
    this.sink.db.query('INSERT OR REPLACE INTO daemon_passed_messages (id, method, params_json, caller_json) VALUES (?, ?, ?, ?)')
      .run(id, method, JSON.stringify(params), caller ? JSON.stringify(caller) : null);
  }

  drop(id: string): void {
    this.sink.db.query('DELETE FROM daemon_passed_messages WHERE id = ?').run(id);
  }

  /** Those from before GoodVibes was started, in the order they were written in. */
  all(): readonly { readonly message: PassedMessage; readonly caller: LimitedCaller | undefined }[] {
    return this.sink.db.query<{ readonly id: string; readonly method: string; readonly params_json: string; readonly caller_json: string | null }, []>(
      'SELECT id, method, params_json, caller_json FROM daemon_passed_messages ORDER BY rowid',
    ).all().map(({ id, method, params_json, caller_json }) => ({
      message: { id, method, params: ParamsSchema.parse(JSON.parse(params_json)) },
      caller: caller_json === null ? undefined : LimitedCallerSchema.parse(JSON.parse(caller_json)),
    }));
  }
}
