// "Notify me when back in stock": the push relay's decisions and the app's
// button / in-app message. Real code, cut from the shipped files.
// (Who may read/write stock_alerts: tests/firestore-rules.emulator.mjs.)
import { createRequire } from 'module';
import { fileURLToPath } from 'url';
import path from 'path';
import fs from 'fs';
import vm from 'vm';
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(import.meta.url);
const relay = require(path.join(ROOT, 'backend/scripts/send-broadcast-push.js'));
const html = fs.readFileSync(path.join(ROOT, 'www/index.html'), 'utf8');
const admin = fs.readFileSync(path.join(ROOT, 'legal/admin/index.html'), 'utf8');

let pass = 0, fail = 0;
const ok = (c, m) => { c ? pass++ : fail++; console.log((c ? '  PASS  ' : '  FAIL  ') + m); };

console.log('— relay: who gets notified');
const products = [
  { id: 'cow-milk', name: 'Cow Milk', variants: [{ id: 'v1', stock: 'in' }, { id: 'v2', stock: 'out' }] },
  { id: 'paneer', name: 'Paneer', variants: [{ id: 'v1', stock: 'low' }] },
  { id: 'ghee', name: 'Ghee', disabled: true, variants: [{ id: 'v1', stock: 'in' }] },
  { id: 'curd', name: 'Curd', variants: [{ id: 'v1', stock: 0 }, { id: 'v2', stock: 40 }] },
];
const al = (id, pk, vid, over = {}) => ({ id, uid: 'u-' + id, productKey: pk, variantId: vid, status: 'waiting', name: 'Asha Patil', productName: 'Cow Milk', variantLabel: '1L pouch', ...over });
const alerts = [
  al('a', 'cow-milk', 'v1'), al('b', 'cow-milk', 'v2'), al('c', 'paneer', 'v1'),
  al('d', 'ghee', 'v1'), al('e', 'gone', 'v1'), al('f', 'cow-milk', 'v1', { status: 'notified' }),
  al('g', 'curd', 'v1'), al('h', 'curd', 'v2'), al('i', 'cow-milk', 'v9'),
];
const due = relay.dueStockAlerts(alerts, products).map(a => a.id).sort().join(',');
ok(due === 'a,c,h', `only waiting requests whose pack is back are due (got ${due})`);
ok(!relay.isBackInStock(products, alerts[1]), 'still out of stock: not notified');
ok(relay.isBackInStock(products, alerts[2]), '"Low stock" counts as back');
ok(!relay.isBackInStock(products, alerts[3]), 'a hidden product does not trigger it');
ok(!relay.isBackInStock(products, alerts[4]) && !relay.isBackInStock(products, alerts[8]), 'deleted product / pack: nothing sent');
ok(relay.dueStockAlerts([alerts[5]], products).length === 0, 'already-notified requests are never sent twice');

console.log('— relay: the message');
const m = relay.stockAlertMessage(alerts[0]);
ok(m.body === 'Dear Asha, Cow Milk 1L pouch is back in stock with us. Order now on Modern Dairy!', `message text: "${m.body}"`);
ok(m.title === 'Back in stock', 'title');
ok(relay.stockAlertMessage({ productName: 'Ghee' }).body.startsWith('Dear customer, Ghee is back'), 'no name: "Dear customer"');
const long = relay.stockAlertMessage({ name: 'A\n'.repeat(500), productName: 'X'.repeat(900) });
ok(!long.body.includes('\n') && long.body.length < 260, 'typed text cannot stretch or break the notification');

console.log('— relay: where it goes');
const devs = [{ id: 't1', token: 't1', uid: 'u-a' }, { id: 't2', token: 't2', uid: 'u-a', stale: true }, { id: 't3', token: 't3', uid: 'u-b' }, { id: 't4', token: 't4' }];
ok(relay.devicesFor(devs, alerts[0]).map(d => d.id).join() === 't1', 'only that customer\'s own live devices — never anyone else\'s');

console.log('— relay: reads product variants from Firestore REST');
const v = relay.fromValue({ arrayValue: { values: [{ mapValue: { fields: { id: { stringValue: 'v1' }, stock: { stringValue: 'out' }, mrp: { integerValue: '28' } } } }] } });
ok(Array.isArray(v) && v[0].id === 'v1' && v[0].stock === 'out' && v[0].mrp === 28, 'arrays and maps are decoded');

console.log('— app: Notify me button and in-app message');
const slice = (from, to) => { const a = html.indexOf(from), b = html.indexOf(to, a); if (a < 0 || b < 0) throw new Error('missing ' + from); return html.slice(a, b); };
const src = slice('const STOCK_ALERTS_KEY', 'function qtyControl(pk,v){') + slice('function qtyControl(pk,v){', '\n}\n') + '\n}\n';
function app({ stored = {}, user = { phone: '9876543210', name: 'Asha Patil' }, catalogue, failing = false } = {}) {
  const store = { mda_stock_alerts: JSON.stringify(stored) };
  const calls = [], toasts = [];
  const ctx = {
    JSON, Object, String, Date, console,
    localStorage: { getItem: k => store[k] ?? null, setItem: (k, v) => { store[k] = v; } },
    S: { user }, isB2B: () => false, icon: () => '', jsStr: s => s, esc: s => s, money: n => '₹' + n,
    unitPrice: v => v.mrp, cartQty: () => 0,
    toast: (msg) => toasts.push(msg), repaintRows: () => {},
    CATALOGUE: catalogue || { 'cow-milk': { name: 'Cow Milk', unit: 'pouch', variants: [{ id: 'v2', label: '1L', stock: 'out', mrp: 54, moq: 1 }] } },
    window: { mdStockAlert: {
      request: async (r) => { if (failing) throw new Error('net'); calls.push(['request', r]); },
      cancel: async (r) => { calls.push(['cancel', r]); },
    } },
  };
  vm.createContext(ctx);
  vm.runInContext(src, ctx);
  return { ctx, calls, toasts, store: () => JSON.parse(store.mda_stock_alerts || '{}') };
}
{
  const a = app();
  const v2 = a.ctx.CATALOGUE['cow-milk'].variants[0];
  ok(/Notify me/.test(a.ctx.qtyControl('cow-milk', v2)), 'a sold-out pack shows "Notify me" instead of "Sold out"');
  await a.ctx.toggleStockAlert('cow-milk', 'v2');
  const r = a.calls[0]?.[1];
  ok(a.calls[0]?.[0] === 'request' && r.phone === '9876543210' && r.name === 'Asha Patil' && r.productKey === 'cow-milk' && r.variantId === 'v2' && r.variantLabel === '1L pouch',
    'tapping it files the request with the customer, product and pack');
  ok(/We'll notify you when Cow Milk/.test(a.toasts[0]), 'the customer is told it is set');
  ok(/Notifying/.test(a.ctx.qtyControl('cow-milk', v2)), 'the button then shows it is set');
  await a.ctx.toggleStockAlert('cow-milk', 'v2');
  ok(a.calls[1]?.[0] === 'cancel' && /Notify me/.test(a.ctx.qtyControl('cow-milk', v2)), 'tapping again cancels it');
  const inStock = { id: 'v1', label: '500ml', stock: 'in', mrp: 28, moq: 1 };
  ok(/>Add</.test(a.ctx.qtyControl('cow-milk', inStock)), 'packs in stock keep the normal Add button');
}
{
  const a = app({ failing: true });
  await a.ctx.toggleStockAlert('cow-milk', 'v2');
  ok(/Could not save/.test(a.toasts[0]) && !Object.keys(a.store()).length, 'offline: says so and does not pretend it is set');
}
{
  const catalogue = { 'cow-milk': { name: 'Cow Milk', variants: [{ id: 'v2', label: '1L', stock: 'in' }] }, paneer: { name: 'Paneer', variants: [{ id: 'v1', label: '1kg', stock: 'out' }] } };
  const a = app({ catalogue, stored: { 'cow-milk::v2': { label: '1L pouch' }, 'paneer::v1': { label: '1kg pack' }, 'gone::v1': { label: 'x' } } });
  a.ctx.announceBackInStock();
  ok(a.toasts[0] === 'Dear Asha, Cow Milk (1L pouch) is back in stock with us!', `on opening the app: "${a.toasts[0]}"`);
  const left = Object.keys(a.store()).join();
  ok(left === 'paneer::v1', 'still-out requests stay; answered and deleted-product ones are cleared');
  a.ctx.announceBackInStock();
  ok(a.toasts.length === 1, 'the in-app message is shown once');
}
ok(/announceBackInStock\(\);\s*\n\s*await Promise\.all\(\[loadWallet\(\), loadOrders\(\)\]\)/.test(html), 'the app checks on every launch, after the live catalogue loads');
ok(/window\.mdStockAlert = \{[\s\S]*?identityFor\(a\.phone\)/.test(html), 'requests are written under the customer\'s own identity');

console.log('— admin: Notify requests tab');
ok(/data-tab="stockalerts"/.test(admin) && /startStockAlertsListener\(\);/.test(admin), 'tab exists and loads live');
ok(/function saTabLabel\(\)[\s\S]*?Notify requests/.test(admin), 'tab shows how many are waiting');
ok(/\$\{esc\(a\.name/.test(admin) && /\$\{esc\(a\.productName\)\}/.test(admin) && /\$\{esc\(g\.name\)\}/.test(admin), 'customer-typed text is escaped in the admin page');
ok(/if\(unsubStockAlerts\)\{ unsubStockAlerts\(\)/.test(admin), 'listener stops on sign-out');

console.log('\nSTOCK ALERTS: ' + pass + ' passed, ' + fail + ' failed');
process.exit(fail ? 1 : 0);
