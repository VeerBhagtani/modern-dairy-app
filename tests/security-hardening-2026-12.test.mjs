// Regression tests for the 2026-12-18 security pass. Each block names the
// finding it locks in. Pure logic and static checks only — the Firestore
// rules themselves are exercised against the emulator by
// tests/firestore-rules.emulator.mjs.
import { createRequire } from 'module';
import { fileURLToPath } from 'url';
import path from 'path';
import fs from 'fs';
import vm from 'vm';
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(path.join(ROOT, 'backend') + '/');
const read = (f) => fs.readFileSync(path.join(ROOT, f), 'utf8');

let pass = 0, fail = 0;
const ok = (c, m) => { c ? pass++ : fail++; console.log((c ? '  PASS  ' : '  FAIL  ') + m); };

const pricing = require('./src/services/pricing');
const CATALOGUE = {
  paneer: { variants: [{ id: '1kg', label: '1 kg', mrp: 400, b2b: 340, moq: 2 }] },
  milk: { variants: [{ id: '1l', label: '1 L', mrp: 70, b2b: 60, moq: 1 }] },
};
const CFG = { gstRate: 0.05, platformFee: 2, deliveryFee: 30, freeDeliveryAbove: 500, minOrderValue: 2000 };

// ── Pricing module mirrors the app's own cartTotals() exactly ────────────
{
  const app = read('www/index.html');
  const src = app.slice(app.indexOf('function cartTotals(){'), app.indexOf('function movMet(){'));
  ok(src.length > 50 && src.length < 2000, 'found cartTotals() in www/index.html');
  const cases = [
    { b2b: false, cart: [{ price: 70, qty: 3 }] },              // below free-delivery
    { b2b: false, cart: [{ price: 400, qty: 2 }] },             // above free-delivery
    { b2b: true, cart: [{ price: 340, qty: 7 }, { price: 60, qty: 9 }] },
    { b2b: false, cart: [{ price: 33.33, qty: 3 }] },           // GST rounding to paise
  ];
  for (const c of cases) {
    const ctx = { S: { cart: c.cart }, APPCFG: { ...CFG }, isB2B: () => c.b2b, Number, Math };
    vm.runInNewContext(src + '; result = cartTotals();', ctx);
    const sub = c.cart.reduce((s, i) => s + i.price * i.qty, 0);
    const mine = pricing.totalsFor(sub, c.b2b ? 'b2b' : 'b2c', CFG, c.cart.length > 0);
    ok(Math.abs(mine.gst - ctx.result.gst) < 1e-9 && mine.delivery === ctx.result.del
       && mine.platform === ctx.result.plat && Math.abs(mine.total - ctx.result.total) < 1e-9,
      `totalsFor matches the app for ${c.b2b ? 'b2b' : 'b2c'} subtotal ${sub}`);
  }
  ok(pricing.minOrderFor('b2b', CFG) === 2000 && pricing.minOrderFor('b2c', CFG) === 0,
    'minimum order applies to business accounts only, like movMet()');
}

// ── Finding: backend charged everyone the wholesale (b2b) price ─────────
{
  const v = CATALOGUE.paneer.variants[0];
  ok(pricing.unitPriceFor(v, 'b2b') === 340, 'business customer pays the b2b price');
  ok(pricing.unitPriceFor(v, 'b2c') === 400, 'personal customer pays the MRP, not the b2b price');
  ok(pricing.unitPriceFor({ mrp: 0, b2b: 0 }, 'b2c') === null, 'a variant with no price is refused, never priced at 0');
  const route = read('backend/src/routes/orders.js');
  ok(!/variant\.b2b\s*\?\?\s*variant\.mrp/.test(route), 'order route no longer hard-codes the b2b price');
  ok(/customerSnap\.data\(\)\.customerType/.test(route) && /unitPriceFor\(variant, customerType\)/.test(route),
    'order route prices by the customer record, not the request');
}

// ── Finding: the price check missed stripped GST / fees / MOQ ───────────
{
  const goodB2C = () => {
    const items = [{ pk: 'paneer', vid: '1kg', name: 'Paneer', qty: 2, price: 400 }];
    const t = pricing.totalsFor(800, 'b2c', CFG);
    return { customerType: 'b2c', items, subtotal: t.subtotal, gst: t.gst, delivery: t.delivery, platform: t.platform, total: t.total };
  };
  const goodB2B = () => {
    const items = [{ pk: 'paneer', vid: '1kg', name: 'Paneer', qty: 6, price: 340 }];
    const t = pricing.totalsFor(2040, 'b2b', CFG);
    return { customerType: 'b2b', items, subtotal: t.subtotal, gst: t.gst, delivery: t.delivery, platform: t.platform, total: t.total };
  };
  ok(pricing.checkOrder(goodB2C(), CATALOGUE, CFG).length === 0, 'a genuine personal order passes');
  ok(pricing.checkOrder(goodB2B(), CATALOGUE, CFG).length === 0, 'a genuine business order passes');

  const noGst = goodB2C(); noGst.total -= noGst.gst; noGst.gst = 0;
  ok(pricing.checkOrder(noGst, CATALOGUE, CFG).some(p => /GST/.test(p)), 'GST stripped to 0 is flagged');
  const noFee = goodB2C(); noFee.total -= noFee.platform; noFee.platform = 0;
  ok(pricing.checkOrder(noFee, CATALOGUE, CFG).some(p => /platform fee/.test(p)), 'platform fee stripped is flagged');
  const noDel = goodB2C(); noDel.items[0].qty = 1; noDel.items = [{ pk: 'milk', vid: '1l', name: 'Milk', qty: 2, price: 70 }];
  Object.assign(noDel, { subtotal: 140, gst: 7, delivery: 0, platform: 2, total: 149 });
  ok(pricing.checkOrder(noDel, CATALOGUE, CFG).some(p => /delivery fee/.test(p)), 'delivery fee dropped below free-delivery threshold is flagged');
  const cheap = goodB2C(); cheap.items[0].price = 1;
  ok(pricing.checkOrder(cheap, CATALOGUE, CFG).some(p => /catalogue price/.test(p)), 'tampered item price is flagged');
  const typeLie = goodB2C(); typeLie.items[0].price = 340; // b2b price on a b2c order
  ok(pricing.checkOrder(typeLie, CATALOGUE, CFG).length > 0, 'b2b price on a b2c order is flagged');
  const subLie = goodB2C(); subLie.subtotal = 100; subLie.total = 100 + subLie.gst + subLie.platform;
  ok(pricing.checkOrder(subLie, CATALOGUE, CFG).some(p => /subtotal/.test(p)), 'subtotal that does not match its items is flagged');
  const underMoq = goodB2C(); underMoq.items[0].qty = 1; underMoq.subtotal = 400;
  Object.assign(underMoq, pricing.totalsFor(400, 'b2c', CFG));
  ok(pricing.checkOrder(underMoq, CATALOGUE, CFG).some(p => /minimum of 2/.test(p)), 'quantity under the MOQ is flagged');
  const frac = goodB2C(); frac.items[0].qty = 2.5;
  ok(pricing.checkOrder(frac, CATALOGUE, CFG).some(p => /whole positive/.test(p)), 'fractional quantity is flagged');
  const smallB2B = goodB2B(); smallB2B.items[0].qty = 2;
  Object.assign(smallB2B, pricing.totalsFor(680, 'b2b', CFG));
  ok(pricing.checkOrder(smallB2B, CATALOGUE, CFG).some(p => /minimum order/.test(p)), 'business order under the minimum order value is flagged');
  const ghost = goodB2C(); ghost.items[0].pk = 'nope';
  ok(pricing.checkOrder(ghost, CATALOGUE, CFG).some(p => /no longer exists/.test(p)), 'unknown product is flagged');
  ok(pricing.checkOrder({ customerType: 'b2c', items: [] }, CATALOGUE, CFG).length > 0, 'an order with no items is flagged');

  const { verdictPatch } = require('./scripts/verify-order-prices.js');
  ok(verdictPatch({ status: 'placed' }, ['x']).status === 'pending_confirmation', 'a flagged new order is held for confirmation');
  ok(!('status' in verdictPatch({ status: 'out_for_delivery' }, ['x'])), 'a flagged order the office already moved keeps its status');
  ok(!('status' in verdictPatch({ status: 'cancelled' }, ['x'])), 'a flagged order the customer cancelled stays cancelled');
  ok(verdictPatch({ status: 'placed' }, []).priceMismatch === false, 'a clean order is marked verified without a flag');
}

// ── Finding: apply-audit-fixes would run a fork's PR with the DB key ─────
{
  const { pickAuditPr, untrustedEnv } = require('./scripts/apply-audit-fixes.js');
  const bot = { login: 'app/github-actions', is_bot: true };
  const prs = [
    { number: 40, headRefName: 'nightly-audit/attacker', isCrossRepository: true, author: { login: 'mallory' } },
    { number: 41, headRefName: 'nightly-audit/spoof', isCrossRepository: false, author: { login: 'mallory' } },
    { number: 42, headRefName: 'nightly-audit/forkbot', isCrossRepository: true, author: bot },
    { number: 30, headRefName: 'nightly-audit/real', isCrossRepository: false, author: bot },
    { number: 50, headRefName: 'feature/x', isCrossRepository: false, author: bot },
  ];
  ok(pickAuditPr(prs)?.number === 30, 'only a same-repo PR by the audit bot is picked (forks and impostors skipped)');
  ok(pickAuditPr([prs[0], prs[1], prs[2]]) === null, 'no qualifying PR -> nothing is run');
  ok(pickAuditPr(undefined) === null, 'bad gh output -> nothing is run');
  const env = untrustedEnv({ PATH: '/bin', FCM_SERVICE_ACCOUNT_JSON: 'x', GH_TOKEN: 'y', GITHUB_TOKEN: 'z', ANTHROPIC_API_KEY: 'k' });
  ok(env.PATH === '/bin' && !env.FCM_SERVICE_ACCOUNT_JSON && !env.GH_TOKEN && !env.GITHUB_TOKEN && !env.ANTHROPIC_API_KEY,
    'the PR\'s tests run with every secret removed from the environment');
  const src = read('backend/scripts/apply-audit-fixes.js');
  const afterTests = src.slice(src.indexOf("shOk('node scripts/check-secrets-placeholder.js', safe)"));
  ok(!/\bsh\(|shOk\(/.test(afterTests.slice(afterTests.indexOf('\n'))) , 'no command is spawned after the PR\'s code has run');
  const nightly = read('backend/scripts/nightly-audit.js');
  ok(/env: CHECK_ENV/.test(nightly) && /delete env\[k\]/.test(nightly), 'nightly audit checks run without secrets in their environment');
}

// ── Finding: "Pay online" took no payment but read "Paid online" ────────
{
  const app = read('www/index.html');
  ok(/const ONLINE_PAYMENT_READY = false;/.test(app), 'online payment is off until a server verifies payments');
  ok(/\$\{onlinePaymentAllowed\(\)\?`<button class="card mb-8"/.test(app), 'the Pay online option renders only when allowed');
  ok(/if\(PAY==='online' && !onlinePaymentAllowed\(\)\) PAY='cod';/.test(app), 'a stale online selection falls back to pay on delivery');
  ok(!/'Paid online'/.test(app), 'no order is ever labelled "Paid online"');
  const admin = read('legal/admin/index.html');
  ok(/function paymentLabel\(p\)/.test(admin) && /\$\{paymentLabel\(o\.payment\)\}/.test(admin), 'the office sees each order\'s payment method');
  ok(/NOT verified/.test(admin), 'an online order is flagged to the office as unverified');
  ok(/<span class="muted">GST<\/span><span>\$\{money\(o\.gst\)\}/.test(admin), 'the office sees GST on each order');
}

// ── Finding: public list of blocked-phone hashes ────────────────────────
{
  const admin = read('legal/admin/index.html');
  const app = read('www/index.html');
  ok(/batch\.set\(doc\(db,'order_blocks_public','hashes'\), \{ hashes: \[\] \}\)/.test(admin), 'the old public hash list is emptied');
  ok(/order_blocks_public',blockDocId\(h\)\), \{ blocked:true \}/.test(admin), 'one public marker per blocked number');
  ok(/order_blocks_public\/h_' \+ mine/.test(app) && !/order_blocks_public\/hashes/.test(app), 'the app asks about its own number only');
}

// ── Admin audit trail covers order decisions ─────────────────────────────
{
  const admin = read('legal/admin/index.html');
  ok(/logAdmin\('order_status'/.test(admin), 'order status changes are audit-logged');
  ok(/logAdmin\('order_denied'/.test(admin), 'order denials are audit-logged');
}

// ── Closed deliveries: app and rider page treat a refusal as "completed" ─
{
  const ride = read('legal/ride/index.html');
  ok(/err\.code === 'permission-denied'\) \{ finishTrip\(\)/.test(ride), 'rider page: a closed trip shows as complete');
  const app = read('www/index.html');
  ok(/e\.code === 'permission-denied'\)\s*\n?\s*\? 'That delivery has already been completed\.'/.test(app), 'app rider mode: a closed trip shows as complete');
}

// ── Invoice page says what it is ─────────────────────────────────────────
ok(/not a tax invoice and not proof of payment/.test(read('legal/invoice/index.html')), 'customer invoice copy is labelled as not a tax invoice or receipt');

// ── Rules text sanity (behaviour is tested in the emulator suite) ────────
{
  const rules = read('backend/firestore.rules');
  ok(/match \/admin_audit_log\/\{entryId\}/.test(rules) && /coll != 'admin_audit_log'/.test(rules), 'audit log is append-only in the rules');
  ok(!/match \/\{document=\*\*\} \{/.test(rules), 'no bare catch-all that would override the audit-log rule');
  ok(/resource\.data\.active == true/.test(rules), 'finished deliveries are not readable');
  ok(/item\.qty is int/.test(rules), 'order quantities must be whole numbers');
  ok(/payment in \['credit', 'cod', 'online'\]/.test(rules), 'payment is one of the app\'s three methods');
}

console.log('\nSECURITY HARDENING 2026-12: ' + pass + ' passed, ' + fail + ' failed');
process.exit(fail ? 1 : 0);
