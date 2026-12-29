import { describe, expect, it } from 'vite-plus/test';
import { BoundedTtlCache } from '../../src/utils/ttl-cache.js';

describe('BoundedTtlCache', () => {
  it('stores, retrieves, and expires entries by TTL', () => {
    const cache = new BoundedTtlCache<string, number>({ maxEntries: 3, defaultTtlMs: 1000 });
    cache.set('a', 1, 1000, 100);
    expect(cache.get('a', 500)).toBe(1);
    expect(cache.get('a', 1099)).toBe(1);
    expect(cache.get('a', 1100)).toBeUndefined();
    expect(cache.size).toBe(0);
  });

  it('evicts oldest unused entries when exceeding maxEntries (LRU)', () => {
    const cache = new BoundedTtlCache<string, number>({ maxEntries: 2, defaultTtlMs: 10_000 });
    cache.set('a', 1, 10_000, 0);
    cache.set('b', 2, 10_000, 1);

    // Touch 'a' so 'b' becomes least recently used
    expect(cache.get('a', 2)).toBe(1);

    cache.set('c', 3, 10_000, 3);
    expect(cache.size).toBe(2);
    expect(cache.get('a', 4)).toBe(1);
    expect(cache.get('b', 4)).toBeUndefined();
    expect(cache.get('c', 4)).toBe(3);
  });

  it('evicts expired entries before live entries on overflow', () => {
    const cache = new BoundedTtlCache<string, string>({ maxEntries: 2, defaultTtlMs: 100 });
    cache.set('short', 'x', 50, 0);
    cache.set('long', 'y', 5000, 0);
    cache.set('new', 'z', 5000, 100);

    expect(cache.size).toBe(2);
    expect(cache.get('short', 100)).toBeUndefined();
    expect(cache.get('long', 100)).toBe('y');
    expect(cache.get('new', 100)).toBe('z');
  });
});
