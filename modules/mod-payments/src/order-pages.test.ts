import { expect, test } from 'bun:test';
import { readOrderAnswer } from './order-answer-page.ts';
import { readOrderList } from './order-list-page.ts';

/** An order that is read wrongly is missing, or is bought twice. */
test('a page counts as an order taken or refused only for what it says of this order', () => {
  const statusOf = (title: string, text: string): string => readOrderAnswer(title, text)?.status ?? 'open';
  expect([
    statusOf('Something went wrong', 'Sorry, we could not complete your order.\nPlease contact us with your order number and your e-mail address.'),
    statusOf('Checkout', 'The cable is no longer in stock, and nothing was charged.\nNeed help? Have your order number ready.'),
    statusOf('Checkout', 'Your session has expired. Start again.\nYour order number will be sent to you once you have paid.'),
  ]).toEqual(['failed', 'open', 'open']);
  expect([
    statusOf('Thank you for your order', 'Order #123\nThis site uses Google reCAPTCHA.'),
    statusOf('Thank you for your order', 'Order #123\nPay safely with Visa Secure, 3-D Secure'),
    statusOf('Order received', 'Order number: 123\nOrders whose payment was declined are cancelled after 24 hours.'),
  ]).toEqual(['confirmed', 'confirmed', 'confirmed']);
  expect([
    statusOf('Checkout', 'Shopping cart\nCheckout details\nOrder complete\nPlease accept the terms.'),
    statusOf('Checkout', 'Shopping cart\nCheckout details\nOrder complete\nYour order has been received.'),
  ]).toEqual(['open', 'confirmed']);
});

test('an answer in another language counts only for what it says of this order', () => {
  const statusOf = (title: string, text: string): string => readOrderAnswer(title, text)?.status ?? 'open';
  expect([
    statusOf('Vielen Dank für Ihre Bestellung', 'Bestellungen, deren Zahlung abgelehnt wurde, werden nach 24 Stunden storniert.'),
    statusOf('Merci pour votre commande', 'Numéro de commande : 4711'),
    statusOf('Gracias por tu compra', 'Número de pedido: 4711'),
  ]).toEqual(['confirmed', 'confirmed', 'confirmed']);
  expect([
    statusOf('Zahlung fehlgeschlagen', 'Ihre Karte wurde abgelehnt.'),
    statusOf('Caisse', 'Votre commande n’a pas pu être traitée.'),
    statusOf('Cassa', 'La tua carta è stata rifiutata.'),
  ]).toEqual(['failed', 'failed', 'failed']);
  expect([
    statusOf('Kasse', 'Falls Ihre Zahlung fehlgeschlagen ist, rufen Sie uns an.'),
    statusOf('Kasse', 'Ihre Bestellung ist bestätigt, sobald Sie bezahlt haben.'),
    statusOf('Bedankt voor je bestelling', 'Je betaling is geweigerd.'),
    statusOf('Vielen Dank für Ihre Bestellung', 'Leider wurde Ihre Zahlung abgelehnt.'),
    statusOf('Zahlung fehlgeschlagen', 'Geben Sie die neue TAN ein.'),
    statusOf('Obrigado pelo seu pedido', 'O pedido ainda não foi pago.'),
  ]).toEqual(['open', 'open', 'open', 'open', 'open', 'open']);
});

test('only a list that reaches back to the day of an order shows that the order is missing', () => {
  const sent = Date.parse('2027-01-01T15:00:00Z');
  const isMissing = (path: string, text: string): boolean =>
    readOrderList({ url: `https://shop.example.com${path}`, title: 'Your orders', text }, 1299, 'USD', sent, sent).isMissing;
  expect([
    isMissing('/orders', 'Order 8812\nJanuary 1, 2027\nUSB-C cable\nIn preparation'),
    isMissing('/orders', 'Order #8812\nPending\nOrder #7310\nDecember 3, 2026\n$41.50'),
    isMissing('/orders', 'Your orders'),
    isMissing('/orders/7001', 'Order 7001\nJuly 2, 2026\n$40.00\nDelivered'),
    isMissing('/orders?page=2', 'Order #7310\nDecember 3, 2026\n$41.50'),
    isMissing('/help/order-status', 'How long does shipping take?'),
  ]).toEqual([false, false, false, false, false, false]);
  expect([
    isMissing('/orders', 'You have not placed any orders yet.'),
    isMissing('/orders', 'Order #7310\nDecember 3, 2026\n$41.50\nDelivered'),
    isMissing('/orders', 'Order #8812\nJanuary 1, 2027\n$40.00\nOrder #7310\nDecember 3, 2026\n$41.50'),
  ]).toEqual([true, true, true]);
});
