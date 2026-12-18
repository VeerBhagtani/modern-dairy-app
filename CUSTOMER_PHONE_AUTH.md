# Customer phone verification (Firebase Phone Authentication)

**Problem it closes (audit R1).** Until now the SMS code was checked on the
customer's phone, and Firestore only ever saw an anonymous session. Anyone
could write an order, account or driver request carrying *any* name, phone
number or GSTIN straight to Firestore.

**What changes.** Firebase sends and checks the code. After a correct code,
Firebase puts the verified number (`+91…`) into the session's ID token, which
nobody can forge. Then:

- **Firestore rules** (`backend/firestore.rules`, `phoneMatchesAuth`): a
  verified session can only write orders, accounts and driver requests under
  its **own** number. With the switch below on, an unverified session cannot
  write them at all.
- **Backend** (`POST /auth/firebase`, once deployed): verifies the ID token
  with firebase-admin — signature, expiry, **revocation** and disabled users —
  and takes the number **only** from the token. The old server-side OTP routes
  are removed.

## Roll-out — three stages, nobody locked out

Two switches live in the Firestore document **`app_config/security`**
(public to read, only the admin can change it):

| Field | Effect |
|---|---|
| `phoneAuthEnabled: true` | App builds from this release on send and check codes through Firebase. |
| `requirePhoneAuth: true` | Rules refuse every customer write from a session without a verified number. |

**Stage 0 — before anything (needs the owner).**
1. Upgrade the Firebase project to the **Blaze** plan. Phone sign-in SMS is
   billed per message and, on this project, needs reCAPTCHA Enterprise, which
   needs Blaze (checked 2026-08-15; Firebase pricing lists phone auth as
   "not applicable" on the free Spark plan).
2. Firebase console → Authentication → Sign-in method → enable **Phone**.
3. Authentication → Settings → Authorized domains: confirm **`localhost`** is
   listed (the Android app's WebView origin is `https://localhost`).
4. **Demo / test number.** Authentication → Sign-in method → Phone → *Phone
   numbers for testing*: add `+91 9000000000` with a fixed **6-digit** code.
   This is the only demo path once phone verification is on: it is
   configured in Firebase, works for that one number only, and the rules
   still bind it to that number, so it can never act as a real customer.
   The app's own "9000000000 / 0000" shortcut is unreachable in this mode.
5. Deploy the rules: `firebase deploy --only firestore:rules --project modern-dairy-pune`.
   (Safe to do first: with both switches off, older app builds behave exactly
   as today.)

**Stage 1 — ship the app.** Release a build containing this change (see
`ANDROID_RELEASE.md`). Nothing changes for customers yet.

**Stage 2 — turn verification on.** In the Firebase console, create
`app_config/security` with `phoneAuthEnabled = true` (boolean). New sign-ins,
sign-ups and password resets on the new build now verify through Firebase.
Test it end to end with the test number, then with a real phone. Orders from
verified customers show **"· verified"** next to the phone in the admin order
view.

**Stage 3 — enforce.** When (nearly) every active customer is on the new
build — watch the "· verified" marks on new orders — set
`requirePhoneAuth = true`. From then on older builds can still browse and see
past orders but must update to order. Announce it with a broadcast first.

**Rollback.** Set either field back to `false`. Nothing is deleted.

## How existing customers and their data are linked

- **Same phone, same install:** the app *upgrades* the install's existing
  anonymous Firebase session with the verified number (`linkWithPhoneNumber`).
  The Firebase uid does not change, so every order, account record, driver
  request and push token that install created stays theirs.
- **Number already verified on another phone / after a reinstall:** the app
  signs in as that number instead. Orders placed while verified carry
  `verifiedPhone`, and the rules let the same verified number read and
  cancel them from any device. Orders placed before verification stay
  reachable from the install that placed them (and always by the office).
- **Office records:** `customer_accounts` keeps the profile; the office sees
  every customer as before.
- **Backend customers** (when deployed): `customer_phones/<number>` maps each
  verified number to exactly one customer record, created or linked inside a
  Firestore transaction — so two first sign-ins at the same moment cannot
  create two records (tested against the emulator). Records created before
  the index existed are found by their phone number and linked on first
  sign-in, keeping their id, type (b2b/b2c) and order history.

## Removing the old path (after Stage 3)

Once `requirePhoneAuth` has been on for a while with no problems, remove the
Message Central customer OTP code from `www/index.html` (`otpSend`/`otpVerify`
legacy branch and the `OTP_*` credential injection in the build workflows),
and rotate/retire that OTP account. The admin password-recovery flow uses
Message Central separately on the backend and is unaffected.

## Tested

- Rules, in the Firestore emulator (`npm run test:emulators`): verified
  customers write only as their own number; anonymous sessions cannot claim
  `verifiedPhone`; the demo number cannot act as a real customer; the
  enforcement switch blocks anonymous writes and leaves past orders readable;
  server-only collections are closed to every client.
- Backend, against the Auth + Firestore emulators with the real
  firebase-admin SDK: valid, invalid, tampered, expired, revoked and disabled
  tokens; anonymous and email sessions refused; phone mismatch refused;
  another customer's orders unreachable; five simultaneous first sign-ins →
  one record; legacy record linked with its history.
- App logic (`tests/phone-auth-r1.test.mjs`): Firebase mode never reaches the
  local test shortcut; orders only carry the session's own verified number.

**Not tested here:** a real SMS on a real Android phone — the project is not
on Blaze yet, so Firebase will not send codes. Do Stage 2's end-to-end test
before Stage 3.
