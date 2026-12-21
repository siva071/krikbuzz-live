/**
 * Sliding-window rate limiter: at most `limit` events per `windowMs` per key.
 * In memory, which is correct for one instance; with Redis (G1) this would move to a sorted set.
 */
class SlidingWindow {
  constructor(limit, windowMs) {
    this.limit = limit;
    this.windowMs = windowMs;
    this.hits = new Map();
    this.gc = setInterval(() => this.cleanup(), 60000);
    this.gc.unref();
  }

  /** Returns { allowed, retryAfterMs }. Records the hit only when allowed. */
  take(key, now = Date.now()) {
    const arr = (this.hits.get(key) || []).filter((t) => now - t < this.windowMs);
    if (arr.length >= this.limit) {
      this.hits.set(key, arr);
      return { allowed: false, retryAfterMs: this.windowMs - (now - arr[0]) };
    }
    arr.push(now);
    this.hits.set(key, arr);
    return { allowed: true, remaining: this.limit - arr.length };
  }

  cleanup(now = Date.now()) {
    for (const [k, arr] of this.hits) {
      const live = arr.filter((t) => now - t < this.windowMs);
      if (live.length) this.hits.set(k, live);
      else this.hits.delete(k);
    }
  }
}

module.exports = { SlidingWindow };
