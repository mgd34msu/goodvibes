/** Says a text in an IRC channel: every line of it over one connection, no faster than servers let it through. */
import { isIP } from 'node:net';
import * as tls from 'node:tls';
import { firstPart, unrefTimer } from '@goodvibes/contracts';
import { isNeverSentCode, whyNoAnswer } from '@goodvibes/contracts/connection-failure-text';
import { SILENCE_MS } from '@goodvibes/sandbox';
import { LAST_ANSWER_MS, type Sent } from './message-delivery.ts';
import { refusalSaid, serviceName, type Refusal } from './channel-errors.ts';

export interface IrcSending {
  readonly host: string;
  readonly port: number;
  readonly resolvedAddress: string;
  readonly channel: string;
  readonly nick: string;
  readonly password?: string | undefined;
  readonly lines: readonly string[];
  /** No further line goes out once one of them is aborted. */
  readonly stops?: readonly (AbortSignal | undefined)[] | undefined;
}

/** How many of the lines the server has taken for sure, and otherwise as for any other message. */
export type IrcSent = Omit<Sent, 'left'> & { readonly taken: number };

export type IrcTransportFn = (sending: IrcSending) => Promise<IrcSent>;

interface IrcLine {
  readonly text: string;
  /** What of the text comes after it. */
  readonly after: string;
}

const IRC = serviceName('irc');
/** A line with all that is around the text. */
const LINE_BYTES = 512;
/** The server puts the sender in front of a line for everyone else: `:nick!user@host `, with a host of up to 63 characters. */
const SENDER_BYTES = 80;
const MAX_WORD_BYTES = 64 * 1024;
/** So many lines go out at once, and then one after the other: a server puts out who sends faster. */
const AT_ONCE = 5;
const LINE_EVERY_MS = 2_000;
const NICK_TRIES = 4;
const CONTROL_CHARACTERS = /[\0-\x1f\x7f]/g;

/** A text as it is said on IRC. What a line can't hold goes into the next one; empty ones are left out. */
export function ircLines(text: string, channel: string, nick: string): readonly IrcLine[] {
  const most = LINE_BYTES - SENDER_BYTES - Buffer.byteLength(`${nick}${'_'.repeat(NICK_TRIES)}PRIVMSG ${channel} :\r\n`);
  const lines: IrcLine[] = [];
  let begin = 0;
  for (const [whole, line = ''] of text.matchAll(/([^\r\n]*)(?:\r\n?|\n|$)/g)) {
    for (let [part, more] = firstPart(line, most, (each) => Buffer.byteLength(each)); part || more; [part, more] = firstPart(more, most, (each) => Buffer.byteLength(each))) {
      const said = part.replaceAll('\t', ' ').replace(CONTROL_CHARACTERS, '');
      if (said.trim()) lines.push({ text: said, after: text.slice(begin + (more ? line.length - more.length : whole.length)) });
    }
    begin += whole.length;
  }
  return lines;
}

export function sayOnIrc(sending: IrcSending, tlsOpts?: { readonly ca?: string | Buffer | undefined }): Promise<IrcSent> {
  const { host, port, channel, lines, stops = [] } = sending;
  const bare = (address: string): string => address.replace(/^\[|\]$/g, '');
  return new Promise((resolve) => {
    let { nick } = sending;
    let nickTries = 1;
    let isIn = false;
    /** Since when the channel is open for it. */
    let joinedAt: number | undefined;
    let [written, asked, taken, refused] = [0, 0, 0, 0];
    let refusal: Refusal | undefined;
    let received = '';
    let isOver = false;
    let next: ReturnType<typeof setTimeout> | undefined;
    let silence: ReturnType<typeof setTimeout> | undefined;
    /** Once it is stopped, the server gets so long to say which lines it has. */
    let last: ReturnType<typeof setTimeout> | undefined;
    const isStopped = (): boolean => refusal !== undefined || stops.some((stop) => stop?.aborted);

    const finish = (how: Omit<IrcSent, 'taken'> = {}): void => {
      if (isOver) return;
      isOver = true;
      clearTimeout(next);
      clearTimeout(silence);
      clearTimeout(last);
      for (const stop of stops) stop?.removeEventListener('abort', onStop);
      socket.end('QUIT :done\r\n');
      resolve({ taken, ...how });
    };
    const breakOff = (noAnswer: string, neverSent = false): void => {
      const isEndUnknown = !neverSent && written > taken;
      finish(refusal ? { refusal, isEndUnknown } : { noAnswer, isEndUnknown });
    };
    const listen = (): void => {
      clearTimeout(silence);
      silence = setTimeout(() => {
        breakOff(`${IRC} did not answer for a minute.`);
        socket.destroy();
      }, SILENCE_MS);
      unrefTimer(silence);
    };
    /** The answer to it comes after everything the server has to say about the lines before. */
    const ask = (): void => {
      if (asked === written) return;
      asked = written;
      socket.write(`PING :gv${written}\r\n`);
    };
    const goOn = (): void => {
      if (isOver || joinedAt === undefined) return;
      if (isStopped()) {
        ask();
        if (taken + refused >= written) finish(refusal ? { refusal } : { noAnswer: 'It was stopped.' });
        return;
      }
      while (written < lines.length && written - taken < AT_ONCE) {
        const wait = joinedAt + Math.max(0, written - AT_ONCE + 1) * LINE_EVERY_MS - Date.now();
        if (wait > 0) {
          clearTimeout(next);
          next = setTimeout(goOn, wait);
          return;
        }
        socket.write(`PRIVMSG ${channel} :${lines[written]}\r\n`);
        written += 1;
        listen();
      }
      if (written === lines.length || written - asked >= AT_ONCE) ask();
      if (taken === lines.length) finish();
    };
    const onStop = (): void => {
      if (joinedAt === undefined) finish({ noAnswer: 'It was stopped.' });
      else goOn();
      if (isOver) return;
      last ??= setTimeout(() => {
        breakOff(`${IRC} did not answer any more.`);
        socket.destroy();
      }, LAST_ANSWER_MS);
    };
    const refuse = (words: string): void => {
      refusal ??= refusalSaid(IRC, words);
      if (joinedAt === undefined) finish({ refusal });
      else goOn();
    };

    const heard = (line: string): void => {
      const [, sender = '', command = '', given = ''] = /^(?::(\S+) +)?(\S+) *(.*)$/.exec(line) ?? [];
      const at = given.startsWith(':') ? 0 : given.indexOf(' :');
      const last = at < 0 ? undefined : given.slice(at === 0 ? 1 : at + 2);
      const params = [...(at < 0 ? given : given.slice(0, at)).split(' ').filter(Boolean), ...(last === undefined ? [] : [last])];
      const isHere = (name: string | undefined): boolean => name?.toLowerCase() === channel.toLowerCase();
      const isMe = (name: string | undefined): boolean => name?.split('!')[0]?.toLowerCase() === nick.toLowerCase();
      const says = `${params.at(-1) ?? ''} (${command})`;
      switch (command.toUpperCase()) {
        case 'PING':
          socket.write(`PONG :${params.at(-1) ?? ''}\r\n`);
          return;
        case 'PONG': {
          const confirmed = Number(/^gv(\d+)$/.exec(params.at(-1) ?? '')?.[1] ?? Number.NaN);
          if (!(confirmed <= written)) return;
          taken = Math.max(taken, confirmed - refused);
          goOn();
          return;
        }
        case 'ERROR':
          if (joinedAt === undefined) refuse(params.at(-1) ?? '');
          else breakOff(`${IRC} ended the connection: ${params.at(-1) ?? ''}.`);
          return;
        case '001':
          isIn = true;
          nick = params[0] ?? nick;
          socket.write(`JOIN ${channel}\r\n`);
          return;
        case 'NICK':
          if (isMe(sender)) nick = params[0] ?? nick;
          return;
        case 'JOIN':
          if (!isMe(sender) || !isHere(params[0]) || joinedAt !== undefined) return;
          joinedAt = Date.now();
          goOn();
          return;
        case 'KICK':
          if (!isHere(params[0]) || !isMe(params[1])) return;
          refusal = refusalSaid(IRC, `it was put out of the channel: ${params[2] ?? ''}`);
          breakOff('');
          return;
        case '433': case '436':
          if (isIn) return;
          if (nickTries >= NICK_TRIES) return refuse(says);
          nickTries += 1;
          nick = `${nick}_`;
          socket.write(`NICK ${nick}\r\n`);
          return;
      }
      // Before it is let in, every fault keeps it out. After that, one that doesn't name the channel is about something else.
      if (!/^[45]\d\d$/.test(command) || (isIn && !params.slice(1).some(isHere))) return;
      if (joinedAt !== undefined) refused += 1;
      refuse(says);
    };

    const socket = tls.connect({
      host: bare(sending.resolvedAddress),
      port,
      ...(isIP(bare(host)) === 0 ? { servername: bare(host) } : {}),
      ...(tlsOpts?.ca !== undefined ? { ca: tlsOpts.ca } : {}),
      rejectUnauthorized: true,
    }, () => {
      if (sending.password) socket.write(`PASS ${sending.password}\r\n`);
      socket.write(`NICK ${nick}\r\nUSER ${nick} 0 * :GoodVibes\r\n`);
      listen();
    });
    socket.setEncoding('utf8');
    socket.on('data', (chunk: string) => {
      if (isOver) return;
      listen();
      const lines = (received + chunk).split('\n');
      received = lines.pop() ?? '';
      for (const line of lines) if (!isOver) heard(line.replace(/\r$/, ''));
      if (received.length <= MAX_WORD_BYTES || isOver) return;
      breakOff(`${IRC} sent a line that is too long.`);
      socket.destroy();
    });
    socket.on('close', () => breakOff(`${IRC} ended the connection before all was sent.`));
    socket.on('error', (err) => {
      const code = 'code' in err && typeof err.code === 'string' ? err.code : undefined;
      const why = code === undefined ? err.message : whyNoAnswer(code, { origin: `ircs://${host}:${port}`, hostname: host, protocol: 'ircs:' }, false);
      breakOff(`${IRC} could not be reached. ${why}`, code !== undefined && isNeverSentCode(code));
    });
    listen();
    for (const stop of stops) stop?.addEventListener('abort', onStop, { once: true });
    if (isStopped()) onStop();
  });
}
