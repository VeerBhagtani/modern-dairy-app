#!/usr/bin/env node
// Relays admin broadcasts (Firestore 'broadcasts' collection, written by the
// admin website) out as real Firebase Cloud Messaging push notifications.
//
// Why this exists as a GitHub Actions cron job instead of a Cloud Function:
// sending FCM push requires a service-account credential, which can never
// live in the public admin website's client-side JS — but Cloud Functions
// (the normal place to hold that credential) requires the Blaze plan, which
// isn't available until the business has a payment method on file. This
// script holds the same credential as a GitHub Actions secret instead and
// runs on a schedule, at zero cost, using infrastructure already in place.
//
// Flow: fetch broadcasts without pushSent:true -> fetch device_tokens for
// the target audience -> send one FCM message per token -> mark the
// broadcast pushSent:true so it's never sent twice.
//
// It also answers "Notify me when back in stock" requests (stock_alerts):
// each 'waiting' request whose pack is back in stock gets "Dear <name>,
// <product> is back in stock with us" on that customer's own devices, and is
// marked 'notified' so it is sent once.
'use strict';
const crypto = require('crypto');

const PROJECT_ID = 'modern-dairy-pune';
const FIRESTORE_BASE = `https://firestore.googleapis.com/v1/projects/${PROJECT_ID}/databases/(default)/documents`;
const SCOPES = [
  'https://www.googleapis.com/auth/firebase.messaging',
  'https://www.googleapis.com/auth/datastore',
].join(' ');

function base64url(input) {
  return Buffer.from(input).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

async function getAccessToken(sa) {
  const now = Math.floor(Date.now() / 1000);
  const header = base64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const claims = base64url(JSON.stringify({
    iss: sa.client_email, scope: SCOPES, aud: 'https://oauth2.googleapis.com/token',
    iat: now, exp: now + 3600,
  }));
  const signature = crypto.sign('RSA-SHA256', Buffer.from(`${header}.${claims}`), sa.private_key)
    .toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  const jwt = `${header}.${claims}.${signature}`;

  const res = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: jwt }),
  });
  if (!res.ok) throw new Error(`Token exchange failed (${res.status}): ${await res.text()}`);
  return (await res.json()).access_token;
}

function fromValue(v) {
  if (!v) return null;
  if ('stringValue' in v) return v.stringValue;
  if ('booleanValue' in v) return v.booleanValue;
  if ('integerValue' in v) return parseInt(v.integerValue, 10);
  if ('timestampValue' in v) return v.timestampValue;
  if ('doubleValue' in v) return v.doubleValue;
  if ('arrayValue' in v) return (v.arrayValue.values || []).map(fromValue);
  if ('mapValue' in v) {
    const o = {};
    for (const [k, x] of Object.entries(v.mapValue.fields || {})) o[k] = fromValue(x);
    return o;
  }
  return null;
}
function docToObj(doc) {
  const out = { id: doc.name.split('/').pop() };
  for (const [k, v] of Object.entries(doc.fields || {})) out[k] = fromValue(v);
  return out;
}

// Pages through the WHOLE collection. This used to be a single
// `?pageSize=300` request with no pageToken follow-up, which was a real
// bypass rather than a scaling nit: Firestore returns documents in document-
// id order, so once the collection passed 300 docs an attacker could place a
// forged order and have a good chance of it sitting outside page one — never
// price-checked, never flagged, and (because priceVerified was never set) it
// would not even be retried on the next run. MAX_PAGES is a runaway guard.
const MAX_PAGES = 50;
async function firestoreList(token, collection) {
  const out = [];
  let pageToken = '';
  for (let page = 0; page < MAX_PAGES; page++) {
    const url = `${FIRESTORE_BASE}/${encodeURIComponent(collection)}?pageSize=300`
      + (pageToken ? `&pageToken=${encodeURIComponent(pageToken)}` : '');
    const res = await fetch(url, { headers: { Authorization: `Bearer ${token}` } });
    if (!res.ok) throw new Error(`Firestore list ${collection} failed (${res.status}): ${await res.text()}`);
    const data = await res.json();
    out.push(...(data.documents || []).map(docToObj));
    pageToken = data.nextPageToken || '';
    if (!pageToken) return out;
  }
  console.warn(`Stopped paging ${collection} at ${MAX_PAGES} pages (${out.length} docs) — raise MAX_PAGES if this is legitimate.`);
  return out;
}

async function firestorePatch(token, collection, id, fields) {
  const mask = Object.keys(fields).map(k => `updateMask.fieldPaths=${encodeURIComponent(k)}`).join('&');
  const body = { fields: {} };
  for (const [k, v] of Object.entries(fields)) {
    body.fields[k] = typeof v === 'boolean' ? { booleanValue: v } : { stringValue: String(v) };
  }
  // encodeURIComponent on the doc id is load-bearing, not cosmetic: these ids
  // are attacker-controlled. A device_tokens doc id IS the FCM token the
  // client chose, and an order can be created at a client-chosen id via the
  // Firestore REST createDocument?documentId= parameter. Firestore ids may
  // legally contain `?` and `&`, so an unescaped id let a caller append their
  // own query parameters to this PATCH — including extra
  // updateMask.fieldPaths entries, which delete fields absent from the body.
  const res = await fetch(`${FIRESTORE_BASE}/${encodeURIComponent(collection)}/${encodeURIComponent(id)}?${mask}`, {
    method: 'PATCH',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`Firestore patch ${collection}/${id} failed (${res.status}): ${await res.text()}`);
}

async function sendPush(token, deviceToken, title, body) {
  const res = await fetch(`https://fcm.googleapis.com/v1/projects/${PROJECT_ID}/messages:send`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ message: { token: deviceToken, notification: { title, body } } }),
  });
  if (res.ok) return { ok: true };
  const errBody = await res.text().catch(() => '');
  return { ok: false, status: res.status, body: errBody };
}

// ── Back-in-stock alerts (pure, unit-tested in tests/stock-alerts.test.mjs) ──
// A pack counts as back once it is anything but 'out' (the admin Products tab
// stores 'in' / 'low' / 'out'), on a product that is listed and not disabled.
function isBackInStock(products, alert) {
  const p = products.find(x => x.id === alert.productKey);
  if (!p || p.disabled === true || p.active === false) return false;
  const v = (p.variants || []).find(x => x && x.id === alert.variantId);
  if (!v) return false;
  return typeof v.stock === 'number' ? v.stock > 0 : v.stock !== 'out';
}
function dueStockAlerts(alerts, products) {
  return alerts.filter(a => a.status === 'waiting' && isBackInStock(products, a));
}
// Names and product labels are customer-typed / office-typed text: keep them
// short and on one line so a push can't be stuffed with paragraphs.
const clean = (s, n) => String(s || '').replace(/\s+/g, ' ').trim().slice(0, n);
function stockAlertMessage(alert) {
  const first = clean(alert.name, 80).split(' ')[0];
  const what = clean([alert.productName, alert.variantLabel].filter(Boolean).join(' '), 120);
  return {
    title: 'Back in stock',
    body: `Dear ${first || 'customer'}, ${what} is back in stock with us. Order now on Modern Dairy!`,
  };
}
function devicesFor(deviceTokens, alert) {
  return deviceTokens.filter(d => d.uid && d.uid === alert.uid && d.stale !== true);
}

async function sendStockAlerts(token, deviceTokens) {
  const [alerts, products] = await Promise.all([
    firestoreList(token, 'stock_alerts'),
    firestoreList(token, 'products'),
  ]);
  const due = dueStockAlerts(alerts, products);
  if (!due.length) { console.log('No back-in-stock alerts due.'); return; }
  for (const a of due) {
    const { title, body } = stockAlertMessage(a);
    const targets = devicesFor(deviceTokens, a);
    let sent = 0;
    for (const d of targets) {
      const result = await sendPush(token, d.token, title, body);
      if (result.ok) sent++;
      else if (result.status === 404 || result.status === 400) {
        await firestorePatch(token, 'device_tokens', d.id, { stale: true }).catch(() => {});
      }
    }
    // Marked notified even with no reachable device: the app also tells the
    // customer itself the next time it opens (announceBackInStock).
    await firestorePatch(token, 'stock_alerts', a.id, {
      status: 'notified', notifiedAt: new Date().toISOString(), pushDelivered: sent > 0,
    });
    console.log(`Stock alert ${a.id}: ${a.productKey}/${a.variantId} -> ${sent}/${targets.length} device(s).`);
  }
}

async function main() {
  const raw = process.env.FCM_SERVICE_ACCOUNT_JSON;
  if (!raw) throw new Error('FCM_SERVICE_ACCOUNT_JSON is not set.');
  const sa = JSON.parse(raw);
  const token = await getAccessToken(sa);

  const [broadcasts, deviceTokens] = await Promise.all([
    firestoreList(token, 'broadcasts'),
    firestoreList(token, 'device_tokens'),
  ]);

  // Independent of broadcasts: a failure here must not stop those (and
  // vice versa), so it is caught and reported on its own.
  await sendStockAlerts(token, deviceTokens).catch(e => { console.error('Stock alerts failed:', e); process.exitCode = 1; });

  const pending = broadcasts.filter(b => !b.pushSent);
  if (!pending.length) { console.log('No new broadcasts to push.'); return; }

  for (const b of pending) {
    const targets = deviceTokens.filter(d => b.audience === 'all' || d.audience === b.audience);
    console.log(`Broadcast ${b.id} ("${b.message}") -> ${targets.length} device(s), audience=${b.audience}`);
    let sent = 0, failed = 0;
    for (const d of targets) {
      const result = await sendPush(token, d.token, 'Modern Dairy', b.message);
      if (result.ok) sent++;
      else {
        failed++;
        console.warn(`  Failed for token ${d.id}: HTTP ${result.status} ${result.body.slice(0, 200)}`);
        // A token FCM rejects as not-found/unregistered is a dead install —
        // stop storing it so future broadcasts don't keep tripping over it.
        if (result.status === 404 || result.status === 400) {
          await firestorePatch(token, 'device_tokens', d.id, { stale: true }).catch(() => {});
        }
      }
    }
    await firestorePatch(token, 'broadcasts', b.id, { pushSent: true });
    console.log(`  Done: ${sent} sent, ${failed} failed.`);
  }
}

module.exports = { isBackInStock, dueStockAlerts, stockAlertMessage, devicesFor, fromValue };
if (require.main === module) main().catch(e => { console.error(e); process.exit(1); });
