/**
 * Pruebas automáticas de las reglas de negocio (sin red ni AWS): precios, opciones incluidas, combos,
 * cupones, promos con regalo, horario/pedidos programados y tarifas de envío.
 * Correr: npm run test:unit
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

// Base de datos temporal (nunca la de desarrollo)
process.env.STORE = 'sqlite';
process.env.DATA_DIR = mkdtempSync(path.join(tmpdir(), 'macai-test-'));

const { buildOrder, buildItems } = await import('../server/orders.js');
const { evaluateCoupon, applyCoupon } = await import('../server/coupons.js');
const { withPromoBonuses, isPromoLive } = await import('../server/promos.js');
const hours = await import('../server/hours.js');
const { parseTiers } = await import('../server/distance.js');

/* ---------------------------- Catálogo de prueba ---------------------------- */

const cat = {
  categories: [{ id: 1, name: 'Bowls', active: true }],
  groups: [
    { id: 1, name: 'Base', min_select: 1, max_select: 1, toppings: [{ id: 11, name: 'Açaí', price: 0, active: true }, { id: 12, name: 'Pitaya', price: 0, active: true }] },
    { id: 2, name: 'Toppings', min_select: 0, max_select: 5, toppings: [
      { id: 21, name: 'Granola', price: 10, active: true }, { id: 22, name: 'Nutella', price: 15, active: true }, { id: 23, name: 'Chía', price: 10, active: true }] },
    { id: 3, name: 'Proteína', min_select: 0, max_select: 1, extra: true, toppings: [{ id: 31, name: 'Whey', price: 25, active: true }] },
  ],
  products: [
    { id: 1, name: 'Bowl Chico', price: 90, active: true, category_id: 1, group_ids: [1, 2, 3], included_count: 2, included_value: 10 },
    { id: 2, name: '2 mini bowls', price: 150, active: true, category_id: 1, group_ids: [1, 2], combo_count: 2, combo_label: 'Mini bowl', included_count: 1, included_value: 10 },
    { id: 3, name: 'Oculto', price: 50, active: false, category_id: 1, group_ids: [] },
  ],
  coupons: [
    { id: 1, code: 'INSTA10', type: 'percent', value: 10, active: true, min_subtotal: 0, max_uses: 0, uses: 0 },
    { id: 2, code: 'MENOS20', type: 'amount', value: 20, active: true, min_subtotal: 150 },
    { id: 3, code: 'ENVIOGRATIS', type: 'free_delivery', value: 0, active: true },
    { id: 4, code: 'VIEJO', type: 'percent', value: 50, active: true, ends: '2020-01-01' },
    { id: 5, code: 'AGOTADO', type: 'percent', value: 50, active: true, max_uses: 2, uses: 2 },
  ],
  promos: [],
  zones: [],
};
const settings = { store_open: '1', cash_enabled: '1', transfer_enabled: '1', card_enabled: '1', delivery_mode: 'zones', delivery_flat_fee: '30', delivery_enabled: '1', pickup_enabled: '1', dine_in_enabled: '1', min_order: '0' };
const order = (items, extra = {}) => buildOrder({ items, customer_name: 'Prueba', customer_phone: '6681234567', fulfillment: 'pickup', payment_method: 'cash', ...extra }, settings, cat);

/* ------------------------------- Precios ------------------------------- */

test('las opciones incluidas cubren hasta su valor y las más caras pagan la diferencia', () => {
  // Granola (10) y Nutella (15) incluidas con valor 10: Nutella paga 5; Chía (10) es la tercera y se cobra completa
  const o = order([{ product_id: 1, quantity: 1, toppings: [11, 21, 22, 23] }]);
  assert.equal(o.items[0].unit_price, 90 + 5 + 10);
  assert.equal(o.total, 105);
});

test('los extras (proteína) siempre se cobran aparte', () => {
  const o = order([{ product_id: 1, quantity: 2, toppings: [11, 31] }]);
  assert.equal(o.items[0].unit_price, 115);
  assert.equal(o.subtotal, 230);
});

test('un grupo obligatorio sin elegir da error claro', () => {
  assert.throws(() => order([{ product_id: 1, quantity: 1, toppings: [21] }]), /al menos 1 en "Base"/);
});

test('un producto oculto no se puede pedir', () => {
  assert.throws(() => order([{ product_id: 3, quantity: 1, toppings: [] }]), /ya no está disponible/);
});

test('combo: cada pieza con sus opciones y sus incluidas', () => {
  const o = order([{ product_id: 2, quantity: 1, parts: [[11, 22], [12, 21, 23]] }]);
  // pieza 1: Nutella incluida paga 5; pieza 2: una incluida (10) y la otra se cobra (10)
  assert.equal(o.items[0].unit_price, 150 + 5 + 10);
  assert.deepEqual([...new Set(o.items[0].toppings.map((t) => t.part_label))], ['Mini bowl 1', 'Mini bowl 2']);
  assert.throws(() => order([{ product_id: 2, quantity: 1, parts: [[11]] }]), /arma los 2/);
});

test('buildItems sirve para agregar productos a un pedido ya hecho', () => {
  const [it] = buildItems([{ product_id: 1, quantity: 3, toppings: [12] }], cat);
  assert.equal(it.line_total, 270);
});

test('a domicilio con costo fijo suma el envío', () => {
  const o = order([{ product_id: 1, quantity: 1, toppings: [11] }], { fulfillment: 'delivery', address: 'Calle 1 #23, Centro' });
  assert.equal(o.delivery_fee, 30);
  assert.equal(o.total, 120);
});

test('con la tienda cerrada no se aceptan pedidos', () => {
  assert.throws(() => buildOrder({ items: [{ product_id: 1, quantity: 1, toppings: [11] }], customer_name: 'X Y', customer_phone: '6681234567', fulfillment: 'pickup', payment_method: 'cash' },
    { ...settings, store_open: '0' }, cat), /no estamos recibiendo|cerrad/);
});

/* ------------------------------- Cupones ------------------------------- */

test('cupón de porcentaje', async () => {
  const o = await applyCoupon(order([{ product_id: 1, quantity: 2, toppings: [11] }]), cat, 'insta10');
  assert.equal(o.discount, 18);
  assert.equal(o.total, 162);
  assert.equal(o.coupon.code, 'INSTA10');
});

test('cupón de monto con mínimo', async () => {
  await assert.rejects(evaluateCoupon(cat, 'MENOS20', { subtotal: 100 }), /desde \$150/);
  assert.equal((await evaluateCoupon(cat, 'MENOS20', { subtotal: 180 })).discount, 20);
});

test('cupón de envío gratis solo a domicilio', async () => {
  await assert.rejects(evaluateCoupon(cat, 'ENVIOGRATIS', { subtotal: 100, fulfillment: 'pickup' }), /solo a domicilio/);
  assert.equal((await evaluateCoupon(cat, 'ENVIOGRATIS', { subtotal: 100, fulfillment: 'delivery', delivery_fee: 40 })).discount, 40);
});

test('cupones vencidos, agotados o inexistentes', async () => {
  await assert.rejects(evaluateCoupon(cat, 'VIEJO', { subtotal: 100 }), /venció/);
  await assert.rejects(evaluateCoupon(cat, 'AGOTADO', { subtotal: 100 }), /agotó/);
  await assert.rejects(evaluateCoupon(cat, 'NOEXISTE', { subtotal: 100 }), /no existe/);
});

/* ------------------------------- Promos ------------------------------- */

test('promo con topping gratis: el producto incluye una opción más', () => {
  const withPromo = { ...cat, promos: [{ id: 1, title: 'Topping gratis', active: true, days: [], starts: '', ends: '', bonus_included: 1, bonus_product_ids: [1] }] };
  const c2 = withPromoBonuses(withPromo);
  assert.equal(c2.products.find((p) => p.id === 1).included_count, 3);
  const o = buildOrder({ items: [{ product_id: 1, quantity: 1, toppings: [11, 21, 22, 23] }], customer_name: 'Prueba', customer_phone: '6681234567', fulfillment: 'pickup', payment_method: 'cash' }, settings, c2);
  assert.equal(o.items[0].unit_price, 95); // ahora la Chía también entra; solo Nutella paga la diferencia
});

test('promos por fechas y días', () => {
  assert.equal(isPromoLive({ active: true, days: [], starts: '2026-12-01', ends: '2026-12-31' }, '2026-12-11'), true);
  assert.equal(isPromoLive({ active: true, days: [], starts: '', ends: '2026-12-10' }, '2026-12-11'), false);
  assert.equal(isPromoLive({ active: false, days: [] }, '2026-12-11'), false);
});

/* ------------------------- Horario y programados ------------------------- */

const H = { store_open: '1', auto_hours: '1', schedule_enabled: '1', schedule_days: '1', schedule_lead_min: '45', open_hours: JSON.stringify({ 4: '13:00-21:00', 5: '13:00-21:00' }) };

test('abre y cierra según el horario (hora de Los Mochis)', () => {
  assert.equal(hours.openNow(H, new Date('2026-12-10T19:00:00Z')), false); // jueves 12:00
  assert.equal(hours.openNow(H, new Date('2026-12-10T22:00:00Z')), true); // jueves 15:00
  assert.equal(hours.nextOpening(H, new Date('2026-12-10T19:00:00Z')).label, 'hoy a las 13:00');
  assert.equal(hours.openNow({ ...H, store_open: '0' }, new Date('2026-12-10T22:00:00Z')), false); // el interruptor manda
});

test('horarios para programar y validación', () => {
  const now = new Date('2026-12-10T19:00:00Z');
  const slots = hours.scheduleSlots(H, now);
  assert.equal(slots[0].time, '13:30');
  assert.equal(slots.at(-1).day, 'Mañana');
  assert.equal(hours.parseScheduled(H, slots[3].at, now), slots[3].at);
  assert.throws(() => hours.parseScheduled(H, '2026-12-10T19:10:00Z', now), /ya no está disponible/);
  assert.throws(() => hours.parseScheduled({ ...H, schedule_enabled: '0' }, slots[0].at, now), /no se pueden programar/);
});

test('con la tienda cerrada por horario se puede pedir programado', () => {
  const now = Date.now;
  const s = { ...settings, ...H, open_hours: JSON.stringify(Object.fromEntries([0, 1, 2, 3, 4, 5, 6].map((d) => [d, '00:00-00:30']))) };
  const slot = hours.scheduleSlots(s)[0];
  if (!slot) return; // justo a medianoche no hay horarios: nada que probar
  const o = buildOrder({ items: [{ product_id: 1, quantity: 1, toppings: [11] }], customer_name: 'Prueba', customer_phone: '6681234567', fulfillment: 'pickup', payment_method: 'cash', scheduled_for: slot.at }, s, cat);
  assert.equal(o.scheduled_for, slot.at);
  Date.now = now;
});

test('el horario del panel se guarda normalizado', () => {
  assert.equal(hours.normalizeHours('{"1":"9:00-17:30","2":"mal"}'), '{"1":"09:00-17:30"}');
});

/* ------------------------------- Envío ------------------------------- */

test('tarifas de envío por km', () => {
  const tiers = parseTiers('2 = 35\n4 = 40\n6 = 45');
  assert.deepEqual(tiers.map((t) => [t.km, t.fee]), [[2, 35], [4, 40], [6, 45]]);
  assert.equal(tiers.find((t) => 2.9 <= t.km).fee, 40); // el caso del pedido #29
});
