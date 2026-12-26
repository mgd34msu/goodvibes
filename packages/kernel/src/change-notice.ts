import { unrefTimer } from '@goodvibes/contracts';

/** Tells the screens that something they list is different now, once for all that changes in one go. */
export class ChangeNotice {
  private isDue = false;
  private isOnItsWay = false;
  private isOver = false;
  /** How much work is under way that stores its changes bit by bit. */
  private underWay = 0;
  private toldAt = -Infinity;

  constructor(
    private readonly tell: (() => void) | undefined,
    /** At least so long lies between two notices, where changes can come one after the other. The first comes at once. */
    private readonly pauseMs = 0,
  ) {}

  readonly changed = (): void => {
    this.isDue = true;
    this.send();
  };

  /** Does work that stores its changes bit by bit. They are told when it is over, also when it broke off. */
  async after<T>(work: () => Promise<T>): Promise<T> {
    this.underWay += 1;
    try {
      return await work();
    } finally {
      this.underWay -= 1;
      this.send();
    }
  }

  end(): void {
    this.isOver = true;
  }

  private send(): void {
    if (!this.tell || !this.isDue || this.isOnItsWay || this.underWay > 0) return;
    this.isOnItsWay = true;
    const pause = this.toldAt + this.pauseMs - performance.now();
    if (pause > 0) unrefTimer(setTimeout(this.sendNow, pause));
    else setImmediate(this.sendNow);
  }

  private readonly sendNow = (): void => {
    this.isOnItsWay = false;
    if (this.isOver || this.underWay > 0) return;
    this.isDue = false;
    this.toldAt = performance.now();
    this.tell?.();
  };
}
