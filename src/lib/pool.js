// @ts-check

/**
 * Runs `task` over `list` with at most `limit` tasks in flight, keeping order.
 * `task` must not reject (wrap errors in its result).
 *
 * @template T, R
 * @param {T[]} list
 * @param {number} limit
 * @param {(item: T) => Promise<R>} task
 * @returns {Promise<R[]>}
 */
export async function pool(list, limit, task) {
  /** @type {R[]} */
  const results = new Array(list.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, list.length) }, async () => {
    while (next < list.length) {
      const index = next++;
      results[index] = await task(list[index]);
    }
  });
  await Promise.all(workers);
  return results;
}
