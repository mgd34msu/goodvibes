export async function retryAsync(fn, opts = {}) {
  const max = opts.maxAttempts ?? 3;
  let lastErr;
  for (let i = 0; i < max; i++) {
    try { return await fn(i); } catch (err) { lastErr = err; }
  }
  throw lastErr;
}
