'use strict';
/* Server-side admin sessions for this service's own admin JWTs.

   A signed JWT alone cannot be taken back before it expires (4 h). So each
   admin sign-in also creates admin_sessions/<sid>, the JWT carries only that
   random sid, and every protected request re-checks the session here:

     - logout             -> that session gets revokedAt
     - "sign out everywhere" (suspected compromise) -> admin_security/admin_<adminId>.notBefore = now
     - admin password reset -> admin_security/_global.notBefore = now (every admin)

   Revocation only moves forward. revokedAt is never cleared, notBefore only
   ever increases (max of old and new), and a missing session document counts
   as revoked, so nothing a later write or a TTL cleanup does can bring an old
   token back. Neither the token nor any password is stored: a session holds
   the admin id and timestamps only.

   These collections are server-only: Firestore rules deny every client,
   including the admin website, so a stolen browser session cannot un-revoke
   anything. */
const crypto = require('crypto');

const SESSION_TTL_MS = 4 * 60 * 60 * 1000; // matches the JWT lifetime
// Per-admin records are prefixed so no username can collide with the global one.
const GLOBAL = '_global';
const perAdmin = (adminId) => `admin_${adminId}`;

function makeSessions({ db, now = () => Date.now() }) {
  const sessions = () => db.collection('admin_sessions');
  const security = (id) => db.collection('admin_security').doc(id);

  async function create(adminId) {
    const sid = crypto.randomBytes(24).toString('base64url');
    const createdAt = now();
    await sessions().doc(sid).set({
      adminId, createdAt, expiresAt: createdAt + SESSION_TTL_MS, revokedAt: null,
      // For the Firestore TTL policy on expireAt (cleanup only).
      expireAt: new Date(createdAt + SESSION_TTL_MS + 24 * 60 * 60 * 1000),
    });
    return { sid, createdAt, expiresAt: createdAt + SESSION_TTL_MS };
  }

  // -> { ok: true } or { ok: false, reason }
  async function check(sid, adminId) {
    if (typeof sid !== 'string' || !/^[A-Za-z0-9_-]{20,64}$/.test(sid)) return { ok: false, reason: 'no_session' };
    const [s, g, a] = await Promise.all([sessions().doc(sid).get(), security(GLOBAL).get(), security(perAdmin(adminId)).get()]);
    if (!s.exists) return { ok: false, reason: 'no_session' };
    const d = s.data();
    if (d.adminId !== adminId) return { ok: false, reason: 'wrong_admin' };
    if (d.revokedAt) return { ok: false, reason: 'revoked' };
    if (!(Number(d.expiresAt) > now())) return { ok: false, reason: 'expired' };
    const notBefore = Math.max(Number(g.exists && g.data().notBefore) || 0, Number(a.exists && a.data().notBefore) || 0);
    if (!(Number(d.createdAt) > notBefore)) return { ok: false, reason: 'revoked_all' };
    return { ok: true };
  }

  async function revoke(sid, by) {
    const ref = sessions().doc(sid);
    return db.runTransaction(async (tx) => {
      const s = await tx.get(ref);
      if (!s.exists || s.data().revokedAt) return false;
      tx.set(ref, { ...s.data(), revokedAt: now(), revokedBy: by || null });
      return true;
    });
  }

  async function bumpNotBefore(id, reason) {
    const ref = security(id);
    const at = now();
    await db.runTransaction(async (tx) => {
      const s = await tx.get(ref);
      const old = Number(s.exists && s.data().notBefore) || 0;
      tx.set(ref, { notBefore: Math.max(old, at), reason: reason || null, at });
    });
    return at;
  }

  return {
    create, check, revoke,
    revokeAllFor: (adminId, reason) => bumpNotBefore(perAdmin(adminId), reason),
    revokeAllAdmins: (reason) => bumpNotBefore(GLOBAL, reason),
  };
}

let defaultSessions = null;
function sessions() {
  if (!defaultSessions) defaultSessions = makeSessions({ db: require('./firestore').db });
  return defaultSessions;
}

module.exports = { makeSessions, sessions, SESSION_TTL_MS };
