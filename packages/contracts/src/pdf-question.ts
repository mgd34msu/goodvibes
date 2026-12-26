import { z } from 'zod';

const pixels = z.number().int().positive();
const place = z.number().int().nonnegative();
const pageNumber = z.number().int().positive();

/**
 * What a viewer asks about a PDF, beside which one it is: to draw a page that many pixels wide or a part of it, or for
 * the words on some pages. Without either it gets the sizes of all pages.
 */
export const PDF_QUESTION = {
  draw: z.object({
    page: pageNumber,
    width: pixels,
    part: z.object({ x: place, y: place, width: pixels, height: pixels }).optional(),
  }).optional(),
  words: z.object({ first: pageNumber, last: pageNumber }).optional(),
};
const question = z.object(PDF_QUESTION);
export type PdfQuestion = Readonly<z.infer<typeof question>>;
