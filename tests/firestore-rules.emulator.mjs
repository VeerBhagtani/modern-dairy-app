// Firestore security rules, exercised for real against the local emulator.
// Every request goes through backend/firestore.rules exactly as production
// would see it. Nothing here touches the live project: the project id has the
// "demo-" prefix, which the emulator keeps entirely offline.
//
// Run:  npm run test:rules
//   (= firebase emulators:exec --only firestore --project demo-modern-dairy
//        "node tests/firestore-rules.emulator.mjs"; needs Java 21+)
const HOST = process.env.FIRESTORE_EMULATOR_HOST || '127.0.0.1:8080';
const PROJECT = process.env.GCLOUD_PROJECT || 'demo-modern-dairy';
const BASE = `http://${HOST}/v1/projects/${PROJECT}/databases/(default)/documents`;
const ADMIN_UID = '63cH4Dduh4WS7okdV0s0DcJtD7q2';

let pass = 0, fail = 0;
const ok = (c, m) => { c ? pass++ : fail++; console.log((c ? '  PASS  ' : '  FAIL  ') + m); };

// The emulator accepts unsigned ID tokens; "owner" bypasses rules (seeding).
const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
function token(uid, phone) {
  const now = Math.floor(Date.now() / 1000);
  // A phone-verified session (Firebase Phone Auth) carries phone_number;
  // an anonymous one does not.
  const extra = phone
    ? { phone_number: phone, firebase: { sign_in_provider: 'phone', identities: { phone: [phone] } } }
    : { firebase: { sign_in_provider: 'anonymous', identities: {} } };
  return `${b64({ alg: 'none', typ: 'JWT' })}.${b64({
    sub: uid, user_id: uid, aud: PROJECT, iss: `https://securetoken.google.com/${PROJECT}`,
    iat: now, exp: now + 3600, auth_time: now, ...extra,
  })}.`;
}
const AS = {
  owner: 'owner', admin: token(ADMIN_UID), alice: token('alice-uid'), bob: token('bob-uid'), anon: null,
  // Alice after verifying her number (same uid: the anonymous account is
  // upgraded in place), and Alice on a second phone (a different uid).
  aliceV: token('alice-uid', '+919876543210'), aliceV2: token('alice-2nd-device', '+919876543210'),
  // The demo/test number, signed in through a Firebase test-number entry.
  demoV: token('demo-uid', '+919000000000'),
};

function val(v) {
  if (v === null || v === undefined) return { nullValue: null };
  if (typeof v === 'boolean') return { booleanValue: v };
  if (typeof v === 'number') return Number.isInteger(v) ? { integerValue: String(v) } : { doubleValue: v };
  if (typeof v === 'string') return { stringValue: v };
  if (Array.isArray(v)) return { arrayValue: { values: v.map(val) } };
  return { mapValue: { fields: fields(v) } };
}
const fields = (o) => Object.fromEntries(Object.entries(o).map(([k, v]) => [k, val(v)]));

async function call(who, method, path, body) {
  const headers = { 'Content-Type': 'application/json' };
  if (AS[who]) headers.Authorization = `Bearer ${AS[who]}`;
  const res = await fetch(`${BASE}${path}`, { method, headers, body: body ? JSON.stringify(body) : undefined });
  return res.status;
}
const get = (who, p) => call(who, 'GET', `/${p}`);
const list = (who, coll) => call(who, 'GET', `/${coll}`);
const del = (who, p) => call(who, 'DELETE', `/${p}`);
// One atomic write; `serverTime` fields are set to the request time, exactly
// like serverTimestamp() in the SDK. `mask` makes it an update of those keys.
async function write(who, p, data, { serverTime = [], mask = null, mustExist = null } = {}) {
  const w = { update: { name: `projects/${PROJECT}/databases/(default)/documents/${p}`, fields: fields(data) } };
  if (mask) w.updateMask = { fieldPaths: mask };
  if (serverTime.length) w.updateTransforms = serverTime.map(f => ({ fieldPath: f, setToServerValue: 'REQUEST_TIME' }));
  if (mustExist !== null) w.currentDocument = { exists: mustExist };
  return call(who, 'POST', ':commit', { writes: [w] });
}
const allowed = (s) => s === 200;
const denied = (s) => s === 403;

async function seed() {
  await fetch(`http://${HOST}/emulator/v1/projects/${PROJECT}/databases/(default)/documents`, { method: 'DELETE' });
  await write('owner', 'order_blocks/list', { blockedPhones: ['9111111111'] });
  await write('owner', 'orders/alice-order', { ...order('alice-uid'), placedAt: 'x' });
  await write('owner', 'deliveries/ACTIVECODE1', { active: true, orderNo: 'MD1', address: '1 Main St', phone: '9876543210', riderLat: null, riderLng: null, riderAt: null, riderName: null, riderPhone: null, riderAccuracy: null });
  await write('owner', 'deliveries/CLOSEDCODE', { active: false, orderNo: 'MD0', address: '2 Old St', phone: '9876500000' });
  await write('owner', 'order_blocks_public/h_abc', { blocked: true });
  await write('owner', 'order_blocks_public/hashes', { hashes: ['abc'] });
  await write('owner', 'customers/c1', { name: 'Secret', balance: 5000 });
  await write('owner', 'admin_audit_log/e1', { action: 'x', detail: 'y', by: 'admin', at: 'then' });
  await write('owner', 'products/p1', { name: 'Paneer' });
}

function order(uid, over = {}) {
  return {
    orderNo: 'MDTEST', items: [{ pk: 'paneer', vid: '1kg', qty: 2, price: 400 }],
    subtotal: 800, gst: 40, delivery: 0, platform: 2, total: 842, payment: 'cod',
    // Same shape as buildOrderDoc() in www/index.html, which always sends
    // company and gstin (null for personal customers).
    customerType: 'b2c', company: null, gstin: null, name: 'Alice', phone: '9876543210', address: 'Pune',
    status: 'placed', createdByUid: uid, ...over,
  };
}
const newOrder = (who, uid, over) => write(who, `orders/o-${Math.random().toString(36).slice(2)}`, order(uid, over), { serverTime: ['placedAt'], mustExist: false });

async function main() {
  await seed();

  console.log('— orders');
  ok(allowed(await newOrder('alice', 'alice-uid')), 'a customer can place a well-formed order');
  ok(denied(await newOrder('anon', 'alice-uid')), 'no session -> no order');
  ok(denied(await newOrder('alice', 'bob-uid')), 'cannot place an order owned by someone else');
  ok(denied(await newOrder('alice', 'alice-uid', { total: 1 })), 'forged total that does not add up is refused');
  ok(denied(await newOrder('alice', 'alice-uid', { status: 'delivered' })), 'cannot create an order in a later status');
  ok(denied(await newOrder('alice', 'alice-uid', { items: [{ pk: 'paneer', vid: '1kg', qty: 2.5, price: 400 }], subtotal: 1000, gst: 50, total: 1052 })),
    'fractional quantity is refused (new)');
  ok(denied(await newOrder('alice', 'alice-uid', { payment: 'paid' })), 'payment must be credit/cod/online, not "paid" (new)');
  ok(allowed(await newOrder('alice', 'alice-uid', { payment: 'online' })), 'payment "online" still accepted from the app');
  ok(denied(await newOrder('alice', 'alice-uid', { phone: '9111111111' })), 'a customer on hold cannot order');
  ok(denied(await write('alice', `orders/o-extra`, { ...order('alice-uid'), priceVerified: true }, { serverTime: ['placedAt'], mustExist: false })),
    'cannot pre-mark an order as price-verified');
  ok(allowed(await get('alice', 'orders/alice-order')), 'owner can read their order');
  ok(denied(await get('bob', 'orders/alice-order')), 'another customer cannot read it');
  ok(denied(await list('alice', 'orders')), 'customers cannot list orders');
  ok(denied(await write('alice', 'orders/alice-order', { total: 1 }, { mask: ['total'] })), 'owner cannot change the total');
  ok(denied(await write('alice', 'orders/alice-order', { status: 'confirmed' }, { mask: ['status'] })), 'owner cannot confirm their own order');
  ok(denied(await write('bob', 'orders/alice-order', { status: 'cancelled' }, { mask: ['status'] })), 'another customer cannot cancel it');
  ok(allowed(await write('alice', 'orders/alice-order', { status: 'cancelled' }, { mask: ['status'] })), 'owner can cancel while cancellable');
  ok(allowed(await write('admin', 'orders/alice-order', { status: 'confirmed' }, { mask: ['status'] })), 'admin can move an order on');

  console.log('— deliveries');
  ok(allowed(await get('alice', 'deliveries/ACTIVECODE1')), 'whoever holds the code can open a live delivery');
  ok(denied(await get('anon', 'deliveries/ACTIVECODE1')), 'no session -> no delivery');
  ok(denied(await get('alice', 'deliveries/CLOSEDCODE')), 'a finished delivery (address, phone) is no longer readable (new)');
  ok(allowed(await get('admin', 'deliveries/CLOSEDCODE')), 'admin can still read finished deliveries');
  ok((await get('alice', 'deliveries/NOSUCHCODE')) === 404, 'an unknown code is a clean not-found, not an error');
  ok(denied(await list('alice', 'deliveries')), 'deliveries can never be listed');
  const loc = { riderLat: 18.52, riderLng: 73.85, riderAccuracy: 12, riderName: 'Suresh', riderPhone: '9876500001' };
  const locMask = ['riderLat', 'riderLng', 'riderAt', 'riderAccuracy', 'riderName', 'riderPhone'];
  ok(allowed(await write('bob', 'deliveries/ACTIVECODE1', loc, { mask: locMask.filter(f => f !== 'riderAt'), serverTime: ['riderAt'] })),
    'rider posts a position stamped with the server clock');
  ok(denied(await write('bob', 'deliveries/ACTIVECODE1', { ...loc, riderAt: '2020-01-01' }, { mask: locMask })),
    'rider cannot back-date a position (new)');
  ok(denied(await write('bob', 'deliveries/ACTIVECODE1', { ...loc, riderAccuracy: 'x' }, { mask: locMask.filter(f => f !== 'riderAt'), serverTime: ['riderAt'] })),
    'accuracy must be a number (new)');
  ok(denied(await write('bob', 'deliveries/ACTIVECODE1', { address: 'Elsewhere' }, { mask: ['address'] })), 'rider cannot change the address');
  ok(denied(await write('bob', 'deliveries/CLOSEDCODE', loc, { mask: locMask.filter(f => f !== 'riderAt'), serverTime: ['riderAt'] })),
    'no positions after the trip is closed');

  console.log('— hold markers');
  ok(allowed(await get('anon', 'order_blocks_public/h_abc')), 'the app can ask about its own number');
  ok(denied(await get('anon', 'order_blocks_public/hashes')), 'the old all-hashes list is not public any more (new)');
  ok(denied(await list('anon', 'order_blocks_public')), 'hold markers cannot be listed (new)');
  ok(denied(await write('alice', 'order_blocks_public/h_mine', { blocked: false })), 'customers cannot write hold markers');
  ok(denied(await get('alice', 'order_blocks/list')), 'the real hold list is admin-only');

  console.log('— admin audit log');
  const entry = { action: 'order_status', detail: 'MD1: placed -> confirmed', by: 'admin' };
  ok(allowed(await write('admin', 'admin_audit_log/n1', entry, { serverTime: ['at'], mustExist: false })), 'admin can append an entry');
  ok(denied(await write('admin', 'admin_audit_log/e1', { detail: 'rewritten' }, { mask: ['detail'] })), 'even the admin cannot edit an entry (new)');
  ok(denied(await del('admin', 'admin_audit_log/e1')), 'even the admin cannot delete an entry (new)');
  ok(denied(await write('admin', 'admin_audit_log/n2', { ...entry, at: '2001-01-01' }, { mustExist: false })), 'entries carry the server time, not a chosen one (new)');
  ok(denied(await write('alice', 'admin_audit_log/n3', entry, { serverTime: ['at'], mustExist: false })), 'customers cannot write to the audit log');
  ok(allowed(await list('admin', 'admin_audit_log')), 'admin can read the audit log');
  ok(denied(await list('alice', 'admin_audit_log')), 'customers cannot read the audit log');

  console.log('— catalogue, config, everything else');
  ok(allowed(await get('anon', 'products/p1')), 'catalogue is public to read');
  ok(denied(await write('alice', 'products/p1', { name: 'Free paneer' }, { mask: ['name'] })), 'customers cannot change products/prices');
  ok(allowed(await write('admin', 'products/p1', { name: 'Paneer 1kg' }, { mask: ['name'] })), 'admin can change products');
  ok(denied(await write('alice', 'app_config/singleton', { gstRate: 0 })), 'customers cannot change GST/fees');
  ok(denied(await get('alice', 'customers/c1')), 'customers cannot read customer records');
  ok(denied(await write('alice', 'customers/c1', { balance: 999999 }, { mask: ['balance'] })), 'customers cannot change a balance');
  ok(allowed(await get('admin', 'customers/c1')), 'admin can read customer records');
  ok(allowed(await write('admin', 'deploy_control/request', { requested: true })), 'admin can still write other admin docs');

  console.log('— customer accounts & device tokens');
  ok(allowed(await write('alice', 'customer_accounts/alice-uid_9876543210', { phone: '9876543210', type: 'b2c', name: 'Alice', bankVerified: false }, { mustExist: false })),
    'a customer can sync their own account');
  ok(denied(await write('alice', 'customer_accounts/bob-uid_9876543211', { phone: '9876543211', type: 'b2c', bankVerified: false }, { mustExist: false })),
    'cannot write someone else\'s account');
  ok(denied(await write('alice', 'customer_accounts/alice-uid_9876543210', { admin: { type: 'b2b' } }, { mask: ['admin'] })),
    'cannot set the office\'s own fields on their account');
  ok(denied(await get('bob', 'customer_accounts/alice-uid_9876543210')), 'another customer cannot read it');
  ok(allowed(await write('alice', 'device_tokens/tok-a', { token: 'tok-a', audience: 'b2c', uid: 'alice-uid' })), 'a device registers its own push token');
  ok(denied(await write('bob', 'device_tokens/tok-a', { token: 'tok-a', audience: 'b2b', uid: 'bob-uid' })), 'cannot take over another device\'s token');
  ok(denied(await get('alice', 'device_tokens/tok-a')), 'push tokens are not readable by customers');

  console.log('— R1: verified phone identity');
  ok(allowed(await newOrder('aliceV', 'alice-uid', { verifiedPhone: '+919876543210' })), 'a phone-verified customer orders under their own number');
  ok(denied(await newOrder('aliceV', 'alice-uid', { phone: '9876543211' })), 'a phone-verified customer cannot order as another number');
  ok(denied(await newOrder('aliceV', 'alice-uid', { verifiedPhone: '+919876543211' })), 'verifiedPhone must be the verified number');
  ok(denied(await newOrder('alice', 'alice-uid', { verifiedPhone: '+919876543210' })), 'an anonymous session cannot claim a verified phone');
  ok(denied(await newOrder('demoV', 'demo-uid', { phone: '9876543210' })), 'the demo/test number cannot place orders as a real customer');
  ok(allowed(await newOrder('demoV', 'demo-uid', { phone: '9000000000', verifiedPhone: '+919000000000' })), 'the demo number orders only as itself');
  await write('owner', 'orders/v-order', { ...order('alice-uid'), verifiedPhone: '+919876543210', placedAt: 'x' });
  ok(allowed(await get('aliceV2', 'orders/v-order')), 'the same verified number on another device can read its order');
  ok(allowed(await write('aliceV2', 'orders/v-order', { status: 'cancelled' }, { mask: ['status'] })), '…and cancel it while cancellable');
  ok(denied(await get('demoV', 'orders/v-order')), 'a different verified number cannot read it');
  ok(denied(await get('aliceV2', 'orders/alice-order')), 'orders placed before verification stay with the device that placed them');
  ok(allowed(await write('aliceV', 'customer_accounts/alice-uid_9876543210', { phone: '9876543210', type: 'b2c', name: 'Alice V', bankVerified: false })),
    'a verified customer updates their own account (created before verification)');
  ok(denied(await write('aliceV2', 'customer_accounts/alice-2nd-device_9876543211', { phone: '9876543211', type: 'b2c', bankVerified: false }, { mustExist: false })),
    'a verified customer cannot create an account for another number');
  const rfd = (uid, phone) => ({ reason: 'other', phone, customerType: 'b2c', status: 'open', createdByUid: uid });
  ok(denied(await write('aliceV', 'driver_requests/r-v1', rfd('alice-uid', '9876543211'), { serverTime: ['createdAt'], mustExist: false })),
    'a verified customer cannot request a driver as another number');
  ok(allowed(await write('aliceV', 'driver_requests/r-v2', rfd('alice-uid', '9876543210'), { serverTime: ['createdAt'], mustExist: false })),
    '…but can as themselves');

  console.log('— R1: enforcement switch (app_config/security.requirePhoneAuth)');
  ok(denied(await write('alice', 'app_config/security', { requirePhoneAuth: false })), 'customers cannot touch the switch');
  ok(allowed(await newOrder('alice', 'alice-uid')), 'switch off: older app builds (anonymous) still order');
  await write('owner', 'app_config/security', { requirePhoneAuth: true });
  ok(denied(await newOrder('alice', 'alice-uid')), 'switch on: an anonymous session can no longer order');
  ok(denied(await write('alice', 'customer_accounts/alice-uid_9876543210', { phone: '9876543210', type: 'b2c', name: 'Alice A', bankVerified: false })),
    'switch on: an anonymous session can no longer write an account');
  ok(denied(await write('alice', 'driver_requests/r-a1', rfd('alice-uid', '9876543210'), { serverTime: ['createdAt'], mustExist: false })),
    'switch on: an anonymous session can no longer request a driver');
  ok(allowed(await newOrder('aliceV', 'alice-uid', { verifiedPhone: '+919876543210' })), 'switch on: a verified customer still orders');
  ok(allowed(await get('alice', 'orders/alice-order')), 'switch on: existing customers can still read their past orders');
  ok(allowed(await get('anon', 'products/p1')), 'switch on: the catalogue stays public');
  ok(allowed(await write('admin', 'app_config/security', { requirePhoneAuth: false })), 'the admin can turn the switch back off');

  console.log('— server-only collections (R1/R11/R12)');
  await write('owner', 'admin_sessions/s1', { adminId: 'a', revokedAt: 123 });
  await write('owner', 'rate_limits/k1', { count: 5 });
  await write('owner', 'customer_phones/9876543210', { customerId: 'c1' });
  for (const p of ['admin_sessions/s1', 'admin_security/_global', 'rate_limits/k1', 'customer_phones/9876543210', 'admin_recovery/challenge']) {
    ok(denied(await get('admin', p)), `even the admin website cannot read ${p.split('/')[0]}`);
  }
  ok(denied(await write('admin', 'admin_sessions/s1', { adminId: 'a', revokedAt: null })), 'a stolen admin browser session cannot un-revoke a backend session');
  ok(denied(await write('admin', 'admin_security/_global', { notBefore: 0 })), '…or roll back "sign out everywhere"');
  ok(denied(await write('admin', 'rate_limits/k1', { count: 0 })), '…or reset a rate-limit counter');
  ok(denied(await write('admin', 'customer_phones/9876543210', { customerId: 'attacker' })), '…or relink a customer\'s phone');
  ok(denied(await write('aliceV', 'customer_phones/9876543210', { customerId: 'c1' })), 'customers cannot touch the phone index');

  console.log('— Notify me when back in stock (stock_alerts)');
  await write('owner', 'products/cow-milk', { name: 'Cow Milk', variants: [{ id: 'v2', label: '1L', stock: 'out' }] });
  const alertDoc = (uid, over = {}) => ({ uid, phone: '9876543210', name: 'Alice', audience: 'b2c', productKey: 'cow-milk', variantId: 'v2',
    productName: 'Cow Milk', variantLabel: '1L pouch', status: 'waiting', ...over });
  const A1 = 'stock_alerts/alice-uid_cow-milk_v2';
  const mk = (who, path, d) => write(who, path, d, { serverTime: ['createdAt'] });
  ok(allowed(await mk('alice', A1, alertDoc('alice-uid'))), 'a customer can ask to be notified');
  ok(allowed(await get('alice', A1)), '…and see their own request');
  ok(denied(await get('bob', A1)), 'another customer cannot see it');
  ok(denied(await list('bob', 'stock_alerts')), 'customers cannot list everyone\'s requests');
  ok(allowed(await list('admin', 'stock_alerts')), 'the office can list all requests');
  ok(denied(await write('alice', A1, { status: 'notified' }, { mask: ['status'] })), 'a customer cannot mark their request notified');
  ok(allowed(await write('admin', A1, { status: 'notified' }, { mask: ['status'] })), 'the office can');
  ok(denied(await mk('bob', 'stock_alerts/alice-uid_cow-milk_v2', alertDoc('alice-uid'))), 'cannot create a request for someone else\'s uid');
  ok(denied(await mk('bob', 'stock_alerts/bob-uid_cow-milk_v1', alertDoc('bob-uid'))), 'doc id must match the pack (no duplicates under other ids)');
  ok(denied(await mk('bob', 'stock_alerts/bob-uid_no-such_v1', alertDoc('bob-uid', { productKey: 'no-such', variantId: 'v1' }))), 'only for a product that exists');
  ok(denied(await mk('bob', 'stock_alerts/bob-uid_cow-milk_v2', alertDoc('bob-uid', { status: 'notified' }))), 'new requests must be waiting');
  ok(denied(await mk('bob', 'stock_alerts/bob-uid_cow-milk_v2', alertDoc('bob-uid', { extra: 'x' }))), 'no extra fields');
  ok(denied(await mk('bob', 'stock_alerts/bob-uid_cow-milk_v2', alertDoc('bob-uid', { phone: '12345' }))), 'phone must be a valid mobile number');
  ok(denied(await mk('bob', 'stock_alerts/bob-uid_cow-milk_v2', alertDoc('bob-uid', { name: 'x'.repeat(200) }))), 'name length is capped');
  ok(denied(await mk('anon', 'stock_alerts/x_cow-milk_v2', alertDoc('x'))), 'signed-out callers cannot create requests');
  ok(denied(await write('bob', 'stock_alerts/bob-uid_cow-milk_v2', { ...alertDoc('bob-uid'), createdAt: 'yesterday' })), 'createdAt must be the server time');
  ok(denied(await mk('aliceV', 'stock_alerts/alice-uid_cow-milk_v2', alertDoc('alice-uid', { phone: '9123456789' }))), 'a verified customer can only ask under their own number');
  ok(denied(await del('bob', A1)), 'another customer cannot withdraw it');
  ok(allowed(await del('alice', A1)), 'the customer can withdraw their own request');
  ok(allowed(await mk('alice', A1, alertDoc('alice-uid'))), '…and ask again');
  ok(allowed(await del('admin', A1)), 'the office can remove a request');

  console.log('\nFIRESTORE RULES (emulator): ' + pass + ' passed, ' + fail + ' failed');
  process.exit(fail ? 1 : 0);
}
main().catch(e => { console.error(e); process.exit(1); });
