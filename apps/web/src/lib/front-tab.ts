/**
 * Which tab holds the connection for the event streams, where the browser has no shared workers: the one in front. The
 * others hear from it. When another one comes to the front, that takes over, and all streams move there.
 */
import { moveStreams } from './event-streams.ts';
import { EventsHub, newName, type EventsAsk, type FromHub, type Port, type ToHub } from './events-hub.ts';

/** A tab that lives answers within a few milliseconds. */
const ANSWER_MS = 1_000;

interface Claim {
  readonly tab: string;
  readonly isInFront: boolean;
  readonly at: number;
}

type Said =
  | { readonly holds: Claim }
  | { readonly letsGo: string }
  | 'who holds'
  /** For the tab with this name: another one listens for its stream on the channel `line`. */
  | { readonly to: string; readonly line: string; readonly ask: EventsAsk };

const pause = (ms: number): Promise<void> => new Promise((resolve) => { setTimeout(resolve, ms); });

const isStronger = (one: Claim, other: Claim): boolean => {
  if (one.isInFront !== other.isInFront) return one.isInFront;
  return one.at === other.at ? one.tab > other.tab : one.at > other.at;
};

class FrontTab {
  private readonly tab = newName();
  private readonly channel = new BroadcastChannel('goodvibes-events');
  private held: { readonly claim: Claim; readonly hub: EventsHub } | undefined;
  /** Another tab. */
  private holder: string | undefined;
  /** To be told when there is one. */
  private waiting: (() => void)[] = [];

  constructor() {
    this.channel.onmessage = ({ data }: MessageEvent<Said>) => this.hear(data);
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible' && !this.held) this.hold();
    });
    // Asleep it would keep the others waiting
    document.addEventListener('freeze', () => this.letGo());
    window.addEventListener('pagehide', () => this.letGo());
    if (document.visibilityState === 'visible') this.hold();
  }

  async portFor(ask: EventsAsk): Promise<Port<ToHub, FromHub>> {
    for (;;) {
      if (!this.held && this.holder === undefined) {
        const found = new Promise<void>((resolve) => { this.waiting.push(resolve); });
        this.say('who holds');
        await Promise.race([found, pause(ANSWER_MS)]);
        if (this.holder === undefined && !this.held) this.hold();
      }
      const { held, holder } = this;
      const line = newName();
      const port = new BroadcastChannel(line);
      const taken = new Promise<true>((resolve) => { port.onmessage = () => resolve(true); });
      if (held) void held.hub.take(new BroadcastChannel(line), ask);
      else if (holder !== undefined) this.say({ to: holder, line, ask });
      if (await Promise.race([taken, pause(ANSWER_MS)])) return port;
      port.close();
      if (this.holder === holder && !this.held) this.hold();
    }
  }

  private say(said: Said): void {
    this.channel.postMessage(said);
  }

  private hear(said: Said): void {
    const { held } = this;
    if (said === 'who holds') {
      if (held) this.say({ holds: held.claim });
    } else if ('letsGo' in said) {
      if (this.holder !== said.letsGo) return;
      this.holder = undefined;
      if (document.visibilityState === 'visible') this.hold();
    } else if ('to' in said) {
      if (said.to === this.tab) void held?.hub.take(new BroadcastChannel(said.line), said.ask);
    } else if (held && isStronger(held.claim, said.holds)) {
      this.say({ holds: held.claim });
    } else if (this.holder !== said.holds.tab) {
      // What it still holds ends when the last stream has moved
      this.held = undefined;
      this.holder = said.holds.tab;
      for (const goOn of this.waiting.splice(0)) goOn();
      moveStreams();
    }
  }

  private hold(): void {
    const claim: Claim = { tab: this.tab, isInFront: document.visibilityState === 'visible', at: Date.now() };
    this.held = { claim, hub: new EventsHub() };
    this.holder = undefined;
    this.say({ holds: claim });
    moveStreams();
  }

  private letGo(): void {
    if (!this.held) return;
    const { hub } = this.held;
    this.held = undefined;
    this.say({ letsGo: this.tab });
    hub.end();
  }
}

let here: FrontTab | undefined;

export function portAtFrontTab(ask: EventsAsk): Promise<Port<ToHub, FromHub>> {
  here ??= new FrontTab();
  return here.portFor(ask);
}
