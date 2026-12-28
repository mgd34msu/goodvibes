/** The person's own details, as `owner.get` and `owner.update` answer them. */
export interface OwnerDetails {
  readonly displayName?: string;
  readonly email?: string;
  /** As the person wrote it. */
  readonly timezone?: string;
  /** The time zone that counts, when none can be read from what the person wrote. */
  readonly clockZone?: string;
}

/** What stands below the time zone when schedules can't go by what is written there. */
export const otherClockText = ({ clockZone }: OwnerDetails): string | undefined => (clockZone === undefined
  ? undefined
  : `The agent reads this as you wrote it. Schedules, dates and spending limits go by ${clockZone}, the time zone of the computer GoodVibes runs on, until you write one like Europe/Berlin.`);
