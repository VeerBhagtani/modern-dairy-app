const router = require('express').Router();
const { v4: uuid } = require('uuid');
const { col, FieldValue } = require('../services/firestore');
const { issueTokens, verifyToken, requireAuth } = require('../middleware/auth');
const { authLimiter, otpPhoneLimiter } = require('../middleware/rateLimit');
const { isValidPhone, isValidOtp, isValidGstin, isBoundedString, isOptionalBoundedString } = require('../middleware/validate');
const gst = require('../services/gstClient');
const sms = require('../services/smsClient');

function toE164(phone) {
  const digits = String(phone).replace(/\D/g, '').slice(-10);
  return `+91${digits}`;
}

// What a provider failure may say to the caller. Provider errors carry up to
// 300 characters of the provider's own response body (account ids, internal
// codes, sometimes the phone number); that is for the server log, never the
// client. Only our own fixed messages pass through.
function providerFailure(res, e, fallback) {
  if (e && e.code === 'NOT_CONFIGURED') {
    return res.status(503).json({ success: false, message: 'This service is not available right now. Please try again later.' });
  }
  console.error('provider error:', (e && e.code) || '', (e && e.message) || e);
  return res.status(e && e.code === 'INVALID_GSTIN' ? 400 : 502).json({ success: false, message: fallback });
}

// Every auth-sensitive route gets both limiters: 5/15min per IP, and (where
// the body carries a phone number) an additional 5/15min per phone number so
// an attacker can't spread an SMS-bombing attack against one victim across
// many source IPs.
router.use(authLimiter, otpPhoneLimiter);

// POST /auth/b2b/verify-gstin { gstin, companyName }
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

// POST /auth/b2b/register { gstin, companyName, name, phone, gstData }
// Registration only stages the profile; the account is created on OTP verify.
router.post('/b2b/register', async (req, res) => {
  const { gstin, name, phone } = req.body || {};
  if (!isValidGstin(gstin)) return res.status(400).json({ success: false, message: 'A valid GSTIN is required' });
  if (!isValidPhone(phone)) return res.status(400).json({ success: false, message: 'A valid 10-digit mobile number is required' });
  if (!isBoundedString(name, { min: 1, max: 100 })) return res.status(400).json({ success: false, message: 'A valid name is required' });
  try {
    await sms.sendOTP(toE164(phone));
    res.json({ success: true });
  } catch (e) {
    providerFailure(res, e, 'Could not send the code. Please try again.');
  }
});

// POST /auth/b2b/send-otp { phone }  and  POST /auth/b2c/send-otp { phone, name }
router.post('/:mode(b2b|b2c)/send-otp', async (req, res) => {
  const { phone, name } = req.body || {};
  if (!isValidPhone(phone)) return res.status(400).json({ success: false, message: 'A valid 10-digit mobile number is required' });
  if (!isOptionalBoundedString(name, { max: 100 })) return res.status(400).json({ success: false, message: 'name is too long' });
  try {
    await sms.sendOTP(toE164(phone));
    res.json({ success: true });
  } catch (e) {
    providerFailure(res, e, 'Could not send the code. Please try again.');
  }
});

// POST /auth/:mode/verify-otp { phone, otp, name, company, gstin }
router.post('/:mode(b2b|b2c)/verify-otp', async (req, res) => {
  const { mode } = req.params;
  const { phone, otp, name, company, gstin } = req.body || {};
  if (!isValidPhone(phone)) return res.status(400).json({ success: false, message: 'A valid 10-digit mobile number is required' });
  if (!isValidOtp(otp)) return res.status(400).json({ success: false, message: 'Incorrect or expired code.' }); // same message as a wrong code — no format oracle
  if (!isOptionalBoundedString(name, { max: 100 })) return res.status(400).json({ success: false, message: 'name is too long' });
  if (mode === 'b2b') {
    if (!isOptionalBoundedString(company, { max: 200 })) return res.status(400).json({ success: false, message: 'company is too long' });
    if (gstin !== undefined && gstin !== null && !isValidGstin(gstin)) return res.status(400).json({ success: false, message: 'gstin is not valid' });
  }

  let ok;
  try {
    ok = await sms.checkOTP(toE164(phone), otp);
  } catch (e) {
    return providerFailure(res, e, 'Could not check the code. Please try again.');
  }
  if (!ok) return res.status(400).json({ success: false, message: 'Incorrect or expired code.' });

  // Find existing customer by phone, else create.
  const existingSnap = await col.customers().where('phone', '==', phone).limit(1).get();
  let userDoc, userData;
  if (!existingSnap.empty) {
    userDoc = existingSnap.docs[0];
    userData = userDoc.data();
  } else {
    // customerType decides the price tier (b2b = wholesale, see
    // services/pricing.js), so it must not be the caller's choice. Posting to
    // /auth/b2b/verify-otp with no GSTIN, or someone else's, used to create a
    // wholesale account. A business account now needs a GSTIN this server has
    // just verified as active with the GST provider; the result is stored so
    // the office can see what was checked.
    let gstCheck = null;
    if (mode === 'b2b') {
      if (!gstin) return res.status(400).json({ success: false, message: 'A business account needs a verified GSTIN.' });
      try {
        gstCheck = await gst.verifyGSTIN(String(gstin).toUpperCase());
      } catch (e) {
        if (e.code === 'NOT_CONFIGURED') return res.status(503).json({ success: false, message: 'GST verification is not available right now. Please try again later.' });
        return res.status(400).json({ success: false, message: 'That GSTIN could not be verified.' });
      }
      if (!gstCheck || !/^active$/i.test(String(gstCheck.status || ''))) {
        return res.status(400).json({ success: false, message: 'That GSTIN is not active, so a business account cannot be opened with it.' });
      }
    }
    const id = uuid();
    userData = {
      name: name || 'Customer',
      phone,
      customerType: mode,
      company: mode === 'b2b' ? (company || gstCheck.tradeName || null) : null,
      gstin: mode === 'b2b' ? gstCheck.gstin || String(gstin).toUpperCase() : null,
      gstVerified: mode === 'b2b'
        ? { legalName: gstCheck.legalName || '', status: gstCheck.status, at: FieldValue.serverTimestamp() }
        : null,
      balance: 0,
      tokenVersion: 0,
      createdAt: FieldValue.serverTimestamp(),
    };
    await col.customers().doc(id).set(userData);
    userDoc = { id };
  }

  const user = {
    id: userDoc.id,
    name: userData.name,
    phone: userData.phone,
    customerType: userData.customerType,
    company: userData.company || null,
    gstin: userData.gstin || null,
  };
  const tokens = await issueTokens({ id: userDoc.id, tokenVersion: tokenVersionOf(userData) });
  res.json({ success: true, data: { user, ...tokens } });
});

function tokenVersionOf(data) {
  const v = Number(data && data.tokenVersion);
  return Number.isInteger(v) && v >= 0 ? v : 0;
}

// POST /auth/refresh { refreshToken }
// A refresh token is honoured only while its version matches the account's
// tokenVersion. Before this, a refresh token was good for its full 30 days
// with no way to cancel it: a stolen phone or leaked token could not be
// signed out. /auth/logout bumps the version, which kills every refresh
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
