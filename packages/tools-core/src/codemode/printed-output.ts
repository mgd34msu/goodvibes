/** So much may be on its way to the disk before the script has to wait for it. */
const MOST_ON_ITS_WAY_CHARS = 8 * 1024 * 1024;
const SENT_AT_ONCE_CHARS = 64 * 1024;
const SENT_AFTER_MS = 100;

/**
 * What a script prints, however much it is. It is passed on while the script runs, so that it is there also when the script
 * has to be stopped, and none of it stays in the memory of the script's thread.
 */
export class PrintedOutput {
  private pieces: string[] = [];
  private chars = 0;
  private since = 0;

  /**
   * `onItsWay` counts in its second place the characters that were passed on and are not stored yet. Only for a script in
   * a thread of its own: whoever stores them can't go on while this waits for them.
   */
  constructor(
    private readonly pass: (text: string) => void,
    private readonly isStopped: () => boolean,
    private readonly onItsWay?: Int32Array | undefined,
  ) {}

  print(text: string): void {
    if (this.chars === 0) this.since = Date.now();
    this.pieces.push(text);
    this.chars += text.length;
    if (this.chars >= SENT_AT_ONCE_CHARS) this.send();
    else this.sendDue();
  }

  /** For whenever there is a moment: what was printed a while ago is not kept back. */
  sendDue(): void {
    if (this.chars > 0 && Date.now() - this.since >= SENT_AFTER_MS) this.send();
  }

  send(): void {
    if (this.pieces.length === 0) return;
    const text = this.pieces.join('');
    this.pieces = [];
    this.chars = 0;
    const { onItsWay } = this;
    if (onItsWay) {
      for (let chars = Atomics.load(onItsWay, 1); chars > MOST_ON_ITS_WAY_CHARS && !this.isStopped(); chars = Atomics.load(onItsWay, 1)) {
        Atomics.wait(onItsWay, 1, chars, 50);
      }
      Atomics.add(onItsWay, 1, text.length);
    }
    this.pass(text);
  }
}
