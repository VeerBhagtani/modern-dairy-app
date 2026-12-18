# Android release builds — signing and updates

Customer builds come **only** from the GitHub Actions workflow
**"Build Signed Release (APK + AAB)"** (`.github/workflows/build-release.yml`).
The "Build Android APK (debug — testing only)" workflow is for testing: it is
signed with the **public** debug key in `android/app/keystores/debug.keystore`,
so anyone can sign a look-alike that installs over it. Never hand it to
customers.

## Why this matters

Android lets an app be updated only by an APK signed with the **same key**.
Whoever holds the key can ship an "update" that replaces the app and reads
everything it stores. With the debug key, that is anyone on the internet. With
a private release key, it is only Modern Dairy.

## One-time setup (owner)

1. **Create the release key**, on a trusted computer with a JDK
   (do this once, ever):
   ```
   keytool -genkeypair -v -keystore modern-dairy-release.jks -alias moderndairy \
     -keyalg RSA -keysize 4096 -validity 10000 \
     -dname "CN=Modern Dairy, O=Modern Dairy, L=Pune, C=IN"
   ```
   Use a long random store password and key password.
   (If a `modern-dairy-release.jks` was already made earlier — the old workflow
   mentioned one — and it has **never** signed anything customers installed,
   you may reuse it; otherwise keep using whichever key customers already have.)

2. **Back it up — losing it means no more updates, ever.** Keep two offline
   copies (e.g. an encrypted USB drive and a password manager attachment),
   with the passwords stored separately. Never email it, never commit it
   (`.gitignore` blocks `*.jks`/`*.keystore`, and `scripts/check-release-config.js`
   fails the build if one is tracked).

3. **Add the secrets** in GitHub → Settings → Environments → **New environment
   `android-release`** (add yourself as a required reviewer so every release
   needs your click), then add environment secrets:
   | Secret | Value |
   |---|---|
   | `ANDROID_KEYSTORE_BASE64` | `base64 -w0 modern-dairy-release.jks` (macOS: `base64 -i …`; Windows PowerShell: `[Convert]::ToBase64String([IO.File]::ReadAllBytes("modern-dairy-release.jks"))`) |
   | `ANDROID_KEYSTORE_PASSWORD` | store password |
   | `ANDROID_KEY_ALIAS` | `moderndairy` |
   | `ANDROID_KEY_PASSWORD` | key password |

4. **Pin the certificate.** Print its fingerprint:
   ```
   keytool -list -v -keystore modern-dairy-release.jks -alias moderndairy | grep SHA256
   ```
   and save it (with or without colons) as the repository **variable**
   `ANDROID_RELEASE_CERT_SHA256` (Settings → Secrets and variables → Actions →
   Variables). From then on a build signed by any other key fails instead of
   producing an APK that phones would reject as an update.

## Making a release (every update)

1. GitHub → Actions → **Build Signed Release (APK + AAB)** → Run workflow,
   on `master`.
2. `version_name`: what customers see, e.g. `5.20.0`.
   `version_code`: a whole number **higher than every earlier release**
   (suggestion: `MAJOR*10000 + MINOR*100 + PATCH`, so 5.20.0 → `52000`).
3. Approve the `android-release` environment when asked.
4. The workflow refuses to run without all four secrets, checks the
   production configuration (no WebView debugging, no dev server, no cleartext,
   no backups, one exported component, no committed keys), builds, then
   verifies with `scripts/verify-android-release.sh`: v2/v3 signature, **not**
   a debug certificate, matches the pinned fingerprint, AAB signed by the same
   key, not debuggable, cleartext off, no sensitive permissions beyond the
   ones the app needs.
5. Download the artifact `modern-dairy-release-<version>`: `.apk` (direct
   install), `.aab` (Play Store), `SHA256SUMS`, `release-verification.txt`.
6. Distribute the `.apk` (e.g. as a GitHub Release asset you create by hand —
   the workflow publishes nothing).

Same key + higher `version_code` = phones accept it as an update and keep
their data.

## Switching phones from the debug build (one time)

Phones today run APKs signed with the public debug key. A release-signed APK
has a different signature, so Android will **not** install it over the debug
build: each phone must **uninstall the old app, then install the release
APK** once. Uninstalling clears what the app keeps on the phone (sign-in,
cart, the locally stored account and order list).

To keep that painless:
- Do it once, at a planned time, and tell customers in a broadcast first.
- Ideally roll out phone verification first (see `CUSTOMER_PHONE_AUTH.md`):
  orders placed after verifying carry the verified number, so after
  reinstalling and verifying again the customer still reaches them; their
  profile is also kept by the office in the Account Center.
- After the switch, **stop publishing `-debug` APKs** entirely.

(Android 9+ supports key *rotation* — `apksigner rotate` with a signing
lineage — which would let the release key take over without a reinstall on
those phones. It was not adopted: phones older than Android 9 would still
trust the public debug key, and the lineage would keep that key trusted for
rollback unless configured precisely. A clean one-time reinstall closes the
risk fully.)

## Play Store

When the Play Console account is approved, upload the `.aab`. Use **Play App
Signing**: Google keeps the app-signing key, and the key above becomes your
**upload key** (keep it just as safe; it can be reset through Google if lost).
