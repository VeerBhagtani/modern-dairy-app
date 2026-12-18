const jwt = require('jsonwebtoken');
const bcrypt = require('bcryptjs');
const { getSecret } = require('../services/secretManager');
const { db, admin, writeAuditLog } = require('../services/firestore');
const { sessions } = require('../services/adminSessions');

const ADMIN_TOKEN_TTL = '4h';
// Admin and customer tokens are signed with the same key, so each names its
// audience and each verifier insists on its own: a customer token can never
// be presented as an admin one, nor the reverse.
const ADMIN_AUDIENCE = 'md-admin';

async function signingKey() {
  const key = await getSecret('jwt-signing-key');
  if (!key) throw new Error('jwt-signing-key not configured in Secret Manager.');
  return key;
}

// Creates the server-side session first; the token carries only its random id.
async function issueAdminToken(adminId) {
  const key = await signingKey();
  const { sid } = await sessions().create(adminId);
  return jwt.sign({ sub: adminId, type: 'admin', sid }, key, { expiresIn: ADMIN_TOKEN_TTL, algorithm: 'HS256', audience: ADMIN_AUDIENCE });
}

// A bcrypt hash of a value nobody knows, used only to burn the same CPU time
// for a non-existent admin as for a real one. Without it this function
// returned immediately when the document was missing but spent ~100ms of
// bcrypt work when it existed — a clean timing oracle for "is this a real
// admin username?", which is the first half of a targeted brute-force.
const DUMMY_HASH = bcrypt.hashSync(require('crypto').randomBytes(32).toString('hex'), 10);

async function verifyAdminLogin(username, password) {
  if (typeof username !== 'string' || typeof password !== 'string') return null;
  // Firestore doc ids can't contain '/' and mustn't be '.'/'..'; reject
  // anything that isn't a plain id rather than building a path from it.
  if (!/^[A-Za-z0-9_.@-]{1,128}$/.test(username) || username === '.' || username === '..') {
    await bcrypt.compare(password, DUMMY_HASH);
    return null;
  }
  const doc = await db.collection('admins').doc(username).get();
  const data = doc.exists ? doc.data() : null;
  const hash = (data && typeof data.passwordHash === 'string') ? data.passwordHash : DUMMY_HASH;
  const ok = await bcrypt.compare(password, hash);
  if (!data || !ok || data.disabled === true) return null;
  // Return only what a caller needs. Spreading the whole document here meant
  // passwordHash travelled with the "admin" object; nothing echoes it today,
  // but a hash should never be one careless res.json() away from the wire.
  const { passwordHash, ...safe } = data;
  return { id: username, ...safe };
}

// The one Firebase uid that is the admin. Must stay identical to isAdmin() in
// backend/firestore.rules and ADMIN_UID in legal/admin/index.html — the admin
// website signs in with Firebase, and without this it would have to hold a
// SECOND set of credentials just to reach these endpoints. Same human, same
// identity, one login. Settable per-environment; the default is the uid the
// Firestore rules already trust.
const ADMIN_FIREBASE_UID = process.env.ADMIN_FIREBASE_UID || '63cH4Dduh4WS7okdV0s0DcJtD7q2';

// A Firebase ID token from the admin website. Verified by firebase-admin
// (signature, expiry, audience, issuer) WITH the revocation check, so a
// logout / "sign out everywhere" / password reset (all of which revoke the
// admin's Firebase refresh tokens) also rejects ID tokens already issued.
// The uid check is what gates this: anonymous customer sessions are valid
// Firebase identities on the same project too.
async function verifyFirebaseAdmin(token) {
  const decoded = await admin.auth().verifyIdToken(token, true);
  if (decoded.uid !== ADMIN_FIREBASE_UID) return null;
  return decoded.uid;
}

function audit(action, adminId, target, after) {
  return writeAuditLog({ adminId: adminId || 'unknown', action, target: target || null, after: after || null })
    .catch((e) => console.error('audit log write failed', action, e.message));
}

function requireAdmin() {
  return async (req, res, next) => {
    const header = req.headers.authorization || '';
    const token = header.startsWith('Bearer ') ? header.slice(7) : null;
    if (!token) return res.status(401).json({ success: false, message: 'Missing admin token' });

    // Path 1: this service's own admin JWT (POST /admin/login). A token that
    // verifies is decided here and never falls through to path 2.
    let payload = null;
    try {
      const key = await signingKey();
      payload = jwt.verify(token, key, { algorithms: ['HS256'], audience: ADMIN_AUDIENCE });
    } catch { /* not a live admin JWT of ours — try Firebase */ }
    if (payload) {
      if (payload.type !== 'admin') return res.status(403).json({ success: false, message: 'Not an admin token' });
      let verdict;
      try {
        verdict = await sessions().check(payload.sid, payload.sub);
        if (verdict.ok) {
          const a = await db.collection('admins').doc(payload.sub).get();
          if (!a.exists || a.data().disabled === true) verdict = { ok: false, reason: 'admin_removed' };
        }
      } catch (e) {
        // Fail closed: if the session store cannot be read, nobody is let in.
        console.error('admin session check failed', e.message);
        return res.status(503).json({ success: false, message: 'Could not check your session. Try again shortly.' });
      }
      if (!verdict.ok) {
        await audit('admin_session_rejected', payload.sub, payload.sid ? `session ${String(payload.sid).slice(0, 6)}…` : null, { reason: verdict.reason });
        return res.status(401).json({ success: false, message: 'Your session has ended. Please sign in again.' });
      }
      req.adminId = payload.sub;
      req.adminSession = { kind: 'jwt', sid: payload.sid };
      return next();
    }

    // Path 2: a Firebase ID token belonging to the admin uid.
    try {
      const uid = await verifyFirebaseAdmin(token);
      if (!uid) return res.status(403).json({ success: false, message: 'Not an admin account' });
      req.adminId = `firebase:${uid}`;
      req.adminSession = { kind: 'firebase', uid };
      return next();
    } catch {
      return res.status(401).json({ success: false, message: 'Invalid or expired admin token' });
    }
  };
}

// Ends the caller's own session (POST /admin/logout).
async function logoutCurrent(req) {
  if (req.adminSession?.kind === 'jwt') {
    await sessions().revoke(req.adminSession.sid, req.adminId);
  } else if (req.adminSession?.kind === 'firebase') {
    // Firebase has no single-session revoke: this ends every Firebase admin
    // session, which is the safe direction to err in.
    await admin.auth().revokeRefreshTokens(req.adminSession.uid);
  }
  await audit('admin_logout', req.adminId, req.adminSession?.kind || null);
}

// Ends every session of the calling admin (suspected compromise).
async function revokeAllForCurrent(req, reason) {
  if (req.adminSession?.kind === 'jwt') {
    await sessions().revokeAllFor(req.adminId, reason);
  } else {
    // The Firebase admin is the website login; there is one, so "all of
    // mine" is every Firebase admin session plus every backend admin JWT.
    await sessions().revokeAllAdmins(reason);
    await admin.auth().revokeRefreshTokens(ADMIN_FIREBASE_UID);
  }
  await audit('admin_sessions_revoked_all', req.adminId, null, { reason: reason || null });
}

// After an admin password reset: every admin session of every kind ends.
async function revokeEveryAdminSession(reason, by) {
  await sessions().revokeAllAdmins(reason);
  await admin.auth().revokeRefreshTokens(ADMIN_FIREBASE_UID);
  await audit('admin_sessions_revoked_all', by || 'system', null, { reason: reason || null });
}

module.exports = {
  issueAdminToken, verifyAdminLogin, requireAdmin,
  logoutCurrent, revokeAllForCurrent, revokeEveryAdminSession,
  ADMIN_FIREBASE_UID, ADMIN_AUDIENCE,
};
