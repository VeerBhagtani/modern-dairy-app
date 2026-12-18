// Twilio Verify API v2 (https://www.twilio.com/docs/verify/api) — chosen as the
// SMS/OTP provider since none was specified. Swap this file if a different
// provider (MSG91, Gupshup, etc.) is preferred; the send/check contract below
// is what auth.js routes depend on, so keep sendOTP/checkOTP's signatures.
const { getSecret } = require('./secretManager');

const BASE_URL = 'https://verify.twilio.com/v2';

async function creds() {
  // Raw secret ids, NOT KNOWN_SECRETS aliases: whoever controls this account
  // can read every customer sign-in code, so the admin API must not be able
  // to swap it. Set them with `gcloud secrets` (project owner only).
  const accountSid = await getSecret('twilio-account-sid');
  const authToken = await getSecret('twilio-auth-token');
  const serviceSid = await getSecret('twilio-verify-service-sid');
  if (!accountSid || !authToken || !serviceSid) {
    const err = new Error('SMS/OTP provider is not configured yet.');
    err.code = 'NOT_CONFIGURED';
    throw err;
  }
  return { accountSid, authToken, serviceSid };
}

function basicAuth(sid, token) {
  return 'Basic ' + Buffer.from(`${sid}:${token}`).toString('base64');
}

async function sendOTP(phoneE164) {
  const { accountSid, authToken, serviceSid } = await creds();
  const res = await fetch(`${BASE_URL}/Services/${serviceSid}/Verifications`, {
    // A provider that never answers must not hold the request open forever.
    signal: AbortSignal.timeout(15000),
    method: 'POST',
    headers: {
      Authorization: basicAuth(accountSid, authToken),
      'Content-Type': 'application/x-www-form-urlencoded',
    },
    body: new URLSearchParams({ To: phoneE164, Channel: 'sms' }),
  });
  if (!res.ok) {
    const body = await res.text().catch(() => '');
    const err = new Error(`SMS send failed (${res.status}): ${body.slice(0, 300)}`);
    err.code = 'PROVIDER_ERROR';
    throw err;
  }
  return res.json();
}

async function checkOTP(phoneE164, code) {
  const { accountSid, authToken, serviceSid } = await creds();
  const res = await fetch(`${BASE_URL}/Services/${serviceSid}/VerificationCheck`, {
    // A provider that never answers must not hold the request open forever.
    signal: AbortSignal.timeout(15000),
    method: 'POST',
    headers: {
      Authorization: basicAuth(accountSid, authToken),
      'Content-Type': 'application/x-www-form-urlencoded',
    },
    body: new URLSearchParams({ To: phoneE164, Code: code }),
  });
  if (!res.ok) return false;
  const data = await res.json();
  return data.status === 'approved';
}

module.exports = { sendOTP, checkOTP };
