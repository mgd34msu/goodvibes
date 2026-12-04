export async function runBounded(items, limit, worker) {
  const results = [];
  await Promise.all(items.map(async (item) => {
    const val = await worker(item);
    results.push(val);
  }));
  return results;
}
