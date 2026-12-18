#!/usr/bin/env bash
# Verifies a release build before it can be distributed. Fails (exit 1) if:
#   - the APK signature does not verify, or uses no v2/v3 scheme;
#   - it is signed with an Android DEBUG certificate;
#   - EXPECTED_CERT_SHA256 is set and the signing certificate differs from it
#     (stops a swapped keystore secret from silently changing the app's
#     signing identity — phones would then refuse the update);
#   - the AAB is unsigned or signed by a different certificate than the APK;
#   - the app is debuggable, allows cleartext HTTP, or requests a permission
#     on the denylist below.
#
# Usage: scripts/verify-android-release.sh <app-release.apk> [app-release.aab]
# Env:   ANDROID_HOME (or ANDROID_SDK_ROOT), optional EXPECTED_CERT_SHA256.
set -euo pipefail

APK="${1:?usage: verify-android-release.sh <apk> [aab]}"
AAB="${2:-}"
SDK="${ANDROID_HOME:-${ANDROID_SDK_ROOT:-}}"
[ -n "$SDK" ] || { echo "::error::ANDROID_HOME is not set"; exit 1; }
BT="$(ls -d "$SDK"/build-tools/* | sort -V | tail -1)"
APKSIGNER=(java -jar "$BT/lib/apksigner.jar")
AAPT2="$BT/aapt2"; [ -x "$AAPT2" ] || AAPT2="$BT/aapt2.exe"

fail() { echo "::error::$*"; exit 1; }
norm() { tr -d ':[:space:]' | tr '[:upper:]' '[:lower:]'; }

[ -f "$APK" ] || fail "APK not found: $APK"

echo "== APK signature"
sig="$("${APKSIGNER[@]}" verify --verbose --print-certs "$APK" 2>&1)" || { echo "$sig"; fail "apksigner rejected the APK"; }
echo "$sig" | grep -E "Verified using|certificate DN|certificate SHA-256" || true
grep -Eq "Verified using v(2|3|3\.1) scheme.*: true" <<<"$sig" || fail "APK is not signed with APK Signature Scheme v2 or v3"
signers="$(grep -c "certificate DN" <<<"$sig" || true)"
[ "$signers" = "1" ] || fail "expected exactly one signer, found $signers"
dn="$(grep -m1 "certificate DN" <<<"$sig" | sed 's/.*certificate DN: //')"
grep -Eqi "CN=(Android Debug|[^,]*Debug)" <<<"$dn" && fail "APK is signed with a DEBUG certificate ($dn)"
apk_sha="$(grep -m1 "certificate SHA-256 digest" <<<"$sig" | awk '{print $NF}' | norm)"
[ ${#apk_sha} -eq 64 ] || fail "could not read the signing certificate fingerprint"
# Public debug keys that must never sign a customer build: the one committed
# at android/app/keystores/debug.keystore (anyone can download it).
for k in fbd6f028d28cd5b3c44e972c18f73631d2bee9d132158aea24651c47f259c334; do
  [ "$apk_sha" != "$k" ] || fail "APK is signed with the PUBLIC debug key committed to this repository"
done
echo "Signing certificate SHA-256: $apk_sha"
if [ -n "${EXPECTED_CERT_SHA256:-}" ]; then
  [ "$apk_sha" = "$(printf '%s' "$EXPECTED_CERT_SHA256" | norm)" ] \
    || fail "signing certificate $apk_sha is NOT the pinned release certificate — refusing (would change the app's identity)"
  echo "Matches the pinned release certificate."
else
  echo "::warning::EXPECTED_CERT_SHA256 is not set; pin this fingerprint as the ANDROID_RELEASE_CERT_SHA256 repository variable."
fi

echo "== Manifest"
manifest="$("$AAPT2" dump xmltree --file AndroidManifest.xml "$APK")"
if grep -Eiq "debuggable\([^)]*\)=(true|0xffffffff|-1)" <<<"$manifest"; then fail "APK is debuggable"; fi
grep -Eiq "usesCleartextTraffic\([^)]*\)=(false|0x0)" <<<"$manifest" || fail "usesCleartextTraffic is not explicitly false"
grep -Eiq "allowBackup\([^)]*\)=(false|0x0)" <<<"$manifest" || fail "allowBackup is not false"
echo "not debuggable, cleartext off, backup off"

echo "== Permissions"
pout="$("$AAPT2" dump permissions "$APK")"
perms="$(grep -Eo "name='[^']+'" <<<"$pout" | sed "s/name='//;s/'//" | sort -u)"
echo "$perms"
DENY='^android\.permission\.(READ_SMS|RECEIVE_SMS|SEND_SMS|READ_CONTACTS|WRITE_CONTACTS|CAMERA|RECORD_AUDIO|READ_CALL_LOG|CALL_PHONE|READ_PHONE_STATE|READ_EXTERNAL_STORAGE|WRITE_EXTERNAL_STORAGE|MANAGE_EXTERNAL_STORAGE|REQUEST_INSTALL_PACKAGES|SYSTEM_ALERT_WINDOW|QUERY_ALL_PACKAGES|READ_MEDIA_IMAGES|READ_MEDIA_VIDEO|BODY_SENSORS)$'
bad="$(grep -E "$DENY" <<<"$perms" || true)"
[ -z "$bad" ] || fail "unexpected sensitive permission(s): $bad"

if [ -n "$AAB" ]; then
  echo "== AAB signature"
  [ -f "$AAB" ] || fail "AAB not found: $AAB"
  # Not -strict: that also rejects self-signed certificates, and Android
  # signing certificates are always self-signed. Integrity is what matters
  # here; *whose* key signed it is checked against the APK just below.
  jout="$(jarsigner -verify "$AAB" 2>&1)" || fail "AAB signature does not verify"
  grep -q "^jar verified" <<<"$jout" || { echo "$jout" | tail -5; fail "AAB is not signed"; }
  kout="$(keytool -printcert -jarfile "$AAB" 2>&1)"
  aab_sha="$(grep -m1 "SHA256:" <<<"$kout" | sed 's/.*SHA256: //' | norm)"
  [ "$aab_sha" = "$apk_sha" ] || fail "AAB is signed by a different certificate ($aab_sha) than the APK"
  echo "AAB signed by the same certificate."
fi

echo "RELEASE VERIFIED"
