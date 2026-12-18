#!/usr/bin/env node
/* Production-configuration gate for Android release builds. Run by the
   "Build Signed Release" workflow before anything is built, and by
   tests/android-release.test.mjs. Exits 1 with every problem listed.

   It checks the things that would make a release build unsafe to hand to
   customers even if it were correctly signed: WebView debugging, a
   development server URL (live reload), cleartext HTTP, app backups, extra
   exported components, and a signing keystore sitting in the repo. */
'use strict';
const fs = require('fs');
const path = require('path');
const { execSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const read = (f) => fs.readFileSync(path.join(ROOT, f), 'utf8');
const problems = [];
const need = (cond, msg) => { if (!cond) problems.push(msg); };

// Capacitor config
const cap = JSON.parse(read('capacitor.config.json'));
need(cap.android && cap.android.webContentsDebuggingEnabled === false, 'capacitor.config.json: android.webContentsDebuggingEnabled must be false');
need(cap.android && cap.android.allowMixedContent === false, 'capacitor.config.json: android.allowMixedContent must be false');
need(!cap.server || !cap.server.url, 'capacitor.config.json: server.url (a development/live-reload server) must not be set');
need(!cap.server || cap.server.cleartext !== true, 'capacitor.config.json: server.cleartext must not be true');
need(!cap.server || !cap.server.androidScheme || cap.server.androidScheme === 'https', 'capacitor.config.json: androidScheme must be https');

// Runtime config shipped in the app
const cfg = read('www/config.js');
need(!/https?:\/\/(localhost|127\.0\.0\.1|10\.0\.2\.2|192\.168\.)/i.test(cfg), 'www/config.js points at a development host');
need(!/['"]http:\/\//i.test(cfg), 'www/config.js uses a plain-http URL');

// Manifest
const man = read('android/app/src/main/AndroidManifest.xml').replace(/<!--[\s\S]*?-->/g, '');
need(/android:allowBackup="false"/.test(man), 'AndroidManifest: allowBackup must be false');
need(/android:usesCleartextTraffic="false"/.test(man), 'AndroidManifest: usesCleartextTraffic must be false');
need(!/android:debuggable="true"/.test(man), 'AndroidManifest: must not set debuggable="true"');
const exported = (man.match(/android:exported="true"/g) || []).length;
need(exported === 1, `AndroidManifest: exactly one exported component (the launcher) expected, found ${exported}`);

// Gradle release build type
const gradle = read('android/app/build.gradle');
const release = (gradle.match(/buildTypes\s*\{[\s\S]*?release\s*\{([\s\S]*?)\n\s{8}\}/) || [])[1] || '';
need(/debuggable\s+false/.test(release), 'build.gradle: release build type must set debuggable false');
need(!/signingConfig\s+signingConfigs\.debug/.test(release), 'build.gradle: release must never be signed with the debug config');
need(/REQUIRE_RELEASE_SIGNING/.test(gradle), 'build.gradle: release builds must be able to require signing');

// No signing material committed (the debug keystore is public by design).
let tracked = [];
try { tracked = execSync('git ls-files', { cwd: ROOT, encoding: 'utf8' }).split('\n'); } catch (_) { /* not a git checkout */ }
const keyFiles = tracked.filter((f) => /\.(jks|keystore|p12|pfx|pem|key)$/i.test(f) && f !== 'android/app/keystores/debug.keystore');
need(keyFiles.length === 0, `signing material is committed: ${keyFiles.join(', ')}`);

if (problems.length) {
  console.error('Release configuration problems:\n  - ' + problems.join('\n  - '));
  process.exit(1);
}
console.log('OK: release configuration is production-safe.');
