// The runtime's bounded memory: maps and lists a long-lived server keeps, which arbitrary input must not grow.

/**
 * Insert `key`, first dropping the oldest eighth of the map (at least one entry) when it is full and `key` is new;
 * replacing never evicts. One eviction pass serves the next `limit / 8` insertions, so a key stream past the bound costs
 * amortized O(1) per insertion: a `Map` keeps a deleted entry's slot until it rehashes, so a fresh iterator per
 * insertion would walk every earlier deletion to reach the oldest live key.
 *
 * @param cache - The map.
 * @param key - The key.
 * @param value - Its value.
 * @param limit - The most entries the map holds.
 */
export function setBounded<K, V>(cache: Map<K, V>, key: K, value: V, limit: number): void {
  if (cache.size >= limit && !cache.has(key)) {
    let evict = Math.max(1, limit >>> 3);
    for (const oldest of cache.keys()) {
      cache.delete(oldest);
      evict -= 1;

      if (evict === 0) {
        break;
      }
    }
  }

  cache.set(key, value);
}

/**
 * Append to a short list searched in order, dropping its second item when it is full: the first one, a process's own
 * configuration, stays whatever is probed after it.
 *
 * @param list - The list.
 * @param item - The item.
 * @param limit - The most items the list holds, two or more.
 * @returns The item.
 */
export function appendBounded<T>(list: Array<T>, item: T, limit: number): T {
  if (list.length >= limit) {
    list.splice(1, 1);
  }

  list.push(item);

  return item;
}

/**
 * Whether two lists hold the same primitives in the same order, by `Object.is`.
 *
 * @param last - The earlier list.
 * @param read - The later one.
 * @returns `true` when whatever was built from `last` serves `read`.
 */
export function isSameList(last: ReadonlyArray<unknown>, read: ReadonlyArray<unknown>): boolean {
  let same = last.length === read.length;

  for (let i = 0; same && i < read.length; i += 1) {
    same = Object.is(last[i], read[i]);
  }

  return same;
}
