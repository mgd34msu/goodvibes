/** The tool a purchase of the agent begins with. A card with this name asks whether to buy. */
export const PURCHASE_TOOL = 'payments_window_open';

/** For how many minutes Max and YOLO wait for an answer before the agent buys something by itself. */
export const PURCHASE_WAIT = { key: 'payments.waitMinutes', default: 10, max: 24 * 60 } as const;

export const isPurchaseWait = (minutes: unknown): minutes is number =>
  typeof minutes === 'number' && minutes > 0 && minutes <= PURCHASE_WAIT.max;
