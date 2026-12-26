/** `Promise.all`, but when one fails the others have ended as well: none of them still uses what is cleared up then. */
export async function whenAllEnded<T extends readonly unknown[] | []>(work: T): Promise<{ -readonly [K in keyof T]: Awaited<T[K]> }> {
  await Promise.allSettled(work);
  return Promise.all(work);
}
