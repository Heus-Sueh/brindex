/**
 * Bounded in-memory TTL cache with LRU-style eviction.
 * Prevents unbounded memory growth on long-running servers.
 */

interface CacheEntry<V> {
  value: V;
  expiresAt: number;
}

export class BoundedTtlCache<K, V> {
  private readonly store = new Map<K, CacheEntry<V>>();
  private readonly maxEntries: number;
  private readonly defaultTtlMs: number;

  constructor(options: { maxEntries: number; defaultTtlMs: number }) {
    this.maxEntries = Math.max(1, Math.floor(options.maxEntries));
    this.defaultTtlMs = Math.max(1, Math.floor(options.defaultTtlMs));
  }

  get(key: K, now = Date.now()): V | undefined {
    const entry = this.store.get(key);
    if (!entry) {
      return undefined;
    }

    if (entry.expiresAt <= now) {
      this.store.delete(key);
      return undefined;
    }

    // Refresh insertion order for LRU eviction
    this.store.delete(key);
    this.store.set(key, entry);
    return entry.value;
  }

  set(key: K, value: V, ttlMs = this.defaultTtlMs, now = Date.now()): void {
    const expiresAt = now + Math.max(1, Math.floor(ttlMs));

    if (this.store.has(key)) {
      this.store.delete(key);
    }

    this.store.set(key, { value, expiresAt });

    if (this.store.size > this.maxEntries) {
      this.evict(now);
    }
  }

  delete(key: K): boolean {
    return this.store.delete(key);
  }

  clear(): void {
    this.store.clear();
  }

  get size(): number {
    return this.store.size;
  }

  private evict(now: number): void {
    // First pass: remove expired entries
    for (const [key, entry] of this.store.entries()) {
      if (entry.expiresAt <= now) {
        this.store.delete(key);
      }
      if (this.store.size <= this.maxEntries) {
        return;
      }
    }

    // Second pass: evict oldest entries (Map preserves insertion order)
    for (const key of this.store.keys()) {
      this.store.delete(key);
      if (this.store.size <= this.maxEntries) {
        return;
      }
    }
  }
}
