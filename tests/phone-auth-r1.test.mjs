// R1 — the app's side of Firebase phone verification. The real otpSend /
// otpVerify / buildOrderDoc source is cut out of www/index.html and run with
// a fake Firebase, so what is tested is exactly what ships.
// (Rules: tests/firestore-rules.emulator.mjs. Backend: tests/backend-auth.emulator.mjs.)
import { fileURLToPath } from 'url';
import path from 'path';
import fs from 'fs';
import vm from 'vm';
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const html = fs.readFileSync(path.join(ROOT, 'www/index.html'), 'utf8');

let pass = 0, fail = 0;
const ok = (c, m) => { c ? pass++ : fail++; console.log((c ? '  PASS  ' : '  FAIL  ') + m); };
const slice = (from, to) => {
  const a = html.indexOf(from), b = html.indexOf(to, a);
  if (a < 0 || b < 0) throw new Error(`could not find ${from}`);
  return html.slice(a, b);
};

// ── otpSend / otpVerify, Firebase mode vs legacy mode ───────────────────
const otpSrc = slice('let OTP_VIA_FIREBASE = false;', 'function otpRetry(');
const timingSrc = slice('function timingSafeEqual(a, b){', '\n}\n') + '\n}\n';

function makeApp({ firebaseOn }) {
  const calls = { firebaseSend: [], firebaseConfirm: [], provider: [] };
  const ctx = {
    console, Promise, String, Number, Object, Error, Math,
    APPCFG: {}, TEST_PHONE: '9000000000', TEST_OTP: '0000',
    OTP_TEST_BYPASS_ALLOWED: true, OTP_TESTING_MODE: false, OTP_HAS_CREDENTIAL: true,
    OTP_CUSTOMER_ID: 'cid', OTP_VERIFICATION_ID: null, OTP_LENGTH: 4,
    throttleCheck: () => null, throttleFail: () => {}, throttleReset: () => {},
    otpApi: async (p, params) => { calls.provider.push([p, params]); return { data: { verificationId: 'vid-1' } }; },
    window: {
      mdPhoneAuth: {
        enabled: async () => firebaseOn,
        send: async (phone) => { calls.firebaseSend.push(phone); },
        // The fake Firebase accepts code 123456 for whatever number was sent.
        confirm: async (code) => {
          calls.firebaseConfirm.push(code);
          if (code !== '123456') throw Object.assign(new Error('bad'), { code: 'auth/invalid-verification-code' });
          return '+91' + calls.firebaseSend[calls.firebaseSend.length - 1];
        },
      },
    },
  };
  vm.createContext(ctx);
  vm.runInContext(timingSrc + otpSrc + '\n;globalThis.__state = () => ({ via: OTP_VIA_FIREBASE, vid: OTP_VERIFICATION_ID, len: OTP_LENGTH });', ctx);
  return { ctx, calls, state: () => ctx.__state() };
}

{
  const fb = makeApp({ firebaseOn: true });
  await fb.ctx.otpSend('919000000000');
  ok(fb.calls.firebaseSend[0] === '9000000000' && fb.calls.provider.length === 0, 'Firebase mode: the code is sent by Firebase, not the old provider');
  ok(fb.state().vid !== 'test', 'Firebase mode: the demo number does NOT get the local test shortcut');
  ok(fb.state().len === 6, 'Firebase mode: 6-digit codes');
  ok(fb.ctx.otpBypassShown('9000000000') === false, 'Firebase mode: no "the code is 0000" hint');
  let err = null;
  try { await fb.ctx.otpVerify('0000'); } catch (e) { err = e; }
  ok(err && fb.calls.firebaseConfirm[0] === '0000', 'Firebase mode: "0000" is checked by Firebase, and refused');
  await fb.ctx.otpVerify('123456').then(() => ok(true, 'Firebase mode: the right code passes'), () => ok(false, 'Firebase mode: the right code passes'));

  // Firebase verified a different number than the one being signed in.
  const mix = makeApp({ firebaseOn: true });
  await mix.ctx.otpSend('919876543210');
  mix.ctx.window.mdPhoneAuth.confirm = async () => '+919999999999';
  err = null;
  try { await mix.ctx.otpVerify('123456'); } catch (e) { err = e; }
  ok(!!err, 'a code verified for another number is refused');

  const legacy = makeApp({ firebaseOn: false });
  await legacy.ctx.otpSend('919000000000');
  ok(legacy.state().vid === 'test' && legacy.calls.firebaseSend.length === 0, 'switch off: older behaviour unchanged (demo shortcut for the test number only)');
  ok(legacy.state().len === 4, 'switch off: 4-digit codes as before');
  await legacy.ctx.otpSend('919876543210');
  ok(legacy.state().vid === 'vid-1' && legacy.calls.provider.length === 1, 'switch off: a real number still goes to the SMS provider');
}

// ── Orders carry only this session's own verified number ─────────────────
{
  const src = slice('const asE164 =', 'async function identityFor(')
    + slice('function buildOrderDoc(order, user) {', '// Plain Firestore REST fallback');
  const ctx = {};
  vm.createContext(ctx);
  vm.runInContext(src + ';globalThis.b = buildOrderDoc;', ctx);
  const order = { orderNo: 'MD1', items: [], subtotal: 1, gst: 0, delivery: 0, total: 1, payment: 'cod', customerType: 'b2c', phone: '9876543210' };
  ok(ctx.b(order, { uid: 'u1', phoneNumber: '+919876543210' }).verifiedPhone === '+919876543210', 'verified session: order carries verifiedPhone');
  ok(!('verifiedPhone' in ctx.b(order, { uid: 'u1', phoneNumber: '+919999999999' })), 'verified as another number: no verifiedPhone claimed');
  ok(!('verifiedPhone' in ctx.b(order, { uid: 'u1', phoneNumber: null })), 'anonymous session: no verifiedPhone');
  ok(ctx.b(order, { uid: 'u1' }).createdByUid === 'u1', 'owner uid still recorded');
}

// ── Wiring that must not regress ─────────────────────────────────────────
{
  const mirror = slice('window.mirrorOrderToFirestore = async function', 'window.listenToOrderStatus');
  ok(/identityFor\(order\.phone\)/.test(mirror), 'orders are written under an identity that matches the order phone');
  ok(/window\.createDriverRequest = async function\(req\) \{\s*const user = await identityFor\(req\.phone\)/.test(html), 'driver requests too');
  ok(/const user = await identityFor\(phone\);\s*const data = \{ phone, type/.test(html), 'account sync too');
  ok(/linkWithPhoneNumber\(user, target, phoneVerifier\)/.test(html), 'an anonymous install is upgraded in place (keeps its uid and data)');
  const csp = html.match(/<meta http-equiv="Content-Security-Policy" content="([\s\S]*?)">/)[1];
  ok(/script-src[^;]*https:\/\/www\.google\.com/.test(csp) && /frame-src[^;]*https:\/\/www\.google\.com/.test(csp), 'CSP allows reCAPTCHA');
  ok(!/script-src[^;]*\*(\s|;)/.test(csp) && !/'unsafe-eval'/.test(csp), 'CSP stays without wildcards or unsafe-eval');
  ok(html.includes('id="md-recaptcha"'), 'reCAPTCHA container present');
}

console.log('\nPHONE AUTH (app, R1): ' + pass + ' passed, ' + fail + ' failed');
process.exit(fail ? 1 : 0);
