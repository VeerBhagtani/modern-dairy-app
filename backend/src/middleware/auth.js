const jwt = require('jsonwebtoken');
const { getSecret } = require('../services/secretManager');

const ACCESS_TTL = '15m';
// Customer tokens name their audience; admin tokens use 'md-admin' (see
// adminAuth.js). Same signing key, so each verifier insists on its own.
const CUSTOMER_AUDIENCE = 'md-customer';
const REFRESH_TTL = '30d';

async function signingKey() {
  const key = await getSecret('jwt-signing-key');
  if (!key) throw new Error('jwt-signing-key not configured in Secret Manager — run the deploy setup step that generates it.');
  return key;
}

async function issueTokens(user) {
  const key = await signingKey();
  const accessToken = jwt.sign({ sub: user.id, type: 'access' }, key, { expiresIn: ACCESS_TTL, algorithm: 'HS256', audience: CUSTOMER_AUDIENCE });
  // `v` ties the refresh token to the account's tokenVersion, so logging out
  // (which bumps the version) cancels it; see /auth/refresh and /auth/logout.
  const v = Number.isInteger(user.tokenVersion) && user.tokenVersion >= 0 ? user.tokenVersion : 0;
  const refreshToken = jwt.sign({ sub: user.id, type: 'refresh', v }, key, { expiresIn: REFRESH_TTL, algorithm: 'HS256', audience: CUSTOMER_AUDIENCE });
  return { accessToken, refreshToken };
}

async function verifyToken(token, expectedType) {
  const key = await signingKey();
  // Pin the accepted algorithm explicitly — never trust the algorithm named
  // in the token's own header (classic JWT "alg confusion" mitigation).
  const payload = jwt.verify(token, key, { algorithms: ['HS256'], audience: CUSTOMER_AUDIENCE });
  if (payload.type !== expectedType) throw new Error('wrong token type');
  return payload;
}

// Attaches req.userId. Customer-facing routes only — not for /admin/*.
function requireAuth() {
  return async (req, res, next) => {
    try {
      const header = req.headers.authorization || '';
      const token = header.startsWith('Bearer ') ? header.slice(7) : null;
      if (!token) return res.status(401).json({ success: false, message: 'Missing access token' });
      const payload = await verifyToken(token, 'access');
      req.userId = payload.sub;
      next();
    } catch (e) {
      res.status(401).json({ success: false, message: 'Invalid or expired access token' });
    }
  };
}

module.exports = { issueTokens, verifyToken, requireAuth, CUSTOMER_AUDIENCE };
