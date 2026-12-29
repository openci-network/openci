// Zero-dependency singleflight TTL cache with bounded LRU-order eviction.
// Deduplicates concurrent loads for the same key so burst traffic cannot trigger a thundering herd.
export class SingleflightCache<K, V> {
  private readonly entries = new Map<K, { value: V; expiresAt: number }>();
  private readonly inflight = new Map<K, { promise: Promise<V>; invalidated: boolean }>();
  hits = 0;
  misses = 0;

  constructor(
    private readonly maxEntries: number,
    private readonly now: () => number = Date.now,
  ) {
    if (!Number.isInteger(maxEntries) || maxEntries < 1) throw new Error("maxEntries must be a positive integer");
  }

  getSync(key: K, ttlMs: number, loader: () => V): V {
    if (ttlMs <= 0) {
      this.misses += 1;
      return loader();
    }
    const now = this.now();
    const existing = this.entries.get(key);
    if (existing && existing.expiresAt > now) {
      this.hits += 1;
      this.touch(key, existing);
      return existing.value;
    }
    this.misses += 1;
    const value = loader();
    this.set(key, value, now + ttlMs);
    return value;
  }

  async getOrLoad(key: K, ttlMs: number, loader: () => Promise<V> | V): Promise<V> {
    if (ttlMs <= 0) {
      this.misses += 1;
      return await loader();
    }
    const now = this.now();
    const existing = this.entries.get(key);
    if (existing && existing.expiresAt > now) {
      this.hits += 1;
      this.touch(key, existing);
      return existing.value;
    }
    const running = this.inflight.get(key);
    if (running) {
      this.hits += 1;
      return running.promise;
    }
    this.misses += 1;
    const flight: { promise: Promise<V>; invalidated: boolean } = { promise: undefined as unknown as Promise<V>, invalidated: false };
    const promise = Promise.resolve()
      .then(() => loader())
      .then((value) => {
        // Do not store stale data if the key or cache was invalidated while the load was in flight.
        if (!flight.invalidated) {
          this.set(key, value, this.now() + ttlMs);
        }
        return value;
      })
      .finally(() => {
        if (this.inflight.get(key) === flight) this.inflight.delete(key);
      });
    flight.promise = promise;
    this.inflight.set(key, flight);
    return promise;
  }

  invalidate(key: K): void {
    this.entries.delete(key);
    const flight = this.inflight.get(key);
    if (flight) {
      flight.invalidated = true;
      this.inflight.delete(key);
    }
  }

  clear(): void {
    this.entries.clear();
    for (const flight of this.inflight.values()) flight.invalidated = true;
    this.inflight.clear();
  }

  get size(): number {
    return this.entries.size;
  }

  private touch(key: K, entry: { value: V; expiresAt: number }): void {
    this.entries.delete(key);
    this.entries.set(key, entry);
  }

  private set(key: K, value: V, expiresAt: number): void {
    const now = this.now();
    this.entries.delete(key);
    while (this.entries.size >= this.maxEntries) {
      const oldestKey = this.entries.keys().next().value;
      if (oldestKey === undefined) break;
      const oldest = this.entries.get(oldestKey);
      this.entries.delete(oldestKey);
      if (oldest && oldest.expiresAt <= now) continue;
    }
    this.entries.set(key, { value, expiresAt });
  }
}
