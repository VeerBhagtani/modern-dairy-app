# Security Audit & Remediation — Modern Dairy — 2026-12-18

Branch: `security/modern-dairy-security-hardening` · Follows `SECURITY_HARDENING_2026-08-21.md`.

> **Honest status.** This pass fixed every verified vulnerability that could be
> fixed without changing how the business works. It does **not** make the app
> unhackable. The largest risks that remain are architectural: customer
> identity and payments are verified on the phone, not on a server, because
> the backend is still not deployed. Those are listed under *Remaining risks*
> with what it would take to close each.

## Architecture as audited

| Part | What it is | Trust boundary |
|---|---|---|
| `www/index.html` | Capacitor Android app (DEMO mode: no backend). Customer accounts, OTP, password and wallet live on the phone. Orders, account profiles, driver requests and push tokens are written straight to Firestore under an anonymous Firebase session. | Client — untrusted |
| `legal/admin/` | Admin website (Firebase Hosting). Firebase email/password login, pinned to one admin uid. | Authenticated by Firebase Auth |
| `legal/ride/` | Rider page, no login; a random 10-character delivery code is the key. | Client — untrusted |
| `legal/invoice/` | Renders an invoice copy from data packed in the URL fragment. | Client — untrusted |
| `backend/firestore.rules` | **The real security boundary today.** | Server |
| `backend/scripts/*` + `.github/workflows/*` | Cron relays on GitHub Actions holding the Firestore service-account key (price check, push, GST re-verify, nightly AI audit, apply-audit-fixes). | Server (CI) |
| `backend/src/` | Express API (Cloud Run) — **written but not deployed**. Server-side pricing, OTP, GST, GoFrugal, wallet. | Server (future) |

Integrations: Message Central OTP and sandbox.co.in GST (both called from the
app — keys CI-injected into the APK), GoFrugal and Razorpay (backend only,
undeployed), FCM (cron), Anthropic (admin assistant — key kept in the admin's
own browser; nightly audit — CI secret), OpenStreetMap/BigDataCloud (keyless).

## Scanners and tests actually run

| Tool | Result |
|---|---|
| Firestore rules in the **emulator** (`npm run test:rules`, new, 56 cases) | **56/56 pass**. Same suite against the previous rules: 46 pass, the 10 new cases fail — the holes were real and nothing the app relies on changed. |
| New regression suite `tests/security-hardening-2026-12.test.mjs` | **54/54 pass**; mutation-checked (re-introducing two bugs makes it fail). |
| Existing suites (frontend 59, backend 35, admin-recovery 19, bills 137, gofrugal 27, cancel-visibility 16) | **all pass** (293) |
| `scripts/check-no-secrets.js`, `check-secrets-placeholder.js` | clean |
| Git-history secret search (all branches) | 4 previously leaked credentials still present — see *Secrets* |
| `npm audit --omit=dev` (app, what ships) | 2 critical → **0** |
| `npm audit` (backend) | 10 (2 critical, 3 high) → **0** |
| `npm audit` (app incl. build tooling) | 11 → 5 (all in `@capacitor/cli`, CI-only) |
| `node --check` on all 13 inline scripts of the 4 pages | 0 errors |
| `npx cap sync android` | succeeds |
| Manual review | rules, admin site, rider/invoice pages, app auth/OTP/checkout/wallet, backend routes & middleware, all cron scripts and workflows, Android manifest/activity/Gradle |

## Findings fixed

### HIGH

**H1 — A stranger's pull request could run with the full database key.**
*Component:* `backend/scripts/apply-audit-fixes.js` (Actions, every 10 min).
*Root cause:* it checked out the newest open PR whose *branch name* started
`nightly-audit/` and ran its `npm run test:security` with
`FCM_SERVICE_ACCOUNT_JSON` in the environment. The repo is public; anyone can
open a PR from a fork with that branch name. *Impact:* the next "Apply" click
in the admin panel would run attacker code with read/write on every customer,
order and price. *Fix:* only same-repo PRs authored by the GitHub Actions bot
qualify; the PR's install and tests run with every secret stripped from their
environment; nothing is spawned after the PR's code runs (a planted git
config could otherwise run with the parent's environment). The nightly audit's
own checks (which run after AI-proposed edits) also lose all secrets.
*Tests:* forks, impostor authors and bad input all rejected; env stripped.

**H2 — "Pay online" took no payment but told the customer "Paid online".**
*Component:* app checkout, order screens, invoice copy, admin order view.
*Root cause:* the option placed the order with no gateway behind it; the admin
site never showed the payment method, so the office could not tell.
*Impact:* goods delivered on the belief they were paid; customer disputes.
*Fix:* the option is hidden until a server verifies payments
(`ONLINE_PAYMENT_READY`, to be flipped only together with backend signature
verification); no screen says "Paid online" any more; the admin order view now
shows the payment method (online flagged *"NOT verified, collect payment"*)
plus subtotal/GST/fees. The rules now accept only `credit`/`cod`/`online`.

**H3 — Backend would charge every customer the wholesale price.**
*Component:* `backend/src/routes/orders.js` (undeployed). *Root cause:*
`variant.b2b ?? variant.mrp` regardless of customer; minimum order and
delivery fee also differed from the app. *Fix:* new
`backend/src/services/pricing.js` — one pricing definition shared by the
route and the price-check cron; the tier comes from the customer's server-side
record. A test runs the app's real `cartTotals()` against it so they cannot
drift.

### MEDIUM

**M1 — Order price check missed stripped GST, fees, MOQ and minimum order.**
*Component:* `verify-order-prices.js` (the compensating control for direct
Firestore orders). It only caught "total below item prices", so an order
declaring `gst: 0`, no fees, or below MOQ passed. *Fix:* every part is now
re-derived (item price by tier, whole-number qty, MOQ, subtotal = items,
GST, delivery, platform fee, total, business minimum), using live
`app_config`. It also no longer resets an order the office already moved.

**M2 — Anyone could recover the list of customers on payment hold.**
*Component:* `order_blocks_public/hashes` (public read). Unsalted SHA-256 of a
10-digit mobile number is brute-forced in minutes. *Fix:* one document per
blocked number (`h_<hash>`), get-only, never list; old list document emptied
and made admin-only; the app checks its own number only. The admin site
migrates existing holds on load.

**M3 — Finished deliveries stayed readable forever.** A delivery holds the
customer's name, phone and address; anyone signed in with an old link (or a
legacy order-number id, which is guessable) could read it after the trip.
*Fix:* readable only while `active`; the app and rider page show
"completed" instead of an error.

**M4 — Admin audit log could be edited or deleted** (catch-all admin write),
so a stolen admin session could erase its tracks; order status changes and
denials were not logged at all. *Fix:* append-only `admin_audit_log` with
server time; catch-all no longer covers it; status changes and denials logged.

**M5 — Critical Capacitor advisory in the shipped app** (GHSA-rvm3-566m-v7fv,
remote content loadable at the app origin via the proxy path).
*Fix:* `@capacitor/*` 6.2.1 → 6.2.4 (patch release, same major).

**M6 — Backend dependency advisories** (proxy-addr IP spoofing, websocket-driver,
node-forge, body-parser DoS, grpc-js, qs …). *Fix:* compatible updates only
(express 4.22.3; firebase-admin kept at v12). `npm audit`: 0.

### LOW

- **L1 — Rider position fields unvalidated:** `riderAt` must now be the server
  time, `riderAccuracy` a bounded number.
- **L2 — Fractional quantities** accepted by the order rule: `qty is int`.
- **L3 — Outbound calls without timeouts** (GST, Razorpay, Twilio, Uber,
  WhatsApp) could hang a request: 15 s timeouts added.
- **L4 — Invoice page renders anything put in its link** under the official
  domain: now states it is a customer copy, not a tax invoice or proof of
  payment. (Real fix: server-signed invoices.)

## Secrets

- **Working tree:** clean. No secret in code, HTML, config or the APK source.
- **Git history (public repo):** four credentials committed once (before the
  August pass) are still retrievable: Message Central **OTP auth token** and
  **customer id**, sandbox.co.in **GST API key** and **API secret** (plus the
  old in-app admin password, whose feature no longer exists). Values not
  printed here. **Rotate them if not already done** — this audit could not
  check without using them. Deleting from the tree does not remove them from
  history; a history rewrite is destructive and was not done.
- **APK:** the OTP token and GST key are injected at build time and therefore
  extractable from any release APK until the backend takes those calls over.
- **Debug signing key** `android/app/keystores/debug.keystore` (password
  `android`) is committed — see R3.

## Remaining risks (not fixed — need a decision or the backend)

| # | Risk | Severity | Why it remains / what closes it |
|---|---|---|---|
| R1 | **Customer identity is not verified server-side.** OTP, password and rate limits run on the phone; Firestore sees only an anonymous uid. Anyone can write an order with any name, phone, GSTIN or `b2b` tier straight to Firestore. Price-check and the hold rule contain the damage, but impersonated orders are possible. | High | Deploy the backend (server OTP + JWT), or switch the app to Firebase Phone Auth and have the rules require `order.phone == request.auth.token.phone_number`. |
| R2 | **Wallet / business-credit top-up is simulated.** With no Razorpay key the app shows a fake checkout and credits the balance; the balance only exists on the phone and only gates the "Business credit" option. Not changed: removing it would make business credit unusable for every B2B customer — a business decision. | High | Decide how B2B credit should work (office-set credit limit in `customer_accounts.admin`, or real top-ups via the backend + Razorpay signature check). |
| R3 | **Debug APKs distributed, signed with a public key.** Anyone can sign a look-alike APK that installs as an *update* over the real app on sideloaded phones; debug builds are also debuggable. | High | Distribute release builds signed with a private key (the `build-release-aab` workflow exists). Switching signature means one reinstall per phone. |
| R4 | Leaked OTP/GST credentials in history (above). | High until rotated | Rotate. |
| R5 | OTP token + GST key extractable from the APK. | Medium | Backend. |
| R6 | Single admin account, no roles, no MFA. | Medium | Enable MFA on the admin Firebase account; roles need the backend or custom claims. |
| R7 | Test number `9000000000` + `0000` signs in on every build. | Low | Intended for testing; remove from release builds if not needed for Play review. |
| R8 | `customer_accounts.bankVerified` and GST status are reported by the app, not verified by the server. | Low | Backend / cron re-verification (`reverify-business` covers GST). |
| R9 | Build-tool advisories in `@capacitor/cli` (tar/glob/minimatch). CI-only. | Low | Capacitor 8 major upgrade. |

## Not tested here

- Customer journeys in the app UI (registration, login, checkout, tracking) —
  not clicked through: doing so writes to the **live** Firestore project.
  Logic and rules are covered by the suites above.
- Admin website UI against production — not logged in (no admin credential).
- Backend routes end-to-end — the backend is not deployed; modules load and
  unit tests pass.
- Live OTP / GST / GoFrugal / Razorpay calls — would spend real credits or
  need credentials this audit does not hold.
- APK build — run by GitHub Actions on this branch (see the PR); not built
  locally (no Android SDK on this machine).

## Deploying this change (not done automatically)

1. Merge the branch after review.
2. `firebase deploy --only firestore:rules,hosting --project modern-dairy-pune`
   — rules and the admin/rider/invoice pages go together (the admin site
   writes the new hold markers; the rules stop the old list being public).
3. Open the admin website once: it migrates existing holds to the new format.
4. Build and release a new APK.

---

# Second pass — same day

A second, independent pass over the whole repository after the commit above.
It re-read the rules, every backend route, middleware and integration client,
the admin/rider/invoice pages and the app's render paths, the Android
manifest/activity/Gradle/Capacitor config, every workflow and cron script, and
re-ran the scans. Everything the first pass fixed was re-checked and holds. The
new findings below are almost all in the **backend, which is not deployed** —
they would have gone live with it.

## New findings fixed

**P2-1 — HIGH (backend) — Anyone could open a wholesale account.**
`POST /auth/b2b/verify-otp` created a `customerType: 'b2b'` account for any
phone that passed OTP; the GSTIN was optional and never checked by the
server. `customerType` sets the price tier (`services/pricing.js`), so every
caller could buy at wholesale prices and skip the delivery fee. *Fix:* a new
business account needs a GSTIN the server itself verifies as **Active** with
the GST provider at sign-up; the result is stored as `gstVerified`. If GST
checks are unavailable, no business account is created (fails closed).
Existing accounts keep their type, and a personal account still cannot
upgrade itself through the b2b route.

**P2-2 — HIGH (backend) — An admin session could plant the JWT signing key.**
`jwt-signing-key` was in `KNOWN_SECRETS`, the list `POST /admin/secrets` may
overwrite. A stolen admin session (4 h) could set a key it knows and then mint
admin and customer tokens indefinitely — surviving a password reset, which
revokes Firebase sessions but not this service's JWTs. The Twilio OTP
credentials were in the same list; whoever controls that account reads every
customer sign-in code (the reason Message Central and recovery secrets were
already excluded). *Fix:* both removed from the admin-writable list and read
by raw secret id (owner sets them with `gcloud`). README updated.

**P2-3 — MEDIUM (backend) — Refresh tokens could not be revoked; no logout.**
A 30-day refresh token stayed valid whatever happened. *Fix:* refresh tokens
carry the account's `tokenVersion`; new `POST /auth/logout` (access token
required) bumps it, killing every refresh token issued so far. Tokens issued
before this change count as version 0, so nobody is signed out by the deploy.

**P2-4 — MEDIUM (backend) — Delisted products could be ordered.** The app
hides `active: false` products, but `POST /orders` priced and accepted them.
*Fix:* refused with 400.

**P2-5 — LOW (backend) — Admin "confirm top-up" credited any ledger entry.**
A debit or rejected entry's amount could be added to the balance. *Fix:* only
`topup_requested` entries in `pending_confirmation`, with a positive amount.

**P2-6 — LOW (backend) — Provider error bodies sent to the caller.** GST and
SMS failures returned up to 300 characters of the provider's raw response
(account ids, internal codes). *Fix:* logged server-side; caller gets a fixed
message. Also fixed: a `null` company on b2b sign-up was refused as "too long".

**P2-7 — LOW (CI) — Workflow hardening.** `deploy-backend` pasted its
dispatch inputs into the shell script (`${{ }}` is substituted before bash
parses it); they now arrive as validated environment variables. The release
keystore secret likewise moves to `env`. Eight workflows had no `permissions:`
block (so got the repo's default token scope); each now declares
`contents: read`.

**P2-8 — LOW (admin site) — Customer text in the admin assistant's prompt.**
Order names and item names (typed by anyone with the app) went verbatim into
the Claude system prompt, so a crafted name could pose as instructions.
Write tools already needed the operator's confirmation; now the data is also
flattened to one line, length-capped, and the prompt marks it as untrusted.

## Checked and found sound (no change)

Rules: field allowlists, owner checks, cancel window, audit log, deliveries,
hold markers, device tokens, driver requests, account ids. XSS: every
interpolation of customer-, rider- or provider-supplied text in the admin,
app, rider and invoice pages is escaped (`esc()`, `textContent`, `confirm()`);
the assistant's output is escaped before formatting. Android: no exported
components besides the launcher, backup off, WebView debugging off, mixed
content off, external URLs handed to the OS. Backend: JWT algorithm pinned,
admin login timing-safe, recovery flow, CORS allowlist, Helmet, body limits,
mass-assignment allowlists, GoFrugal bill idempotency. The nightly AI audit
reads only repo files, never customer data.

## Scans and tests run in this pass

| Check | Result |
|---|---|
| New suite `tests/security-pass2-2026-12.test.mjs` — drives the real auth, order and admin routes over HTTP with in-memory Firestore/providers | **60/60 pass**; against the pre-fix code **35 fail** and the run stops at the assistant checks (every finding reproduces) |
| All other suites (frontend 59, backend 35, admin-recovery 19, hardening 54, bills 137, gofrugal 27, cancel-visibility 16) | **all pass** (347) |
| `node --check` on every backend file and all 13 inline page scripts | 0 errors |
| `npm audit --omit=dev` (app) / `npm audit` (backend) | 0 / 0 |
| `npm audit` (app incl. build tooling) | 5, all in `@capacitor/cli` (CI-only, R9) |
| `check-no-secrets`, `check-secrets-placeholder`, scan of this diff | clean |
| Git-history scan (all branches, values never printed) | the same 4 credentials as above; Anthropic/AWS/private-key hits are placeholders and scanner regexes; `AIza…` are Firebase web keys (public by design) |
| `npx cap sync android` | succeeds |
| Firestore rules emulator | **NOT RUN** — firebase-tools now needs Java 25, this PC has Java 8. Rules were not changed in this pass. |
| APK build | **NOT RUN** — no Android SDK here and no `gh` CLI to dispatch the workflow. This pass changes no file that goes into the APK (`www/`, `android/`). |

## Still open

Unchanged from the table above: R1–R9. Additions (R1, R3, R10, R11, R12: see the third pass below):

| # | Risk | Severity |
|---|---|---|
| R10 | Two simultaneous first sign-ins for one phone can create two backend customer records (no unique phone index). | Low — backend only |
| R11 | The backend's own admin JWT (`/admin/login`) cannot be revoked before its 4 h expiry. The admin website uses Firebase sessions, which a password reset does revoke. | Low |
| R12 | Rate limits are per Cloud Run instance (in-memory). Fine on one instance; needs a shared store before scaling out. | Low |

---

# Third pass — R1, R3, R11, R12

Branch `security/modern-dairy-security-hardening`. Nothing deployed, no
production system touched; every check below ran on this computer against
the Firebase emulators (project `demo-modern-dairy`) or local stand-ins.

## R1 — customer identity verified by Firebase (fixed; needs owner roll-out)

**Was:** the SMS code was checked on the phone; Firestore and the backend
trusted whatever phone number a client sent.
**Now:**
- App (`www/index.html`): when `app_config/security.phoneAuthEnabled` is on,
  codes are sent and checked by Firebase Phone Auth (`window.mdPhoneAuth`).
  An existing anonymous install is upgraded in place, keeping its uid and
  data. Every order, driver request and account write runs under an identity
  that is either anonymous or verified as **that** number (`identityFor`).
  The local `9000000000 / 0000` shortcut cannot be reached in this mode.
- Rules (`backend/firestore.rules`): a verified session can only write data
  for its own number (`phoneMatchesAuth`); `verifiedPhone` on an order must
  equal the token's number; verified owners can read/cancel their orders
  from any device; `requirePhoneAuth` makes verification mandatory.
  New server-only collections (`customer_phones`, `admin_sessions`,
  `admin_security`, `rate_limits`, `admin_recovery`) are closed to all clients.
- Backend (`backend/src/routes/auth.js`): the Twilio OTP routes and the
  unverified `/b2b/register` are **removed**. `POST /auth/firebase` verifies the
  ID token with firebase-admin (`checkRevoked`), takes the phone only from
  the token, refuses non-phone sessions and phone mismatches, and links or
  creates the customer in a transaction over a `customer_phones` unique index
  (also closes R10). Customer JWTs now carry audience `md-customer`.
- Roll-out, linking and rollback: `CUSTOMER_PHONE_AUTH.md`.

**Not done / needs the owner:** Blaze plan + Phone provider + test number;
release a build; flip the switches. Real SMS on a real phone: **NOT RUN**.
The legacy Message Central path stays until Stage 3 is verified (documented).

## R11 — admin sessions revocable (fixed and verified in emulator)

Each `/admin/login` creates `admin_sessions/<random id>` (no password or token
stored); the JWT carries only that id, audience `md-admin`. Every admin request
checks the session (revoked, expired, revoke-all watermark, admin
disabled/deleted) — and fails **closed** (503) if it cannot. Added
`POST /admin/logout` and `POST /admin/sessions/revoke-all`; the
password-recovery reset now revokes **every** admin session (backend JWTs
and Firebase refresh tokens). A revoked session cannot come back: revocation
is one-way and the watermark only increases. Login, failure, logout,
revoke-all and rejected-session events go to `admin_audit` (usernames hashed).

## R12 — shared rate limits (fixed; verified in emulator)

`backend/src/services/sharedRateLimitStore.js`: an express-rate-limit store on
Firestore transactions — an atomic increment with a window shared by every
instance; keys SHA-256 hashed; one table of limits in `middleware/rateLimit.js`.
Redis was not used: on Cloud Run it needs a paid Memorystore instance and a
VPC connector, while Firestore is already there. If Firestore cannot be
reached, the limiter logs once and keeps limiting **per instance** (never
off, never blocking everyone); `RATE_LIMIT_STORE=memory` is refused in
production. Keys come from the socket address (`trust proxy` = 1 hop) or the
authenticated id — never from a header the client controls.
Owner action: the Firestore TTL policy commands in `backend/DEPLOY.md` §1b.

## R3 — Android release signing (pipeline fixed and verified locally; real key not yet in place)

**Was:** customers installed `-debug` APKs signed with a key committed to this
public repository — anyone could ship a look-alike "update".
**Now:**
- `.github/workflows/build-release.yml` (replaces `build-release-aab.yml`):
  manual only, `contents: read`, `android-release` environment; refuses to
  start without all four signing secrets; locked `npm ci`; production config
  gate; keystore decoded to `$RUNNER_TEMP` with `umask 077` and always deleted;
  builds signed APK **and** AAB; verifies them; no publishing.
- `android/app/build.gradle`: release `debuggable false`; all four signing
  values needed; `REQUIRE_RELEASE_SIGNING` makes a missing key a build
  failure (never an unsigned artifact); `versionCode`/`versionName` from the
  workflow, refusing versionCode ≤ 1.
- `AndroidManifest.xml`: `usesCleartextTraffic="false"` stated explicitly.
- `scripts/check-release-config.js`: fails on WebView debugging, dev server
  URL, cleartext, mixed content, backups, extra exported components,
  debug-signed release, dev API URL, or any committed keystore.
- `scripts/verify-android-release.sh`: v2/v3 signature, exactly one signer,
  not a debug certificate (by name and by the committed debug key's
  fingerprint), matches the pinned `ANDROID_RELEASE_CERT_SHA256`, AAB signed
  by the same certificate, not debuggable, cleartext/backup off, no
  sensitive permission.
- The debug workflow is renamed "debug — testing only" and its artifact
  "DEBUG…not-for-customers".
- `ANDROID_RELEASE.md`: key creation, backups, secrets, pinning, every
  release, the one-time uninstall/reinstall from the debug build and why key
  rotation was not used, Play App Signing.

**Run here** (JDK 21, Android SDK 34 build-tools 34.0.0, a throwaway key that
was deleted afterwards): `assembleRelease bundleRelease` built
`versionCode 52000 / 5.20.0`; the verifier passed it (v2 signature, pinned
certificate match, AAB same signer, not debuggable, cleartext/backup off).
It **refused**: the debug-signed APK, an unsigned AAB, an AAB signed by a
different key, a wrong pinned certificate, and a tampered APK. Gradle
**refused** a required release build without signing values and one without
a versionCode. Writing the verifier exposed a real bug in it (`… | grep -q`
under `pipefail` can turn a found problem into a pass via SIGPIPE) — fixed and
covered by a test.

Release permissions: INTERNET, ACCESS_NETWORK_STATE, fine/coarse/background
location + FOREGROUND_SERVICE(_LOCATION) + WAKE_LOCK (rider live tracking),
POST_NOTIFICATIONS + c2dm RECEIVE (push), and the AndroidX-generated
DYNAMIC_RECEIVER_NOT_EXPORTED permission. All accounted for; nothing
removed. Background location will need a Play Console declaration.

**Not done:** no release key exists in GitHub yet, so **no production-signed
APK/AAB was produced**, and the workflow has not run on GitHub.
