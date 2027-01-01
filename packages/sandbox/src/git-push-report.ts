/** What a server answers to a push: which branches and tags it has taken. It ends the same way when it took none, or was sent none. */

/** What Git and a server say to each other comes in lines that begin with their own length. */
class Lines {
  private waiting: Buffer = Buffer.alloc(0);
  private isOther = false;

  /** `undefined` stands for the end of a part. */
  constructor(private readonly onLine: (line: Buffer | undefined) => void) {}

  add(bytes: Uint8Array): void {
    if (this.isOther) return;
    const all = Buffer.concat([this.waiting, bytes]);
    let at = 0;
    while (all.length - at >= 4) {
      const digits = all.toString('latin1', at, at + 4);
      if (!/^[0-9a-f]{4}$/i.test(digits)) {
        this.isOther = true;
        return;
      }
      const length = Number.parseInt(digits, 16);
      const end = at + Math.max(length, 4);
      if (end > all.length) break;
      this.onLine(length < 4 ? undefined : all.subarray(at + 4, end));
      at = end;
    }
    this.waiting = Buffer.from(all.subarray(at));
  }
}

/** The channel of the report, when the server sends what its hooks say beside it. */
const REPORT = 1;
const LAST_CHANNEL = 3;

export class PushReport {
  private hasBegun: boolean;
  private readonly report = new Lines((line) => this.read(line));
  private readonly lines = new Lines((line) => {
    if (!this.hasBegun) this.hasBegun = line === undefined;
    else if (line?.[0] === REPORT) this.report.add(line.subarray(1));
    else if ((line?.[0] ?? 0) > LAST_CHANNEL) this.read(line);
  });

  /** Over SSH, the server first lists what it has. `onTaken` is called for each branch or tag that it says it has taken. */
  constructor({ afterList }: { readonly afterList: boolean }, private readonly onTaken: () => void) {
    this.hasBegun = !afterList;
  }

  add(bytes: Uint8Array): void {
    this.lines.add(bytes);
  }

  private read(line: Buffer | undefined): void {
    if (line?.toString('latin1', 0, 3) === 'ok ') this.onTaken();
  }

  /** The same pieces, read on their way. */
  async *of(pieces: AsyncIterable<Uint8Array>): AsyncGenerator<Uint8Array> {
    for await (const piece of pieces) {
      this.add(piece);
      yield piece;
    }
  }
}
