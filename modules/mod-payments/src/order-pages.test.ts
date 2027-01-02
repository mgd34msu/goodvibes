import { expect, test } from 'bun:test';
import { readOrderAnswer } from './order-answer-page.ts';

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
});
