/**
 * Cupones de descuento (catálogo → coupons), se crean en el panel → Menú → Cupones.
 *   { id, code, type: 'percent'|'amount'|'free_delivery', value, min_subtotal, max_uses, uses,
 *     once_per_phone, starts, ends ('YYYY-MM-DD' o ''), active }
 * El descuento se aplica sobre el subtotal (los productos); "envío gratis" descuenta el costo del envío.
 */
import { HttpError, round2 } from './util.js';
import { todayLocal } from './purchases.js';
import { store } from './store/index.js';
import { mutateCatalog } from './data.js';

export const COUPON_TYPES = ['percent', 'amount', 'free_delivery'];
export const normCode = (c) => String(c || '').trim().toUpperCase().replace(/\s+/g, '').slice(0, 30);
const phoneKey = (p) => String(p || '').replace(/\D/g, '').slice(-10);

export function couponLabel(c) {
  if (c.type === 'percent') return `${c.value}% de descuento`;
  if (c.type === 'amount') return `$${c.value} de descuento`;
  return 'Envío gratis';
}

/** Valida un cupón para un pedido; devuelve { coupon, discount } o lanza un error con el motivo. */
export async function evaluateCoupon(cat, code, { subtotal, delivery_fee = 0, fulfillment, phone } = {}) {
  const c = (cat.coupons || []).find((x) => x.code === normCode(code));
  const today = todayLocal();
  if (!c || !c.active) throw new HttpError(400, 'Ese cupón no existe o ya no está activo');
  if (c.starts && today < c.starts) throw new HttpError(400, 'Ese cupón todavía no empieza');
  if (c.ends && today > c.ends) throw new HttpError(400, 'Ese cupón ya venció');
  if (c.max_uses && (c.uses || 0) >= c.max_uses) throw new HttpError(400, 'Ese cupón ya se agotó');
  if (c.min_subtotal && subtotal < c.min_subtotal) throw new HttpError(400, `El cupón aplica en pedidos desde $${c.min_subtotal}`);
  if (c.type === 'free_delivery' && fulfillment !== 'delivery') throw new HttpError(400, 'Ese cupón es de envío gratis: aplica solo a domicilio');
  if (c.once_per_phone) {
    const key = phoneKey(phone);
    if (key.length < 8) throw new HttpError(400, 'Escribe tu teléfono para usar este cupón');
    const orders = await store.queryOrders({ index: 'created', limit: 20000 });
    if (orders.some((o) => o.status !== 'cancelado' && o.coupon?.code === c.code && phoneKey(o.customer?.phone) === key)) {
      throw new HttpError(400, 'Ya usaste este cupón antes');
    }
  }
  let discount = 0;
  if (c.type === 'percent') discount = subtotal * (Math.min(100, c.value) / 100);
  else if (c.type === 'amount') discount = Math.min(c.value, subtotal);
  else discount = delivery_fee || 0;
  return { coupon: c, discount: round2(discount) };
}

/** Aplica el cupón a un pedido ya armado (buildOrder): agrega discount/coupon y recalcula el total. */
export async function applyCoupon(order, cat, code) {
  if (!normCode(code)) return order;
  const { coupon, discount } = await evaluateCoupon(cat, code, {
    subtotal: order.subtotal, delivery_fee: order.delivery_fee, fulfillment: order.fulfillment, phone: order.customer?.phone,
  });
  order.discount = discount;
  order.coupon = { code: coupon.code, label: couponLabel(coupon), type: coupon.type };
  order.total = round2(order.subtotal + order.delivery_fee - discount);
  if (order.cash_amount != null && order.cash_amount < order.total) order.cash_amount = null;
  return order;
}

export async function countCouponUse(code) {
  await mutateCatalog((cat) => {
    const c = (cat.coupons || []).find((x) => x.code === code);
    if (c) c.uses = (c.uses || 0) + 1;
  }).catch((e) => console.error('[cupones]', e.message));
}
