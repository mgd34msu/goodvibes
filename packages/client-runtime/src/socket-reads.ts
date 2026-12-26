import { ReadReports } from '@goodvibes/relay-protocol';
import { WS_READY_STATE_OPEN } from './mobile-adapter.ts';

/** Begins what an app tells the service about how much it has read. Such a message may come between the chunks of another. */
const READ = '{"kind":"read","chars":';
const ASKS = '"readReports":true';

/**
 * Tells the service how much has been read here, once it asks for it after the app has said that it can (`subscribe`).
 * To be called before the socket opens, because everything that comes over it counts.
 */
export function tellReads(ws: WebSocket): void {
  const reports = new ReadReports((chars) => {
    if (ws.readyState === WS_READY_STATE_OPEN) ws.send(`${READ}${chars}}`);
  });
  ws.addEventListener('message', ({ data }) => {
    if (typeof data !== 'string') return;
    if (data.startsWith('{"kind":"hello"') && data.includes(ASKS)) reports.want();
    reports.count(data.length);
  });
  ws.addEventListener('close', () => reports.stop());
}

/** How much an app says it has read, or nothing when its message is another one. */
export function charsRead(message: string): number | undefined {
  if (!message.startsWith(READ)) return undefined;
  const chars = Number(message.slice(READ.length, -1));
  return Number.isSafeInteger(chars) ? chars : undefined;
}
