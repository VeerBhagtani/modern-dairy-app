// R3 (Android release signing) and R12 (shared rate limits) — checks that
// need no emulator and no Android SDK, so they run with the everyday suite.
// The real build + signature verification was run with the SDK (see the
// audit report); the emulator suite covers R12 against real Firestore.
import { createRequire } from 'module';
import { fileURLToPath } from 'url';
import path from 'path';
import fs from 'fs';
import os from 'os';
import { execFileSync } from 'child_process';
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(path.join(ROOT, 'backend') + '/');
const read = (f) => fs.readFileSync(path.join(ROOT, f), 'utf8');

let pass = 0, fail = 0;
const ok = (c, m) => { c ? pass++ : fail++; console.log((c ? '  PASS  ' : '  FAIL  ') + m); };

// ═════════════════════════════ R3 ═════════════════════════════
console.log('— R3: release configuration gate');
const runGate = (root) => {
  try { execFileSync(process.execPath, [path.join(root, 'scripts/check-release-config.js')], { cwd: root, stdio: 'pipe' }); return { ok: true, out: '' }; }
  catch (e) { return { ok: false, out: String(e.stderr) }; }
};
ok(runGate(ROOT).ok, 'this repository passes the production-configuration gate');

// The gate must catch each unsafe setting: run it on a scratch copy, broken one way at a time.
const FILES = ['scripts/check-release-config.js', 'capacitor.config.json', 'www/config.js', 'android/app/src/main/AndroidManifest.xml', 'android/app/build.gradle'];
function scratch(mutate) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'md-gate-'));
  for (const f of FILES) { fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true }); fs.copyFileSync(path.join(ROOT, f), path.join(dir, f)); }
  mutate((f, fn) => fs.writeFileSync(path.join(dir, f), fn(fs.readFileSync(path.join(dir, f), 'utf8'))));
  const r = runGate(dir);
  fs.rmSync(dir, { recursive: true, force: true });
  return r;
}
const cases = [
  ['WebView debugging on', (w) => w('capacitor.config.json', (s) => s.replace('"webContentsDebuggingEnabled": false', '"webContentsDebuggingEnabled": true'))],
  ['a live-reload dev server', (w) => w('capacitor.config.json', (s) => s.replace('"androidScheme": "https"', '"androidScheme": "https", "url": "http://192.168.1.5:8100"'))],
  ['cleartext allowed', (w) => w('android/app/src/main/AndroidManifest.xml', (s) => s.replace('android:usesCleartextTraffic="false"', 'android:usesCleartextTraffic="true"'))],
  ['backups on', (w) => w('android/app/src/main/AndroidManifest.xml', (s) => s.replace('android:allowBackup="false"', 'android:allowBackup="true"'))],
  ['an extra exported component', (w) => w('android/app/src/main/AndroidManifest.xml', (s) => s.replace('android:exported="false"', 'android:exported="true"'))],
  ['release signed with the debug key', (w) => w('android/app/build.gradle', (s) => s.replace("if (hasReleaseSigning) {\n                signingConfig signingConfigs.release", "signingConfig signingConfigs.debug\n            if (hasReleaseSigning) {\n                signingConfig signingConfigs.release").replace("if (hasReleaseSigning) {\r\n                signingConfig signingConfigs.release", "signingConfig signingConfigs.debug\r\n            if (hasReleaseSigning) {\r\n                signingConfig signingConfigs.release"))],
  ['release made debuggable', (w) => w('android/app/build.gradle', (s) => s.replace('debuggable false', 'debuggable true'))],
  ['app pointed at a dev API', (w) => w('www/config.js', (s) => s.replace("API_BASE: ''", "API_BASE: 'http://10.0.2.2:8080/api'"))],
];
for (const [name, m] of cases) {
  const r = scratch(m);
  ok(!r.ok, `the gate refuses: ${name}`);
}

console.log('— R3: build and workflow');
const gradle = read('android/app/build.gradle');
ok(/REQUIRE_RELEASE_SIGNING/.test(gradle) && /throw new GradleException\("Release signing is required/.test(gradle),
  'Gradle fails a required release build that lacks the signing configuration');
ok(/\.every \{ it != null && !it\.isEmpty\(\) \}/.test(gradle), 'all four signing values are needed, not just the keystore path');
ok(/versionCode appVersionCode/.test(gradle) && /appVersionCode <= 1/.test(gradle), 'release builds take a real, increasing versionCode');
const wf = read('.github/workflows/build-release.yml');
ok(/workflow_dispatch:/.test(wf) && !/\bpush:|pull_request/.test(wf), 'release workflow runs only when started by hand');
ok(/Release signing secrets missing/.test(wf), 'release workflow stops if any signing secret is missing');
ok(/REQUIRE_RELEASE_SIGNING: "true"/.test(wf), 'release workflow requires signing in Gradle');
ok(/RUNNER_TEMP\/release\.jks/.test(wf) && /umask 077/.test(wf) && /if: always\(\)\s*\n\s*run: rm -f "\$RUNNER_TEMP\/release\.jks"/.test(wf),
  'keystore is decoded outside the workspace, owner-only, and always deleted');
ok(/verify-android-release\.sh/.test(wf) && /EXPECTED_CERT_SHA256: \$\{\{ vars\.ANDROID_RELEASE_CERT_SHA256 \}\}/.test(wf),
  'every build is verified and checked against the pinned certificate');
ok(/check-release-config\.js/.test(wf) && /npm ci/.test(wf), 'configuration gate and locked dependency install run first');
ok(!/gh release|softprops|upload-release|firebase deploy/.test(wf), 'nothing is published or deployed automatically');
const verify = read('scripts/verify-android-release.sh');
ok(/CN=\(Android Debug/.test(verify) && /debuggable/.test(verify) && /usesCleartextTraffic/.test(verify) && /jarsigner -verify "\$AAB"/.test(verify) && /\^jar verified/.test(verify),
  'verification checks: not a debug certificate, not debuggable, no cleartext, AAB signed');
ok(/expected exactly one signer/.test(verify), 'verification refuses multi-signer APKs');
ok(!/\|\s*grep\s+-[A-Za-z]*q/.test(verify), 'no `… | grep -q` under pipefail (SIGPIPE could turn a failed check into a pass)');
ok(/fbd6f028d28cd5b3c44e972c18f73631d2bee9d132158aea24651c47f259c334/.test(verify), 'the public debug key committed to the repo is refused by fingerprint');
const gi = read('.gitignore');
ok(/^\*\.jks$/m.test(gi) && /^\*\.keystore$/m.test(gi), 'keystores are git-ignored');
ok(/DEBUG build for testing/.test(read('.github/workflows/build-apk.yml')), 'the debug workflow is labelled not-for-customers');

// ═════════════════════════════ R12 ═════════════════════════════
console.log('— R12: shared counters (in-memory Firestore stand-in, two instances)');
// A Firestore stand-in whose transactions really are serialised, like
// Firestore's, so concurrent increments cannot lose updates.
function fakeDb() {
  const store = new Map();
  let chain = Promise.resolve();
  const ref = (k) => ({ _k: k, async get() { return snap(k); }, async delete() { store.delete(k); } });
  const snap = (k) => ({ exists: store.has(k), data: () => ({ ...store.get(k) }) });
  return {
    store,
    collection: (c) => ({ doc: (id) => ref(`${c}/${id}`) }),
    runTransaction(fn) {
      const run = chain.then(async () => {
        const writes = [];
        const out = await fn({ get: async (r) => snap(r._k), set: (r, v) => writes.push([r._k, v]) });
        for (const [k, v] of writes) store.set(k, v);
        return out;
      });
      chain = run.catch(() => {});
      return run;
    },
  };
}
process.env.NODE_ENV = 'test';
const express = require('express');
const { buildLimiters, LIMITS } = require('./src/middleware/rateLimit');
const quiet = { error() {}, warn() {} };
function instance(getDb, mode = 'firestore') {
  const L = buildLimiters({ getDb, mode, logger: quiet });
  const app = express();
  app.use(express.json());
  app.post('/login', L.authLimiter, (req, res) => res.json({ ok: true }));
  app.post('/admin', (req, res, next) => { req.adminId = req.body.admin; next(); }, L.adminApiLimiter, (req, res) => res.json({ ok: true }));
  const s = app.listen(0);
  return { base: `http://127.0.0.1:${s.address().port}`, close: () => s.close() };
}
const hit = (i, p = '/login', body = {}) => fetch(i.base + p, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }).then((r) => r.status);

const db = fakeDb();
const A = instance(() => db), B = instance(() => db);
const seq = [];
for (const i of [A, B, A, B, A, B]) seq.push(await hit(i));
ok(seq.slice(0, 5).every((s) => s === 200) && seq[5] === 429, `two instances share one counter: 5 allowed, 6th refused (${seq.join(',')})`);
const db2 = fakeDb();
const C = instance(() => db2), D = instance(() => db2);
const par = await Promise.all([C, D, C, D, C, D, C, D, C, D].map((i) => hit(i)));
ok(par.filter((s) => s === 200).length === 5, `concurrent requests across instances: exactly 5 allowed (${par.filter((s) => s === 200).length})`);
ok([...db2.store.keys()].every((k) => /^rate_limits\/[0-9a-f]{64}$/.test(k)), 'counter documents are keyed by a SHA-256 hash (no IP/phone stored)');
const memA = instance(null, 'memory'), memB = instance(null, 'memory');
const mem = [];
for (const i of [memA, memB, memA, memB, memA, memB]) mem.push(await hit(i));
ok(mem.every((s) => s === 200), '(control) per-instance memory counters do NOT add up across instances — the problem R12 fixes');
const down = instance(() => { throw new Error('UNAVAILABLE'); });
const outage = [];
for (let i = 0; i < 6; i++) outage.push(await hit(down));
ok(outage.slice(0, 5).every((s) => s === 200) && outage[5] === 429, 'store outage: limiting continues on the instance, nobody is blocked outright');
const db3 = fakeDb();
const E = instance(() => db3), F = instance(() => db3);
const adm = [];
for (let i = 0; i < LIMITS.adminApi.limit + 1; i++) adm.push(await hit(i % 2 ? E : F, '/admin', { admin: 'ops1' }));
ok(adm[adm.length - 1] === 429 && (await hit(E, '/admin', { admin: 'ops2' })) === 200, 'admin API limit is shared per admin, and separate between admins');
for (const i of [A, B, C, D, memA, memB, down, E, F]) i.close();

console.log('— R12: configuration');
ok(['auth', 'otpPhone', 'adminLogin', 'adminApi', 'write', 'recoverySend'].every((k) => LIMITS[k].shared === true), 'login, OTP, admin and write limits are all shared');
ok(LIMITS.general.shared === false, 'only the general flood backstop is per instance (documented)');
const prev = process.env.NODE_ENV;
process.env.NODE_ENV = 'production'; process.env.RATE_LIMIT_STORE = 'memory';
let threw = false;
try { buildLimiters({ getDb: () => db }); } catch { threw = true; }
ok(threw, 'production refuses RATE_LIMIT_STORE=memory (shared limiting cannot be silently switched off)');
process.env.NODE_ENV = prev; delete process.env.RATE_LIMIT_STORE;
const rl = read('backend/src/middleware/rateLimit.js');
ok(!/x-forwarded-for|req\.headers\[/i.test(rl.replace(/\/\/.*$|\/\*[\s\S]*?\*\//gm, '')), 'limiter keys never read client-supplied identity headers');

console.log('\nRELEASE + LIMITS (R3, R12): ' + pass + ' passed, ' + fail + ' failed');
process.exit(fail ? 1 : 0);
