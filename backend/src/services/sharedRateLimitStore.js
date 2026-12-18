'use strict';
/* Shared rate-limit counters for express-rate-limit, kept in Firestore.

   Why Firestore and not Redis: this service runs on Cloud Run, where Redis
   means a paid Memorystore instance plus a Serverless VPC connector. Firestore
   is already this service's database, every instance reaches it, and its
   transactions give the atomic read-increment-write a shared counter needs.

   One document per (limiter, client key): rate_limits/<sha256>. The key is
   hashed so phone numbers and IP addresses are never stored. Each document
   carries `expireAt`; a Firestore TTL policy on that field (see DEPLOY.md)
   deletes stale counters, but correctness never depends on it: a window
   that has ended is treated as a fresh one.

   Outages. If Firestore cannot be reached, this store does NOT stop limiting
   and does NOT block everybody: it falls back to an in-memory counter on
   this instance (the old behaviour) and logs the degradation once, then
   returns to the shared counter as soon as Firestore answers again. Windows
   always end, so nobody is blocked for longer than one window.

   Hot keys. Firestore sustains about one write per second per document.
   Once a client is over its limit the counter is only read, never written,
   so a flood from one client costs reads; if contention still makes a
   transaction fail, that request is counted by the in-memory fallback. */
const crypto = require('crypto');
const { MemoryStore } = require('express-rate-limit');

class FirestoreRateLimitStore {
  /**
   * @param {object} opts
   * @param {() => object} opts.getDb  returns a Firestore instance (lazy, so
   *        requiring this file never initialises firebase-admin)
   * @param {string} opts.name         limiter name; part of the hashed key
   * @param {string} [opts.collection] defaults to 'rate_limits'
   */
  constructor({ getDb, name, collection = 'rate_limits', logger = console, now = () => Date.now() }) {
    if (typeof getDb !== 'function') throw new Error('FirestoreRateLimitStore needs getDb');
    if (!name) throw new Error('FirestoreRateLimitStore needs a name');
    this.getDb = getDb;
    this.name = name;
    this.collection = collection;
    this.logger = logger;
    this.now = now;
    this.localKeys = false; // counters are shared between instances
    this.prefix = `md:${name}:`;
    this.degraded = false;
    this.fallback = new MemoryStore();
  }

  init(options) {
    this.windowMs = options.windowMs;
    this.cap = typeof options.limit === 'number' ? options.limit : Infinity;
    this.fallback.init(options);
  }

  ref(key) {
    const id = crypto.createHash('sha256').update(`${this.name}\u0000${key}`).digest('hex');
    return this.getDb().collection(this.collection).doc(id);
  }

  noteFailure(op, err) {
    if (!this.degraded) {
      this.logger.error(`[rate-limit] shared store unavailable (${this.name}/${op}): ${err && (err.code || err.message)}; `
        + 'counting on this instance until it recovers');
    }
    this.degraded = true;
  }

  noteSuccess() {
    if (this.degraded) this.logger.warn(`[rate-limit] shared store recovered (${this.name})`);
    this.degraded = false;
  }

  async increment(key) {
    try {
      const ref = this.ref(key);
      const now = this.now();
      const r = await this.getDb().runTransaction(async (tx) => {
        const snap = await tx.get(ref);
        const d = snap.exists ? snap.data() : null;
        const live = d && Number(d.resetAt) > now;
        if (live && Number(d.count) > this.cap) {
          // Already over the limit: nothing to record, just report it.
          return { count: Number(d.count), resetAt: Number(d.resetAt) };
        }
        const count = live ? (Number(d.count) || 0) + 1 : 1;
        const resetAt = live ? Number(d.resetAt) : now + this.windowMs;
        tx.set(ref, { count, resetAt, expireAt: new Date(resetAt + 60 * 1000), limiter: this.name });
        return { count, resetAt };
      });
      this.noteSuccess();
      return { totalHits: r.count, resetTime: new Date(r.resetAt) };
    } catch (err) {
      this.noteFailure('increment', err);
      return this.fallback.increment(key);
    }
  }

  // Used by skipSuccessfulRequests / skipFailedRequests. Never below zero.
  async decrement(key) {
    try {
      const ref = this.ref(key);
      const now = this.now();
      await this.getDb().runTransaction(async (tx) => {
        const snap = await tx.get(ref);
        const d = snap.exists ? snap.data() : null;
        if (d && Number(d.resetAt) > now && Number(d.count) > 0) tx.set(ref, { ...d, count: Number(d.count) - 1 });
      });
    } catch (err) {
      this.noteFailure('decrement', err);
      await this.fallback.decrement(key);
    }
  }

  async resetKey(key) {
    try { await this.ref(key).delete(); } catch (err) { this.noteFailure('resetKey', err); }
    await this.fallback.resetKey(key);
  }

  async shutdown() { await this.fallback.shutdown?.(); }
}

module.exports = { FirestoreRateLimitStore };
