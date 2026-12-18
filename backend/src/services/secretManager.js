const { SecretManagerServiceClient } = require('@google-cloud/secret-manager');

const client = new SecretManagerServiceClient();
const PROJECT_ID = process.env.GCP_PROJECT_ID;

// Known integration keys the admin panel can configure. The value here is the
// Secret Manager secret ID — must be [a-zA-Z0-9-_]+.
//
// Everything in this map can be OVERWRITTEN through POST /admin/secrets, so
// it must not hold anything a stolen admin session could use to outlast a
// password reset or take over customer accounts. Deliberately absent, and
// read by raw secret id instead (owner-only, via gcloud):
//   - jwt-signing-key: whoever knows it can mint admin and customer tokens
//     forever. It used to be listed here, so an admin session could plant a
//     key of its own choosing and keep access after the password was changed.
//   - twilio-*: the customer OTP account. Whoever controls it can read every
//     sign-in code (same reason as the Message Central and recovery secrets).
//   - otp-*, admin-recovery-phones: see messageCentralClient / adminRecovery.
const KNOWN_SECRETS = {
  gofrugal: 'gofrugal-api-key',
  gst_api_key: 'gst-api-key',
  gst_api_secret: 'gst-api-secret',
  razorpay: 'razorpay-key-secret',
  razorpay_key_id: 'razorpay-key-id',
  whatsapp: 'whatsapp-access-token',
  whatsapp_phone_number_id: 'whatsapp-phone-number-id',
  uber: 'uber-direct-client-secret',
  uber_client_id: 'uber-direct-client-id',
  uber_customer_id: 'uber-direct-customer-id',
  gofrugal_outlet_id: 'gofrugal-outlet-id',
  gofrugal_company_id: 'gofrugal-company-id',
};

const cache = new Map(); // secretId -> { value, fetchedAt }
const CACHE_TTL_MS = 5 * 60 * 1000;

async function getSecret(alias) {
  const secretId = KNOWN_SECRETS[alias] || alias;
  const cached = cache.get(secretId);
  if (cached && Date.now() - cached.fetchedAt < CACHE_TTL_MS) return cached.value;

  const name = `projects/${PROJECT_ID}/secrets/${secretId}/versions/latest`;
  try {
    const [version] = await client.accessSecretVersion({ name });
    const value = version.payload.data.toString('utf8');
    cache.set(secretId, { value, fetchedAt: Date.now() });
    return value;
  } catch (err) {
    if (err.code === 5 /* NOT_FOUND */) return null; // not configured yet — caller must handle
    throw err;
  }
}

async function setSecret(alias, value) {
  const secretId = KNOWN_SECRETS[alias] || alias;
  const parent = `projects/${PROJECT_ID}`;
  const secretName = `${parent}/secrets/${secretId}`;

  try {
    await client.getSecret({ name: secretName });
  } catch (err) {
    if (err.code !== 5) throw err;
    await client.createSecret({
      parent,
      secretId,
      secret: { replication: { automatic: {} } },
    });
  }

  await client.addSecretVersion({
    parent: secretName,
    payload: { data: Buffer.from(value, 'utf8') },
  });
  cache.delete(secretId);
}

async function secretStatus() {
  const aliases = Object.keys(KNOWN_SECRETS);
  const out = {};
  for (const alias of aliases) {
    const val = await getSecret(alias);
    out[alias] = val ? 'configured' : 'missing';
  }
  return out;
}

module.exports = { getSecret, setSecret, secretStatus, KNOWN_SECRETS };
