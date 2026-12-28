/** The shared worker that holds the event streams of all tabs. See `events-hub.ts`. */
import { EventsHub, type EventsAsk } from './events-hub.ts';

const hub = new EventsHub();

self.addEventListener('connect', (event) => {
  const [port] = (event as MessageEvent).ports;
  // The hub listens to it from the first message on
  if (port) port.onmessage = ({ data }: MessageEvent<EventsAsk>) => { void hub.take(port, data); };
});
