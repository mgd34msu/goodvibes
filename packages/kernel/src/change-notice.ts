/** Tells the screens that something they list is different now, once for all that changes in one go. */
export class ChangeNotice {
  private isDue = false;
  private isOnItsWay = false;
  private isOver = false;
  /** How much work is under way that stores its changes bit by bit. */
  private underWay = 0;

  constructor(private readonly tell: (() => void) | undefined) {}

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
    setImmediate(() => {
      this.isOnItsWay = false;
      if (this.isOver || this.underWay > 0) return;
      this.isDue = false;
      this.tell?.();
    });
  }
}
