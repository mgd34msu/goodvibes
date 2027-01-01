import { CheckoutUpdate } from './checkout-update.ts';

/**
 * Finishes an update of the Git checkout given as its argument, or waits for the program that is at it.
 * `checkout-integrity.ts` starts it from the copy of the new version the update has prepared.
 */
const [, , root] = process.argv;
if (!root) throw new Error('finish-update needs the folder of the checkout');
const told = await new CheckoutUpdate({ root, startCommand: [] }).finish();
if (told !== undefined) console.error(told);
process.exit(0);
