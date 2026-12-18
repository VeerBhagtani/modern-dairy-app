// Backend integration tests for R1 (customer phone auth), R11 (admin session
// revocation) and R12 (shared rate limits), against the Firebase Auth and
// Firestore EMULATORS with the real firebase-admin SDK — real ID-token
// verification, real revocation checks, real Firestore transactions.
// Nothing touches the live project: the project id has the "demo-" prefix.
// Only Secret Manager (a test signing key) and the GST provider are stood in.
//
// Run:  npm run test:emulators
import { createRequire } from 'module';
import { fileURLToPath } from 'url';
import path from 'path';
import { randomBytes } from 'crypto';
// Fixture passwords for emulator-only users, fresh every run, so no fixed
// password is ever committed (and the secret scanner stays strict).
const OWNER_PW = randomBytes(18).toString('base64url');
const OPS_PW = randomBytes(18).toString('base64url');
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(path.join(ROOT, 'backend') + '/');

const PROJECT = process.env.GCLOUD_PROJECT || 'demo-modern-dairy';
const AUTH = process.env.FIREBASE_AUTH_EMULATOR_HOST;
if (!AUTH || !process.env.FIRESTORE_EMULATOR_HOST) {
  console.error('Run under: firebase emulators:exec --only firestore,auth (npm run test:emulators)');
  process.exit(1);
}
if (!PROJECT.startsWith('demo-')) { console.error('Refusing to run against a non-demo project'); process.exit(1); }
process.env.GCP_PROJECT_ID = PROJECT;
process.env.NODE_ENV = 'test';
process.env.RATE_LIMIT_STORE = 'firestore';

let pass = 0, fail = 0;
const ok = (c, m) => { c ? pass++ : fail++; console.log((c ? '  PASS  ' : '  FAIL  ') + m); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------- Auth emulator helpers (the same REST calls the web SDK makes) ----------
const IDT = `http://${AUTH}/identitytoolkit.googleapis.com/v1`;
async function idt(pathname, body) {
  const r = await fetch(`${IDT}/${pathname}?key=fake-api-key`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const j = await r.json();
  if (!r.ok) throw new Error(`${pathname}: ${JSON.stringify(j).slice(0, 200)}`);
  return j;
}
// Full phone sign-in: send code, read it from the emulator, confirm it.
async function phoneSignIn(phone10) {
  const { sessionInfo } = await idt('accounts:sendVerificationCode', { phoneNumber: `+91${phone10}`, recaptchaToken: 'emulator' });
  const codes = await (await fetch(`http://${AUTH}/emulator/v1/projects/${PROJECT}/verificationCodes`)).json();
  const entry = codes.verificationCodes.filter((c) => c.sessionInfo === sessionInfo).pop();
  const res = await idt('accounts:signInWithPhoneNumber', { sessionInfo, code: entry.code });
  return { idToken: res.idToken, uid: res.localId };
}
const anonSignIn = async () => (await idt('accounts:signUp', { returnSecureToken: true })).idToken;
const emailSignIn = async (email, password) => idt('accounts:signUp', { email, password, returnSecureToken: true });
// Same claims as a real token, but already expired. (Emulator tokens are unsigned.)
function expiredCopy(idToken) {
  const [h, p] = idToken.split('.');
  const claims = JSON.parse(Buffer.from(p, 'base64url').toString());
  const past = Math.floor(Date.now() / 1000) - 7200;
  claims.iat = past; claims.auth_time = past; claims.exp = past + 3600;
  return `${h}.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.`;
}

// ---------- stand-ins: signing key + GST provider only ----------
const JWT_KEY = 'emulator-test-signing-key-not-real';
function stub(rel, exports) {
  const file = require.resolve(rel);
  require.cache[file] = { id: file, filename: file, loaded: true, exports };
}
stub('./src/services/secretManager', { getSecret: async (id) => (id === 'jwt-signing-key' ? JWT_KEY : null), setSecret: async () => {}, secretStatus: async () => ({}), KNOWN_SECRETS: {} });
stub('./src/services/gstClient', { verifyGSTIN: async (g) => ({ gstin: g, legalName: 'Test Foods', tradeName: 'Test Foods', status: 'Active' }) });

// The Firebase admin (website login) for this run: a real emulator user.
const fbAdmin = await emailSignIn('owner@example.test', OWNER_PW);
process.env.ADMIN_FIREBASE_UID = fbAdmin.localId;

const { db, admin } = require('./src/services/firestore');
const express = require('express');
const jwt = require('jsonwebtoken');
const bcrypt = require('bcryptjs');
const { buildLimiters } = require('./src/middleware/rateLimit');
const adminAuth = require('./src/middleware/adminAuth');

const app = express();
app.set('trust proxy', 1);
app.use(express.json());
app.use('/auth', require('./src/routes/auth'));
app.use('/orders', require('./src/routes/orders'));
app.use('/admin', require('./src/routes/admin'));
const server = app.listen(0);
const BASE = `http://127.0.0.1:${server.address().port}`;
async function call(base, p, body, token, method) {
  const headers = { 'Content-Type': 'application/json' };
  if (token) headers.Authorization = `Bearer ${token}`;
  const res = await fetch(base + p, { method: method || (body !== undefined ? 'POST' : 'GET'), headers, body: body !== undefined ? JSON.stringify(body) : undefined });
  const text = await res.text();
  let json = {}; try { json = JSON.parse(text); } catch { /* not JSON */ }
  return { status: res.status, json, text };
}
const api = (p, body, token) => call(BASE, p, body, token);
async function clearColl(name) {
  const s = await db.collection(name).get();
  await Promise.all(s.docs.map((d) => d.ref.delete()));
}
// Each block starts with fresh counters so earlier blocks don't trip limits.
const resetLimits = () => clearColl('rate_limits');
const customersWithPhone = async (p) => (await db.collection('customers').where('phone', '==', p).get()).docs;
const auditActions = async () => (await db.collection('admin_audit_log').get()).docs.map((d) => d.data().action);

try {
  // ═══════════════════════════ R1 — customer phone auth ═══════════════════
  console.log('— R1: Firebase phone sign-in, verified server-side');
  await resetLimits();
  const asha = await phoneSignIn('9822200001');
  let r = await api('/auth/firebase', { idToken: asha.idToken, name: 'Asha' });
  ok(r.status === 200 && r.json.data?.created === true && r.json.data.user.phone === '9822200001',
    'valid phone token: account created for the number Firebase verified');
  const ashaId = r.json.data?.user?.id;
  const ashaAccess = r.json.data?.accessToken;
  r = await api('/auth/firebase', { idToken: asha.idToken });
  ok(r.status === 200 && r.json.data?.user.id === ashaId && r.json.data.created === false, 'signing in again reaches the same account');
  const idx = await db.collection('customer_phones').doc('9822200001').get();
  ok(idx.exists && idx.data().customerId === ashaId, 'phone index links the number to the account');
  const rec = (await db.collection('customers').doc(ashaId).get()).data();
  ok(rec.firebaseUid === asha.uid, 'the account records the Firebase identity');

  r = await api('/auth/firebase', { idToken: 'x'.repeat(40) });
  ok(r.status === 401 && r.json.code === 'invalid', 'invalid token rejected');
  r = await api('/auth/firebase', { idToken: asha.idToken.slice(0, -1) + (asha.idToken.endsWith('.') ? 'x' : '') + 'zz' });
  ok(r.status === 401, 'tampered token rejected');
  r = await api('/auth/firebase', { idToken: expiredCopy(asha.idToken) });
  ok(r.status === 401 && r.json.code === 'expired', 'expired token rejected');

  await resetLimits();
  const ravi = await phoneSignIn('9822200002');
  await sleep(1100); // revocation compares whole seconds
  await admin.auth().revokeRefreshTokens(ravi.uid);
  r = await api('/auth/firebase', { idToken: ravi.idToken });
  ok(r.status === 401 && r.json.code === 'revoked', 'revoked token rejected (checkRevoked)');
  ok((await customersWithPhone('9822200002')).length === 0, '…and no account was created for it');

  const mona = await phoneSignIn('9822200003');
  await admin.auth().updateUser(mona.uid, { disabled: true });
  r = await api('/auth/firebase', { idToken: mona.idToken });
  ok(r.status === 401 && r.json.code === 'disabled', 'disabled Firebase user rejected');

  await resetLimits();
  r = await api('/auth/firebase', { idToken: asha.idToken, phone: '9822200999' });
  ok(r.status === 403 && r.json.code === 'phone_mismatch', 'phone-number mismatch refused');
  ok((await customersWithPhone('9822200999')).length === 0, '…and nothing is created for the claimed number');
  r = await api('/auth/firebase', { idToken: asha.idToken, phone: '9822200001' });
  ok(r.status === 200 && r.json.data.user.id === ashaId, 'sending the matching number is fine');
  ok((await auditActions()).includes('phone_mismatch'), 'the mismatch attempt is audit-logged');

  r = await api('/auth/firebase', { idToken: await anonSignIn() });
  ok(r.status === 401 && r.json.code === 'not_phone', 'an anonymous Firebase session is not proof of a phone');
  r = await api('/auth/firebase', { idToken: (await emailSignIn('someone@example.test', 'Pass-word-1')).idToken });
  ok(r.status === 401 && r.json.code === 'not_phone', 'an email/password session is not proof of a phone');

  console.log('— R1: unauthorized account access');
  await resetLimits();
  const bina = await phoneSignIn('9822200004');
  r = await api('/auth/firebase', { idToken: bina.idToken });
  const binaId = r.json.data.user.id, binaAccess = r.json.data.accessToken;
  await db.collection('orders').doc('bina-order').set({ customerId: binaId, orderNo: 'MDB1', total: 100, placedAt: new Date() });
  r = await api('/orders/bina-order', undefined, ashaAccess);
  ok(r.status === 404, "a customer cannot read another customer's order");
  r = await api('/orders/bina-order', undefined, binaAccess);
  ok(r.status === 200 && r.json.data?.orderNo === 'MDB1', 'the owner can');
  r = await api('/orders', undefined, ashaAccess);
  ok(r.status === 200 && !r.json.data.some((o) => o.id === 'bina-order'), "another customer's orders never appear in my list");
  r = await api('/orders', undefined, asha.idToken);
  ok(r.status === 401, 'a raw Firebase token is not a backend access token');
  r = await api('/admin/config', undefined, ashaAccess);
  ok(r.status === 401 || r.status === 403, 'a customer token cannot reach the admin API');

  console.log('— R1: simultaneous first sign-ins');
  await resetLimits();
  const dev = await phoneSignIn('9822200005');
  const burst = await Promise.all(Array.from({ length: 5 }, () => api('/auth/firebase', { idToken: dev.idToken, name: 'Dev' })));
  const ids = new Set(burst.map((x) => x.json.data?.user?.id));
  ok(burst.every((x) => x.status === 200), 'five simultaneous first sign-ins all succeed');
  ok(ids.size === 1, 'they all land on one account');
  ok((await customersWithPhone('9822200005')).length === 1, 'exactly one customer record exists for the number');
  ok(burst.filter((x) => x.json.data?.created).length === 1, 'exactly one of them created it');

  console.log('— R1: existing customers keep their records');
  await resetLimits();
  await db.collection('customers').doc('legacy-1').set({ name: 'Old Hotel', phone: '9822200006', customerType: 'b2b', gstin: '27AAPFU0939F1ZV', balance: 0 });
  await db.collection('orders').doc('legacy-order').set({ customerId: 'legacy-1', orderNo: 'MDL1', total: 500, placedAt: new Date() });
  const old = await phoneSignIn('9822200006');
  r = await api('/auth/firebase', { idToken: old.idToken, mode: 'b2c' });
  ok(r.status === 200 && r.json.data.user.id === 'legacy-1' && r.json.data.created === false, 'a pre-existing customer is linked, not duplicated');
  ok(r.json.data.user.customerType === 'b2b', 'their account type is kept (a b2c sign-in does not downgrade it)');
  r = await api('/orders/legacy-order', undefined, r.json.data.accessToken);
  ok(r.status === 200, 'their order history is still theirs');
  ok((await db.collection('customer_phones').doc('9822200006').get()).data()?.customerId === 'legacy-1', 'and the phone index now points at the old record');

  console.log('— R1: demo-mode isolation');
  await resetLimits();
  const demo = await phoneSignIn('9000000000');
  r = await api('/auth/firebase', { idToken: demo.idToken });
  ok(r.status === 200 && r.json.data.user.phone === '9000000000' && ![ashaId, binaId, 'legacy-1'].includes(r.json.data.user.id),
    'the demo/test number gets only its own, separate account');
  r = await api('/auth/firebase', { idToken: demo.idToken, phone: '9822200001' });
  ok(r.status === 403, 'the demo number cannot sign in as a real customer');
  const authSrc = require('fs').readFileSync(path.join(ROOT, 'backend/src/routes/auth.js'), 'utf8');
  ok(!/0000|TEST_OTP|bypass/i.test(authSrc.replace(/\/\/.*$|\/\*[\s\S]*?\*\//gm, '')), 'the server has no demo code or bypass of its own');

  // ═══════════════════════════ R11 — admin sessions ════════════════════════
  console.log('— R11: admin sessions');
  await resetLimits();
  await db.collection('admins').doc('ops1').set({ name: 'Ops', passwordHash: bcrypt.hashSync(OPS_PW, 10) });
  const login = async () => (await api('/admin/login', { username: 'ops1', password: OPS_PW })).json.data?.token;
  const t1 = await login();
  r = await api('/admin/config', undefined, t1);
  ok(r.status === 200, 'normal admin sign-in works');
  ok(jwt.decode(t1).aud === 'md-admin' && typeof jwt.decode(t1).sid === 'string', 'admin token names its audience and carries only a session id');
  const sess = (await db.collection('admin_sessions').doc(jwt.decode(t1).sid).get()).data();
  ok(sess && sess.adminId === 'ops1' && !('token' in sess) && !('passwordHash' in sess), 'the session stores no token or password');
  r = await api('/admin/login', { username: 'ops1', password: 'wrong-password' });
  ok(r.status === 401, 'wrong password refused');

  r = await api('/admin/logout', {}, t1);
  ok(r.status === 200, 'admin logout');
  r = await api('/admin/config', undefined, t1);
  ok(r.status === 401, 'the logged-out token is rejected at once');
  r = await call(BASE, '/admin/products/r11probe', { name: 'Hacked' }, t1, 'PUT');
  ok(r.status === 401, 'a revoked token cannot write either');
  ok(!(await db.collection('products').doc('r11probe').get()).exists, '…and nothing was written');

  const t2 = await login();
  r = await api('/admin/config', undefined, t2);
  ok(r.status === 200, 'signing in again gives a working new session');
  r = await api('/admin/config', undefined, t1);
  ok(r.status === 401, 'the old revoked token does not come back to life');

  await resetLimits();
  const t3 = await login();
  r = await api('/admin/sessions/revoke-all', {}, t3);
  ok(r.status === 200, '"sign out everywhere"');
  ok((await api('/admin/config', undefined, t2)).status === 401 && (await api('/admin/config', undefined, t3)).status === 401,
    'every session of that admin is rejected afterwards');
  await sleep(5);
  const t4 = await login();
  ok((await api('/admin/config', undefined, t4)).status === 200, 'a fresh sign-in after it works');

  await adminAuth.revokeEveryAdminSession('admin_password_reset', 'test');
  ok((await api('/admin/config', undefined, t4)).status === 401, 'password reset ends every backend admin session');
  await sleep(5);
  await resetLimits();
  const t5 = await login();
  ok((await api('/admin/config', undefined, t5)).status === 200, 'signing in after the reset works');

  const sid5 = jwt.decode(t5).sid;
  await db.collection('admin_sessions').doc(sid5).update({ expiresAt: Date.now() - 1000 });
  ok((await api('/admin/config', undefined, t5)).status === 401, 'an expired session is rejected');
  const t6 = await login();
  const expiredJwt = jwt.sign({ sub: 'ops1', type: 'admin', sid: jwt.decode(t6).sid, exp: Math.floor(Date.now() / 1000) - 10 }, JWT_KEY, { algorithm: 'HS256', audience: 'md-admin' });
  ok((await api('/admin/config', undefined, expiredJwt)).status === 401, 'an expired admin JWT is rejected');
  const noSession = jwt.sign({ sub: 'ops1', type: 'admin', sid: 'made-up-session-id-123456' }, JWT_KEY, { algorithm: 'HS256', audience: 'md-admin', expiresIn: '1h' });
  ok((await api('/admin/config', undefined, noSession)).status === 401, 'a validly signed token with no server session is rejected');
  const custAud = jwt.sign({ sub: 'ops1', type: 'admin', sid: jwt.decode(t6).sid }, JWT_KEY, { algorithm: 'HS256', audience: 'md-customer', expiresIn: '1h' });
  ok((await api('/admin/config', undefined, custAud)).status === 401, 'a token minted for the customer audience is not an admin token');
  ok((await api('/orders', undefined, t6)).status === 401, 'an admin token is not a customer token');
  await db.collection('admins').doc('ops1').update({ disabled: true });
  ok((await api('/admin/config', undefined, t6)).status === 401, 'disabling the admin ends their live sessions');

  console.log('— R11: Firebase (website) admin');
  await resetLimits();
  const ownerTok = (await idt('accounts:signInWithPassword', { email: 'owner@example.test', password: OWNER_PW, returnSecureToken: true })).idToken;
  ok((await api('/admin/config', undefined, ownerTok)).status === 200, 'the website admin reaches the API with a Firebase token');
  await sleep(1100);
  r = await api('/admin/logout', {}, ownerTok);
  ok(r.status === 200, 'website admin logout');
  ok((await api('/admin/config', undefined, ownerTok)).status === 401, 'that Firebase token is rejected after logout (revocation checked)');
  const acts = await auditActions();
  ok(['admin_login', 'admin_login_failed', 'admin_logout', 'admin_sessions_revoked_all', 'admin_session_rejected'].every((a) => acts.includes(a)),
    'sign-in, failed sign-in, logout, mass sign-out and rejected sessions are all audit-logged');

  // ═══════════════════════════ R12 — shared rate limits ════════════════════
  console.log('— R12: counters shared across instances');
  await resetLimits();
  const instance = (getDb) => {
    const L = buildLimiters({ getDb, mode: 'firestore', logger: { error() {}, warn() {} } });
    const a = express();
    a.set('trust proxy', 1);
    a.use(express.json());
    a.post('/login', L.authLimiter, (req, res) => res.json({ ok: true }));
    a.post('/otp', L.otpPhoneLimiter, (req, res) => res.json({ ok: true }));
    const s = a.listen(0);
    return { base: `http://127.0.0.1:${s.address().port}`, close: () => s.close() };
  };
  const A = instance(() => db), B = instance(() => db);
  const hit = (inst, p = '/login', body = {}) => call(inst.base, p, body).then((x) => x.status);
  const seq = [];
  for (const inst of [A, B, A, B, A, B]) seq.push(await hit(inst));
  ok(seq.slice(0, 5).every((s) => s === 200) && seq[5] === 429,
    `5 allowed in total across two instances, the 6th refused (got ${seq.join(',')})`);
  ok((await hit(A)) === 429 && (await hit(B)) === 429, 'both instances keep refusing for the rest of the window');
  const docs = (await db.collection('rate_limits').get()).docs.map((d) => d.data());
  ok(docs.length > 0 && docs.every((d) => !JSON.stringify(d).includes('127.0.0.1')), 'counters are keyed by a hash, no IP stored');

  await resetLimits();
  const par = await Promise.all([A, B, A, B, A, B, A, B].map((i) => hit(i)));
  ok(par.filter((s) => s === 200).length === 5, `under concurrency still exactly 5 allowed (got ${par.filter((s) => s === 200).length})`);

  await resetLimits();
  const otp = [];
  for (const inst of [A, B, A, B, A, B]) otp.push(await hit(inst, '/otp', { phone: '9822200010' }));
  ok(otp[5] === 429, 'per-phone OTP limit is shared too');
  ok((await hit(A, '/otp', { phone: '9822200011' })) === 200, 'another phone number is unaffected');

  // A spoofed X-Forwarded-For does not buy a fresh budget: with trust proxy
  // = 1 only the hop our own front end appends counts.
  await resetLimits();
  const spoof = [];
  for (let i = 0; i < 6; i++) {
    const res = await fetch(`${A.base}/login`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': `10.0.0.${i}, 127.0.0.1` }, body: '{}' });
    spoof.push(res.status);
  }
  ok(spoof[5] === 429, 'a client-written X-Forwarded-For cannot reset its own limit');

  console.log('— R12: shared store outage');
  const down = instance(() => { throw Object.assign(new Error('UNAVAILABLE'), { code: 14 }); });
  const outage = [];
  for (let i = 0; i < 6; i++) outage.push(await hit(down));
  ok(outage.slice(0, 5).every((s) => s === 200) && outage[5] === 429, 'store down: limiting continues on the instance (not disabled, not blocking everyone)');
  A.close(); B.close(); down.close();
} catch (e) {
  fail++;
  console.error('  FAIL  unexpected error:', e);
} finally {
  server.close();
}

console.log('\nBACKEND AUTH (emulator): ' + pass + ' passed, ' + fail + ' failed');
process.exit(fail ? 1 : 0);
