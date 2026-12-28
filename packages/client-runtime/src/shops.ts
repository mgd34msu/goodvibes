/** Where the things the agent buys are sent, and the user's limits for shops: how the apps show, change and delete them. */
import type { GoodVibesClient } from './client.ts';
import type { PurchaseAnswer } from './purchases.ts';

type Caller = Pick<GoodVibesClient, 'call'>;

export interface ShippingAddress {
  readonly id: string;
  readonly label: string;
  readonly recipient: string;
  readonly street: string;
  readonly city: string;
  readonly region: string;
  readonly postalCode: string;
  readonly country: string;
}

/** What is typed for one. */
export type AddressDraft = Omit<ShippingAddress, 'id'>;

export const NEW_ADDRESS: AddressDraft = { label: '', recipient: '', street: '', city: '', region: '', postalCode: '', country: 'US' };

export const ADDRESS_FIELDS: ReadonlyArray<{
  readonly name: keyof AddressDraft;
  readonly label: string;
  readonly example?: string | undefined;
  readonly isOptional?: boolean | undefined;
}> = [
  { name: 'label', label: 'Name', example: 'Such as Home' },
  { name: 'recipient', label: 'Who receives it' },
  { name: 'street', label: 'Street' },
  { name: 'city', label: 'City' },
  { name: 'region', label: 'State or region', isOptional: true },
  { name: 'postalCode', label: 'Postal code' },
  { name: 'country', label: 'Country' },
];

export const addressDraft = ({ id: _, ...draft }: ShippingAddress): AddressDraft => draft;

/** What is still missing. */
export function addressProblem(draft: AddressDraft): string | undefined {
  const missing = ADDRESS_FIELDS.find(({ name, isOptional }) => !isOptional && !draft[name].trim());
  return missing && `"${missing.label}" is still empty`;
}

/** The city with its region and postal code. */
export const townText = ({ city, region, postalCode }: AddressDraft): string => [city, region, postalCode].filter(Boolean).join(' ');

/** The address in one line, without its name. */
export const addressText = (address: AddressDraft): string => `${address.recipient}, ${address.street}, ${townText(address)} ${address.country}`;

/** Without an id it is a new one. */
export function saveAddress(from: Caller, draft: AddressDraft, id?: string): Promise<ShippingAddress> {
  return from.call<ShippingAddress>(id === undefined ? 'payments.addresses.add' : 'payments.addresses.update', {
    ...(id === undefined ? {} : { id }),
    ...Object.fromEntries(ADDRESS_FIELDS.map(({ name }) => [name, draft[name].trim()])),
  });
}

/** `deleted` is false when it was gone already. */
export const deleteAddress = (from: Caller, { id }: Pick<ShippingAddress, 'id'>): Promise<{ readonly deleted: boolean }> =>
  from.call<{ readonly deleted: boolean }>('payments.addresses.delete', { id });

export interface ShopLimit {
  readonly id: string;
  /** The address of the shop, or `*.` and an address for all that ends with it. */
  readonly merchantPattern: string;
  readonly maxAmountUsd: number;
  /** The card it is for. */
  readonly profileId: string;
}

export interface LimitDraft {
  readonly shop: string;
  /** In dollars. */
  readonly most: string;
  readonly cardId: string;
}

export const NEW_LIMIT: LimitDraft = { shop: '', most: '50', cardId: '' };

export const limitDraft = ({ merchantPattern, maxAmountUsd, profileId }: ShopLimit): LimitDraft =>
  ({ shop: merchantPattern, most: String(maxAmountUsd), cardId: profileId });

export const isAmount = (typed: string): boolean => Number.isFinite(Number(typed)) && Number(typed) > 0;

export function limitProblem({ shop, most, cardId }: LimitDraft): string | undefined {
  if (!shop.trim()) return 'Enter the address of the shop';
  if (!isAmount(most)) return 'The amount has to be more than 0';
  return cardId ? undefined : 'Choose the card';
}

export const limitText = ({ maxAmountUsd }: Pick<ShopLimit, 'maxAmountUsd'>): string => `up to $${maxAmountUsd.toFixed(2)}`;

export const cardName = ({ label, last4 }: { readonly label: string; readonly last4: string }): string => `${label} (•••• ${last4})`;

export const ABOUT_LIMITS = 'At Max and YOLO, a purchase above the amount at one of these shops is bought only if you confirm it. For other shops only the card\'s limit counts. A limit for example.com counts with and without www., and at the addresses below it unless a lower one is set there. *.example.com stands for all addresses of a shop, and a limit of its own for one of them counts there instead.';

/** Without an id it is a new one. The answer has the purchases that wait and that it changed something for. */
export function saveLimit(from: Caller, { shop, most, cardId }: LimitDraft, id?: string): Promise<ShopLimit & PurchaseAnswer> {
  return from.call<ShopLimit & PurchaseAnswer>(id === undefined ? 'payments.standing.add' : 'payments.standing.update', {
    ...(id === undefined ? {} : { id }),
    merchantPattern: shop.trim(),
    maxAmountUsd: Number(most),
    profileId: cardId,
  });
}

export const deleteLimit = (from: Caller, { id }: Pick<ShopLimit, 'id'>): Promise<{ readonly deleted: boolean } & PurchaseAnswer> =>
  from.call<{ readonly deleted: boolean } & PurchaseAnswer>('payments.standing.delete', { id });

export const DELETING_LIMIT = 'At Max and YOLO, only the card\'s limit and your other limits count at this shop then.';
