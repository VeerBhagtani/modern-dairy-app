const router = require('express').Router();
const { v4: uuid } = require('uuid');
const { col, db, admin, FieldValue, writeAuditLog } = require('../services/firestore');
const { issueTokens, verifyToken, requireAuth } = require('../middleware/auth');
const { authLimiter } = require('../middleware/rateLimit');
const { isValidGstin, isBoundedString, isOptionalBoundedString } = require('../middleware/validate');
const gst = require('../services/gstClient');

/* Customer sign-in is Firebase Phone Authentication.

   The phone number is proven by Firebase (SMS code, reCAPTCHA / app checks)
   and arrives here inside a Firebase ID token, which firebase-admin verifies:
   signature, issuer, audience, expiry and — with checkRevoked — revocation and
   disabled users. The phone number is read ONLY from that verified token;
   nothing the client says about its phone number is believed.

   The old routes (/b2b/register, /:mode/send-otp, /:mode/verify-otp) checked
   an OTP through this server's own Twilio account. They are gone: this
   backend has never been deployed, so no client was using them, and keeping
   a second sign-in path would keep a second thing to attack.

   Account linking. customer_phones/<10-digit phone> -> { customerId } is the
   one-per-phone index, written in the same transaction that creates or
   links the customer. Two first sign-ins for one number at the same moment
   both read "no index", both try to write it, and Firestore lets only one
   transaction commit; the other retries, finds the index and links to the
   same customer. Customer records created before the index existed are found
   by their phone field and linked on first sign-in, so no existing customer
   or order history is orphaned. */

router.use(authLimiter);

// What a provider failure may say to the caller. Provider errors carry up to
// 300 characters of the provider's own response body (account ids, internal
// codes); that is for the server log, never the client.
function providerFailure(res, e, fallback) {
  if (e && e.code === 'NOT_CONFIGURED') {
    return res.status(503).json({ success: false, message: 'This service is not available right now. Please try again later.' });
  }
  console.error('provider error:', (e && e.code) || '', (e && e.message) || e);
  return res.status(e && e.code === 'INVALID_GSTIN' ? 400 : 502).json({ success: false, message: fallback });
}

// POST /auth/b2b/verify-gstin { gstin, companyName } — lookup for the sign-up form.
router.post('/b2b/verify-gstin', async (req, res) => {
  const { gstin, companyName } = req.body || {};
  if (!isValidGstin(gstin)) return res.status(400).json({ success: false, message: 'A valid GSTIN is required' });
  if (!isOptionalBoundedString(companyName, { max: 200 })) return res.status(400).json({ success: false, message: 'companyName is too long' });
  try {
    const data = await gst.verifyGSTIN(gstin.toUpperCase());
    res.json({ success: true, data });
  } catch (e) {
    providerFailure(res, e, 'That GSTIN could not be verified.');
  }
});

const PHONE_FROM_TOKEN = /^\+91([6-9]\d{9})$/;
const FIREBASE_REJECT = {
  'auth/id-token-expired': 'expired',
  'auth/id-token-revoked': 'revoked',
  'auth/user-disabled': 'disabled',
};

// Verified phone identity from a Firebase ID token, or { error }.
async function phoneIdentity(idToken) {
  let decoded;
  try {
    decoded = await admin.auth().verifyIdToken(idToken, true);
  } catch (e) {
    return { error: FIREBASE_REJECT[e && e.code] || 'invalid' };
  }
  if (decoded.firebase?.sign_in_provider !== 'phone') return { error: 'not_phone' };
  const m = PHONE_FROM_TOKEN.exec(String(decoded.phone_number || ''));
  if (!m) return { error: 'not_phone' };
  return { uid: decoded.uid, phone: m[1] };
}

const REJECT_MESSAGE = {
  expired: 'Your verification has expired. Please verify your number again.',
  revoked: 'This sign-in was cancelled. Please verify your number again.',
  disabled: 'This account has been disabled. Please contact Modern Dairy.',
  not_phone: 'Please sign in by verifying your mobile number.',
  invalid: 'Sign-in could not be verified. Please try again.',
};

async function findCustomerId(tx, phone) {
  const idx = await tx.get(db.collection('customer_phones').doc(phone));
  if (idx.exists && idx.data().customerId) return { id: idx.data().customerId, indexed: true };
  const legacy = await tx.get(col.customers().where('phone', '==', phone).limit(1));
  if (!legacy.empty) return { id: legacy.docs[0].id, indexed: false };
  return null;
}

async function verifiedActiveGstin(gstin) {
  let check;
  try {
    check = await gst.verifyGSTIN(String(gstin).toUpperCase());
  } catch (e) {
    if (e.code === 'NOT_CONFIGURED') return { status: 503, message: 'GST verification is not available right now. Please try again later.' };
    return { status: 400, message: 'That GSTIN could not be verified.' };
  }
  if (!check || !/^active$/i.test(String(check.status || ''))) {
    return { status: 400, message: 'That GSTIN is not active, so a business account cannot be opened with it.' };
  }
  return { check };
}

function tokenVersionOf(data) {
  const v = Number(data && data.tokenVersion);
  return Number.isInteger(v) && v >= 0 ? v : 0;
}

// POST /auth/firebase { idToken, mode?: 'b2b'|'b2c', name?, company?, gstin? }
// Signs in (or creates) the customer whose phone the token proves.
router.post('/firebase', async (req, res) => {
  const { idToken, mode = 'b2c', name, company, gstin, phone: claimedPhone } = req.body || {};
  if (!isBoundedString(idToken, { min: 20, max: 4096 })) return res.status(400).json({ success: false, message: 'idToken is required' });
  if (mode !== 'b2b' && mode !== 'b2c') return res.status(400).json({ success: false, message: 'mode must be b2b or b2c' });
  if (!isOptionalBoundedString(name, { max: 100 })) return res.status(400).json({ success: false, message: 'name is too long' });
  if (!isOptionalBoundedString(company, { max: 200 })) return res.status(400).json({ success: false, message: 'company is too long' });
  if (gstin !== undefined && gstin !== null && !isValidGstin(gstin)) return res.status(400).json({ success: false, message: 'gstin is not valid' });

  const who = await phoneIdentity(idToken);
  if (who.error) return res.status(401).json({ success: false, code: who.error, message: REJECT_MESSAGE[who.error] });

  // The client never names the account. If it sends a number anyway and it
  // is not the verified one, that is either a bug or an impersonation
  // attempt: refuse rather than guess, and record it.
  if (claimedPhone !== undefined && claimedPhone !== null
      && String(claimedPhone).replace(/\D/g, '').slice(-10) !== who.phone) {
    await writeAuditLog({ adminId: 'customer-auth', action: 'phone_mismatch', target: `uid ${who.uid}` }).catch(() => {});
    return res.status(403).json({ success: false, code: 'phone_mismatch', message: 'That number does not match the number you verified.' });
  }

  // A new business account needs a GSTIN verified here (price tier = b2b).
  // The network call happens before the transaction; the transaction decides
  // whether the account is new.
  let gstCheck = null;
  const existingBefore = await db.runTransaction((tx) => findCustomerId(tx, who.phone));
  if (!existingBefore && mode === 'b2b') {
    if (!gstin) return res.status(400).json({ success: false, message: 'A business account needs a verified GSTIN.' });
    const g = await verifiedActiveGstin(gstin);
    if (g.status) return res.status(g.status).json({ success: false, message: g.message });
    gstCheck = g.check;
  }

  let result;
  try {
    result = await db.runTransaction(async (tx) => {
      const idxRef = db.collection('customer_phones').doc(who.phone);
      const found = await findCustomerId(tx, who.phone);
      if (found) {
        const ref = col.customers().doc(found.id);
        const snap = await tx.get(ref);
        if (!snap.exists) throw Object.assign(new Error('linked customer record is missing'), { httpStatus: 409 });
        const data = snap.data();
        if (!found.indexed) tx.set(idxRef, { customerId: found.id, linkedAt: FieldValue.serverTimestamp() });
        if (data.firebaseUid !== who.uid) tx.update(ref, { firebaseUid: who.uid, phoneVerifiedAt: FieldValue.serverTimestamp() });
        return { id: found.id, data, created: false, relinked: !!data.firebaseUid && data.firebaseUid !== who.uid };
      }
      if (mode === 'b2b' && !gstCheck) throw Object.assign(new Error('Please try again.'), { httpStatus: 409 });
      const id = uuid();
      const data = {
        name: name || 'Customer',
        phone: who.phone,
        firebaseUid: who.uid,
        phoneVerifiedAt: FieldValue.serverTimestamp(),
        customerType: mode,
        company: mode === 'b2b' ? (company || gstCheck.tradeName || null) : null,
        gstin: mode === 'b2b' ? (gstCheck.gstin || String(gstin).toUpperCase()) : null,
        gstVerified: mode === 'b2b' ? { legalName: gstCheck.legalName || '', status: gstCheck.status, at: FieldValue.serverTimestamp() } : null,
        balance: 0,
        tokenVersion: 0,
        createdAt: FieldValue.serverTimestamp(),
      };
      tx.set(col.customers().doc(id), data);
      tx.set(idxRef, { customerId: id, linkedAt: FieldValue.serverTimestamp() });
      return { id, data, created: true, relinked: false };
    });
  } catch (e) {
    if (e.httpStatus) return res.status(e.httpStatus).json({ success: false, message: e.message });
    console.error('customer sign-in failed', e.code || '', e.message);
    return res.status(500).json({ success: false, message: 'Could not sign you in. Please try again.' });
  }

  // A different Firebase uid for a known phone means the old Firebase user
  // was deleted and the number verified afresh. Firebase has already proved
  // the number, so the account follows it; the change is recorded.
  if (result.relinked) {
    await writeAuditLog({ adminId: 'customer-auth', action: 'customer_firebase_uid_changed', target: result.id }).catch(() => {});
  }

  const d = result.data;
  const user = {
    id: result.id, name: d.name, phone: d.phone, customerType: d.customerType,
    company: d.company || null, gstin: d.gstin || null,
  };
  const tokens = await issueTokens({ id: result.id, tokenVersion: tokenVersionOf(d) });
  res.json({ success: true, data: { user, created: result.created, ...tokens } });
});

// POST /auth/refresh { refreshToken }
// A refresh token is honoured only while its version matches the account's
// tokenVersion; /auth/logout bumps the version, which kills every refresh
// token issued so far (access tokens still expire within 15 minutes).
router.post('/refresh', async (req, res) => {
  const { refreshToken } = req.body || {};
  if (!isBoundedString(refreshToken, { min: 1, max: 2000 })) return res.status(400).json({ success: false, message: 'refreshToken is required' });
  try {
    const payload = await verifyToken(refreshToken, 'refresh');
    const doc = await col.customers().doc(payload.sub).get();
    if (!doc.exists) return res.status(401).json({ success: false, message: 'Account no longer exists' });
    const version = tokenVersionOf(doc.data());
    if ((payload.v ?? 0) !== version) return res.status(401).json({ success: false, message: 'Invalid or expired refresh token' });
    const tokens = await issueTokens({ id: doc.id, tokenVersion: version });
    res.json({ success: true, data: { accessToken: tokens.accessToken } });
  } catch (e) {
    res.status(401).json({ success: false, message: 'Invalid or expired refresh token' });
  }
});

// POST /auth/logout  (Authorization: Bearer <access token>)
// Signs the account out everywhere by invalidating every refresh token.
router.post('/logout', requireAuth(), async (req, res) => {
  try {
    await col.customers().doc(req.userId).update({ tokenVersion: FieldValue.increment(1) });
  } catch (e) {
    if (e.code !== 5 /* NOT_FOUND */) {
      console.error('logout failed', e.code || '', e.message);
      return res.status(500).json({ success: false, message: 'Could not sign out. Please try again.' });
    }
  }
  res.json({ success: true });
});

module.exports = router;
