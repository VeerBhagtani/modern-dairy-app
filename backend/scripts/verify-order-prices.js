#!/usr/bin/env node
// Interim server-side price integrity check for orders, filling a real gap:
// the customer app writes orders directly to Firestore (see firestore.rules)
// and firestore.rules only checks that `total` is a number, not that it's
// consistent with the real catalogue price — so a forged direct Firestore
// write (or a modified/rooted client) can currently place an order at any
// price it likes. Real fix is server-side price computation once the
// backend deploys (blocked on Blaze until 2026-09-11); until then, this
// runs on the same free GitHub Actions cron pattern as
// send-broadcast-push.js and flags (does not silently trust) any order
// whose item prices don't match the live products collection, so the admin
// sees a clear warning before fulfilling it instead of finding out never.
//
// Flow: fetch products + orders needing a check -> recompute each order's
// expected line prices from the real catalogue (respecting b2b/b2c pricing)
// -> if any item's price was tampered with, mark the order
// priceMismatch:true + priceMismatchDetail, and set status to
// 'pending_confirmation' if it would otherwise auto-flow through, so a
// human looks at it. Marks priceVerified:true either way so it's never
// re-checked.
'use strict';
const crypto = require('crypto');

const PROJECT_ID = 'modern-dairy-pune';
const FIRESTORE_BASE = `https://firestore.googleapis.com/v1/projects/${PROJECT_ID}/databases/(default)/documents`;
const SCOPES = 'https://www.googleapis.com/auth/datastore';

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
  if ('doubleValue' in v) return v.doubleValue;
  if ('timestampValue' in v) return v.timestampValue;
  if ('nullValue' in v) return null;
  if ('arrayValue' in v) return (v.arrayValue.values || []).map(fromValue);
  if ('mapValue' in v) {
    const out = {};
    for (const [k, val] of Object.entries(v.mapValue.fields || {})) out[k] = fromValue(val);
    return out;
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
    if (typeof v === 'boolean') body.fields[k] = { booleanValue: v };
    else if (typeof v === 'number') body.fields[k] = Number.isInteger(v) ? { integerValue: String(v) } : { doubleValue: v };
    else body.fields[k] = { stringValue: String(v) };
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

// The pricing rules themselves live in one shared module so this check and
// the backend's own order route can never drift apart.
const { checkOrder } = require('../src/services/pricing');

async function firestoreGet(token, collection, id) {
  const res = await fetch(`${FIRESTORE_BASE}/${encodeURIComponent(collection)}/${encodeURIComponent(id)}`,
    { headers: { Authorization: `Bearer ${token}` } });
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`Firestore get ${collection}/${id} failed (${res.status}): ${await res.text()}`);
  return docToObj(await res.json());
}

// What to write back for one order. Only an order still at 'placed' is moved
// to pending_confirmation: once the office has acted on it (confirmed, sent
// out, denied) or the customer has cancelled it, the flag alone is enough,
// and resetting the status would undo their decision.
function verdictPatch(order, problems) {
  if (!problems.length) return { priceVerified: true, priceMismatch: false };
  const patch = {
    priceVerified: true,
    priceMismatch: true,
    priceMismatchDetail: problems.join(' | ').slice(0, 1400),
  };
  if (order.status === 'placed') patch.status = 'pending_confirmation';
  return patch;
}

async function main() {
  const raw = process.env.FCM_SERVICE_ACCOUNT_JSON;
  if (!raw) throw new Error('FCM_SERVICE_ACCOUNT_JSON is not set.');
  const sa = JSON.parse(raw);
  const token = await getAccessToken(sa);

  const [products, orders, config] = await Promise.all([
    firestoreList(token, 'products'),
    firestoreList(token, 'orders'),
    firestoreGet(token, 'app_config', 'singleton'),
  ]);
  const productsById = Object.fromEntries(products.map(p => [p.id, p]));

  const pending = orders.filter(o => !o.priceVerified);
  if (!pending.length) { console.log('No new orders to price-check.'); return; }

  for (const o of pending) {
    // Every part of the bill is re-derived: each item's price and MOQ, the
    // subtotal, GST, delivery and platform fees, the total and the minimum
    // order. Before, only "total below the items" was caught, so an order
    // could declare gst: 0 and no fees and still pass.
    const problems = checkOrder(o, productsById, config || {});
    if (problems.length) {
      console.warn(`Order ${o.id} (${o.orderNo || o.id}) has ${problems.length} problem(s):`);
      problems.forEach(m => console.warn(`  - ${m}`));
    }
    await firestorePatch(token, 'orders', o.id, verdictPatch(o, problems));
  }
}

if (require.main === module) {
  main().catch(e => { console.error(e); process.exit(1); });
}

module.exports = { verdictPatch };
