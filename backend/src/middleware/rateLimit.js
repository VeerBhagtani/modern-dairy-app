const rateLimit = require('express-rate-limit');
const { FirestoreRateLimitStore } = require('../services/sharedRateLimitStore');

/* ── Every limit in one place ─────────────────────────────────────────────
   `shared: true` limiters count in Firestore (services/sharedRateLimitStore),
   so the limit holds across every Cloud Run instance. These guard sign-in,
   OTP, admin and money/stock-touching writes.

   The general limiter is the one exception: it runs on every request, and a
   shared counter would cost a Firestore write per request. It is a coarse
   per-instance backstop against floods, not an auth control; cap the
   instance count (Cloud Run --max-instances) to bound it.

   Keys never come from client-supplied identity headers: IPs are req.ip,
   which Express derives with `trust proxy` = 1 (only the address Google's
   front end appended is believed, never an X-Forwarded-For the client
   wrote), and user/admin ids come from verified tokens. */
const FIFTEEN_MIN = 15 * 60 * 1000;
const LIMITS = Object.freeze({
  auth:         { windowMs: FIFTEEN_MIN, limit: 5,   shared: true,  message: 'Too many attempts. Please wait 15 minutes and try again.' },
  otpPhone:     { windowMs: FIFTEEN_MIN, limit: 5,   shared: true,  message: 'Too many attempts for this phone number. Please wait 15 minutes and try again.' },
  adminLogin:   { windowMs: FIFTEEN_MIN, limit: 5,   shared: true,  message: 'Too many sign-in attempts. Please wait 15 minutes and try again.' },
  adminApi:     { windowMs: FIFTEEN_MIN, limit: 600, shared: true,  message: 'Too many requests. Please slow down and try again shortly.' },
  write:        { windowMs: FIFTEEN_MIN, limit: 30,  shared: true,  message: 'Too many requests. Please slow down and try again shortly.' },
  recoverySend: { windowMs: 60 * 60 * 1000, limit: 5, shared: true, message: 'Too many codes have been requested. Please wait an hour and try again.' },
  general:      { windowMs: FIFTEEN_MIN, limit: 300, shared: false, message: 'Too many requests. Please try again shortly.' },
});

// 'firestore' (default) or 'memory'. 'memory' exists for local development
// without Firestore credentials and is refused in production, so a missing
// variable can never quietly turn shared limiting off where it matters.
function storeMode() {
  const mode = (process.env.RATE_LIMIT_STORE || 'firestore').toLowerCase();
  if (mode === 'memory' && process.env.NODE_ENV === 'production') {
    throw new Error('RATE_LIMIT_STORE=memory is not allowed in production: limits would be per instance.');
  }
  if (mode !== 'memory' && mode !== 'firestore') throw new Error(`Unknown RATE_LIMIT_STORE "${mode}"`);
  return mode;
}

const defaultGetDb = () => require('../services/firestore').db;

/**
 * Build the limiters. Production uses the module-level set exported below;
 * tests call this twice with one database to stand in for two instances.
 * @param {{ getDb?: () => object, mode?: 'firestore'|'memory', logger?: object }} [opts]
 */
function buildLimiters({ getDb = defaultGetDb, mode = storeMode(), logger = console } = {}) {
  const make = (name, extra = {}) => {
    const cfg = LIMITS[name];
    return rateLimit({
      windowMs: cfg.windowMs,
      limit: cfg.limit,
      standardHeaders: true,
      legacyHeaders: false,
      // The store copes with its own outages (see sharedRateLimitStore.js);
      // an error that still escapes must not wave the request through.
      passOnStoreError: false,
      store: cfg.shared && mode === 'firestore' ? new FirestoreRateLimitStore({ getDb, name, logger }) : undefined,
      handler: (req, res) => res.status(429).json({ success: false, message: cfg.message }),
      ...extra,
    });
  };

  return {
    // 5 per 15 min per IP on every auth-sensitive route.
    authLimiter: make('auth'),
    // The same budget per target phone number, so an SMS-bombing run against
    // one victim cannot be spread across many source IPs.
    otpPhoneLimiter: make('otpPhone', {
      keyGenerator: (req) => String(req.body?.phone || '').replace(/\D/g, '').slice(-10) || req.ip,
      skip: (req) => !req.body?.phone,
    }),
    // Per IP + attempted username: one IP is capped even across usernames,
    // and many IPs cannot pool guesses against one username.
    adminLoginLimiter: make('adminLogin', {
      keyGenerator: (req) => `${req.ip}:${String(req.body?.username || '').toLowerCase().slice(0, 100)}`,
    }),
    // Authenticated admin API, keyed by the verified admin id.
    adminApiLimiter: make('adminApi', { keyGenerator: (req) => req.adminId || req.ip }),
    // Authenticated writes, keyed by the verified user/admin id.
    writeLimiter: make('write', { keyGenerator: (req) => req.userId || req.adminId || req.ip }),
    // Admin recovery texts: one budget for the whole service, since the two
    // target phones are fixed and a per-IP limit would let many machines ring them.
    recoverySendLimiter: make('recoverySend', { keyGenerator: () => 'admin-recovery' }),
    generalLimiter: make('general'),
  };
}

const MODE = storeMode();
if (process.env.NODE_ENV !== 'test') {
  console.log(`[rate-limit] sensitive limits use the ${MODE === 'firestore' ? 'shared Firestore' : 'IN-MEMORY (per instance)'} store`);
}
const limiters = buildLimiters({ mode: MODE });

module.exports = { ...limiters, buildLimiters, LIMITS };
