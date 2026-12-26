/** Other calls get in between the parts of a long paste. */
const PART_CHARS = 1_000_000;
const CTRL_C = '\x03';

/** Sends what is typed and pasted into a terminal, in its order and of any length. */
export class TerminalInput {
  /** What follows the part that is on its way. */
  private waiting = '';
  private isSendingParts = false;

  constructor(
    private readonly send: (data: string) => Promise<unknown>,
    private readonly onFailed: (err: unknown) => void,
  ) {}

  write(data: string): void {
    if (!this.isSendingParts && data.length <= PART_CHARS) {
      this.send(data).catch(this.onFailed);
      return;
    }
    // Ctrl+C stops a paste as well.
    this.waiting = data === CTRL_C ? data : this.waiting + data;
    if (!this.isSendingParts) void this.sendParts();
  }

  private async sendParts(): Promise<void> {
    this.isSendingParts = true;
    try {
      while (this.waiting) {
        // Not between the two halves of a character.
        const length = /[\ud800-\udbff]/.test(this.waiting.charAt(PART_CHARS - 1)) ? PART_CHARS - 1 : PART_CHARS;
        const part = this.waiting.slice(0, length);
        this.waiting = this.waiting.slice(length);
        await this.send(part);
      }
    } catch (err) {
      this.waiting = '';
      this.onFailed(err);
    } finally {
      this.isSendingParts = false;
    }
  }
}
