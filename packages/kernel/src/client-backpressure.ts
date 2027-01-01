/**
 * Keeps the service from sending to a client faster than the client reads, so that little waits on its line and something
 * small still gets there soon. It goes by what the client tells about how much it has read (`ReadReports`).
 */

/** What may be on its way is what the client reads in this time. */
const UNREAD_SECONDS = 2;
/** What is large goes in pieces that take the client about this long each: it sees that the line is alive, however slow it is. */
const PIECE_SECONDS = 0.5;
const LEAST_PIECE_BYTES = 4 * 1024;
/** Until it is known how fast the client reads. */
const FIRST_PIECE_BYTES = 8 * 1024;
/**
 * One report can come late. And many a slow line lets a little through at once after a pause: how fast that was read says
 * nothing about more than a few times as much.
 */
const MOST_GROWTH = 4;
/** Reports can be held up on the way and then come at once. Between those lies no time that the client took to read. */
const TOGETHER_MS = 50;

/**
 * A client that has taken nothing at all for so long, while something waits for it, is gone without a word: its computer
 * sleeps, or the network has ended. However slow a line is, something gets through in that time.
 */
export const GONE_AFTER_MS = 120_000;

/** For a client that tells within a moment what it has read. */
export const TOLD_SOON: UnreadBytes = {
  /** About what a new connection carries at once anyway. The first report comes right after it. */
  first: 16 * 1024,
  least: 16 * 1024,
  most: 4 * 1024 * 1024,
};

/** How many bytes may be on their way to a client at once. */
export interface UnreadBytes {
  /** Until it is known how fast it reads. */
  readonly first: number;
  readonly least: number;
  readonly most: number;
}

interface FrameUnderWay {
  /** The charges of all frames up to this one. */
  readonly total: number;
  readonly bytes: number;
  /** By how much it counts for more than it is. */
  readonly extra: number;
  readonly sentAtMs: number;
}

/** Reports that came close together, taken as one, and what was known before them. */
interface ReportsTogether {
  readonly atMs: number;
  /** How long the client took for it. */
  ms: number;
  /** Of the frames that it has read to their end. */
  bytes: number;
  /** With what it has read of others. */
  readBytes: number;
  hadToWait: boolean;
  readonly piece: number;
  readonly maxUnread: number;
}

export class ClientPace {
  private sentTotal = 0;
  private readTotal = 0;
  /** Of all frames under way. */
  private extra = 0;
  private readonly underWay: FrameUnderWay[] = [];
  private lastReportAtMs = 0;
  private piece = FIRST_PIECE_BYTES;
  private maxUnread: number;
  /** Whether something had to wait for the client since its last report. Otherwise a small pace only says that little was sent. */
  private hadToWait = false;
  private reports: ReportsTogether | undefined;

  constructor(private limits: UnreadBytes) {
    this.maxUnread = limits.first;
  }

  /** Begins again with other limits. */
  setLimits(limits: UnreadBytes): void {
    this.limits = limits;
    this.maxUnread = limits.first;
  }

  /** How many bytes go into one piece of what is larger. */
  get pieceBytes(): number {
    return Math.floor(this.piece);
  }

  /** How many bytes may be on their way. */
  get unreadBytes(): number {
    return this.maxUnread;
  }

  /** @param charge as how much the frame counts for the client; `isTimed` when the client will tell of it */
  sent(bytes: number, charge = bytes, isTimed = true): void {
    this.sentTotal += charge;
    if (!isTimed) return;
    const extra = charge - bytes;
    this.extra += extra;
    this.underWay.push({ total: this.sentTotal, bytes, extra, sentAtMs: performance.now() });
  }

  /** For how long the client has read nothing of what is on its way. Undefined when nothing is. */
  get silentMs(): number | undefined {
    const [first] = this.underWay;
    return first && performance.now() - Math.max(this.lastReportAtMs, first.sentAtMs);
  }

  /**
   * Whether the client has to read first. What the line carries goes by the size of the frames and not by their charge: otherwise
   * two small answers would fill it, and the next ones would wait for a report each time.
   * @param mostCharge what all frames under way may count for together
   */
  isFull(mostCharge = Infinity): boolean {
    const unread = this.sentTotal - this.readTotal;
    const isFull = unread - this.extra >= this.maxUnread || unread >= mostCharge;
    if (isFull) this.hadToWait = true;
    return isFull;
  }

  clientHasRead(total: number): void {
    if (total <= this.readTotal || total > this.sentTotal) return;
    const now = performance.now();
    if (!this.reports || now - this.reports.atMs > TOGETHER_MS) {
      this.reports = { atMs: now, ms: 0, bytes: 0, readBytes: 0, hadToWait: false, piece: this.piece, maxUnread: this.maxUnread };
    }
    const { reports } = this;
    reports.ms += now - Math.max(this.lastReportAtMs, this.underWay[0]?.sentAtMs ?? now);
    let [count, extra] = [0, 0];
    for (; count < this.underWay.length && this.underWay[count]!.total <= total; count += 1) {
      reports.bytes += this.underWay[count]!.bytes;
      extra += this.underWay[count]!.extra;
    }
    this.underWay.splice(0, count);
    this.extra -= extra;
    reports.readBytes += total - this.readTotal - extra;
    reports.hadToWait ||= this.hadToWait;
    const seconds = Math.max(1, reports.ms) / 1000;
    const adjusted = (known: number, amount: number, forSeconds: number, least: number, most: number): number => {
      const grown = (reports.bytes / seconds) * forSeconds;
      if (grown > known) return Math.max(known, Math.min(grown, most, reports.bytes * MOST_GROWTH));
      return reports.hadToWait ? Math.max(Math.min((amount / seconds) * forSeconds, known), least) : known;
    };
    this.piece = adjusted(reports.piece, reports.bytes, PIECE_SECONDS, LEAST_PIECE_BYTES, reports.piece * MOST_GROWTH);
    this.maxUnread = adjusted(reports.maxUnread, reports.readBytes, UNREAD_SECONDS, this.limits.least, this.limits.most);
    this.readTotal = total;
    this.lastReportAtMs = now;
    this.hadToWait = false;
  }
}
