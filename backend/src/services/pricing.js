'use strict';
/* One definition of what an order should cost, used by both:
     - backend/src/routes/orders.js   (prices a new order server-side), and
     - backend/scripts/verify-order-prices.js (re-checks every order the app
       wrote straight to Firestore while the backend is not deployed).
   It mirrors cartTotals() / unitPrice() / movMet() in www/index.html, so a
   genuine order from the app always passes and a hand-edited one does not.
   Keep the three in step if any of them changes.

   Pure functions, no dependencies: the cron scripts require this file
   without installing anything. */

// Same fallbacks the app uses when app_config/singleton lacks a field
// (APPCFG defaults in www/index.html).
const CONFIG_DEFAULTS = Object.freeze({
  gstRate: 0.05,
  platformFee: 2,
  deliveryFee: 0,
  freeDeliveryAbove: 0,
  minOrderValue: 2000,
});

function num(v, fallback) {
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
}

function pricingConfig(cfg) {
  const c = cfg || {};
  return {
    gstRate: num(c.gstRate, CONFIG_DEFAULTS.gstRate),
    platformFee: num(c.platformFee, CONFIG_DEFAULTS.platformFee),
    deliveryFee: num(c.deliveryFee, CONFIG_DEFAULTS.deliveryFee),
    freeDeliveryAbove: num(c.freeDeliveryAbove, CONFIG_DEFAULTS.freeDeliveryAbove),
    minOrderValue: num(c.minOrderValue, CONFIG_DEFAULTS.minOrderValue),
  };
}

// Business customers pay the wholesale (b2b) price, everyone else the MRP.
function unitPriceFor(variant, customerType) {
  if (!variant) return null;
  const p = Number(customerType === 'b2b' ? variant.b2b : variant.mrp);
  return Number.isFinite(p) && p > 0 ? p : null;
}

const round2 = (x) => Math.round(x * 100) / 100;

// Totals for a subtotal, exactly as cartTotals() computes them.
function totalsFor(subtotal, customerType, cfg, hasItems = true) {
  const c = pricingConfig(cfg);
  const isB2B = customerType === 'b2b';
  const gst = round2(subtotal * c.gstRate);
  const delivery = (isB2B || subtotal >= c.freeDeliveryAbove) ? 0 : c.deliveryFee;
  const platform = hasItems ? c.platformFee : 0;
  return { subtotal, gst, delivery, platform, total: round2(subtotal + gst + delivery + platform) };
}

// Minimum order value applies to business accounts only (movMet()).
function minOrderFor(customerType, cfg) {
  return customerType === 'b2b' ? pricingConfig(cfg).minOrderValue : 0;
}

/* Re-check an order the app wrote, against the live catalogue and config.
   Returns a list of human-readable problems; empty means it is consistent.
   `productsById` maps product id -> product doc ({ variants: [...] }). */
const TOLERANCE = 1; // rupees: absorbs rounding, never a whole fee or tax

function checkOrder(order, productsById, cfg) {
  const problems = [];
  const type = order && order.customerType === 'b2b' ? 'b2b' : 'b2c';
  const items = Array.isArray(order && order.items) ? order.items : [];
  if (!items.length) problems.push('order has no items');

  let expectedSub = 0;
  let declaredSub = 0;
  for (const item of items) {
    const label = (item && (item.name || item.pk)) || 'item';
    const qty = Number(item && item.qty);
    const price = Number(item && item.price);
    if (!Number.isInteger(qty) || qty <= 0) problems.push(`${label}: quantity ${item && item.qty} is not a whole positive number`);
    const product = productsById[item && item.pk];
    const variant = product && (product.variants || []).find((v) => v.id === item.vid);
    const expected = unitPriceFor(variant, type);
    declaredSub += (Number.isFinite(price) ? price : 0) * (Number.isFinite(qty) ? qty : 0);
    if (expected == null) {
      problems.push(`${label}: product/variant no longer exists`);
      expectedSub += (Number.isFinite(price) ? price : 0) * (Number.isFinite(qty) ? qty : 0);
      continue;
    }
    expectedSub += expected * (Number.isFinite(qty) ? qty : 0);
    if (!Number.isFinite(price) || Math.abs(price - expected) > TOLERANCE) {
      problems.push(`${label}: charged ₹${item.price}, catalogue price is ₹${expected}`);
    }
    const moq = Number(variant.moq) || 1;
    if (Number.isFinite(qty) && qty < moq) problems.push(`${label}: quantity ${qty} is below the minimum of ${moq}`);
  }

  const sub = Number(order && order.subtotal);
  if (!Number.isFinite(sub) || Math.abs(sub - declaredSub) > TOLERANCE) {
    problems.push(`subtotal ₹${order && order.subtotal} does not equal its items (₹${round2(declaredSub)})`);
  }

  // Charges are checked against what the catalogue says the subtotal should
  // be, so a lowered item price cannot also shrink the tax and fees.
  const want = totalsFor(expectedSub, type, cfg, items.length > 0);
  const checks = [['gst', 'GST'], ['delivery', 'delivery fee'], ['platform', 'platform fee']];
  for (const [field, name] of checks) {
    const got = Number((order && order[field]) ?? 0);
    if (!Number.isFinite(got) || got + TOLERANCE < want[field]) {
      problems.push(`${name} ₹${order && order[field] != null ? order[field] : 0} is below the expected ₹${want[field]}`);
    }
  }
  const total = Number(order && order.total);
  if (!Number.isFinite(total) || total + TOLERANCE < want.total) {
    problems.push(`order total ₹${order && order.total} is below the expected ₹${want.total}`);
  }

  const mov = minOrderFor(type, cfg);
  if (mov && expectedSub < mov) problems.push(`subtotal ₹${round2(expectedSub)} is below the ₹${mov} minimum order`);

  return problems;
}

module.exports = { CONFIG_DEFAULTS, pricingConfig, unitPriceFor, totalsFor, minOrderFor, checkOrder, TOLERANCE };
