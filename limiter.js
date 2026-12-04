'use strict';
/* A small in-memory rate limiter (sliding window). One server process, so memory is enough; a restart clears it. */

class Limiter {
  constructor(now = Date.now, maxKeys = 50000) {
    this.now = now;
    this.maxKeys = maxKeys;
    this.hits = new Map(); // key -> array of timestamps (ms)
  }

  /* Count this attempt. Returns true if it is allowed, false if the limit for the window has been reached. */
  take(key, limit, windowMs) {
    const t = this.now();
    const cut = t - windowMs;
    let arr = this.hits.get(key);
    if (!arr) {
      if (this.hits.size >= this.maxKeys) this.sweep(); // bounded memory
      if (this.hits.size >= this.maxKeys) return false; // still full: refuse rather than grow
      arr = [];
      this.hits.set(key, arr);
    }
    while (arr.length && arr[0] <= cut) arr.shift();
    if (arr.length >= limit) return false;
    arr.push(t);
    return true;
  }

  /* How many attempts in the window (without counting a new one). */
  count(key, windowMs) {
    const arr = this.hits.get(key);
    if (!arr) return 0;
    const cut = this.now() - windowMs;
    return arr.filter((x) => x > cut).length;
  }

  sweep(windowMs = 3600000) {
    const cut = this.now() - windowMs;
    for (const [k, arr] of this.hits) {
      while (arr.length && arr[0] <= cut) arr.shift();
      if (!arr.length) this.hits.delete(k);
    }
  }
}

module.exports = { Limiter };
