/**
 * Tarjeta de lealtad digital por teléfono: cada pedido entregado es un sello; al juntar `loyalty_goal`
 * sellos el cliente gana `loyalty_reward`. Al canjearlo (panel → Reportes → Clientes) se descuentan esos sellos.
 * Documento 'loyalty': { redeemed: { '6681234567': [ { at, by_order? } ] } }
 */
import { store } from './store/index.js';
import { mutateDoc } from './data.js';
import { HttpError, nowIso } from './util.js';

export const phoneKey = (p) => String(p || '').replace(/\D/g, '').slice(-10);
export const loyaltyOn = (s) => s.loyalty_enabled === '1' && Number(s.loyalty_goal) > 0;

/** Sellos de todos los clientes (un solo recorrido de pedidos). */
export async function loyaltyMap(s) {
  const goal = Math.max(1, Number(s.loyalty_goal) || 10);
  const [orders, doc] = await Promise.all([store.queryOrders({ index: 'created', limit: 20000 }), store.getDoc('loyalty')]);
  const redeemed = doc?.data?.redeemed || {};
  const count = new Map();
  for (const o of orders) {
    if (o.status !== 'entregado') continue;
    const k = phoneKey(o.customer?.phone);
    if (k.length >= 8) count.set(k, (count.get(k) || 0) + 1);
  }
  const card = (k) => {
    const earned = count.get(k) || 0;
    const used = (redeemed[k] || []).length;
    const balance = Math.max(0, earned - used * goal);
    return { stamps: balance % goal, rewards: Math.floor(balance / goal), goal, earned, redeemed: used };
  };
  return { card, keys: [...count.keys()] };
}

export async function loyaltyFor(s, phone) {
  const k = phoneKey(phone);
  if (k.length < 8) throw new HttpError(400, 'Teléfono inválido');
  return (await loyaltyMap(s)).card(k);
}

export async function redeemReward(s, phone) {
  const k = phoneKey(phone);
  const cur = await loyaltyFor(s, phone);
  if (cur.rewards < 1) throw new HttpError(400, 'Este cliente todavía no completa su tarjeta');
  await mutateDoc('loyalty', () => ({ redeemed: {} }), (doc) => {
    doc.redeemed ||= {};
    doc.redeemed[k] = [...(doc.redeemed[k] || []), { at: nowIso() }];
  });
  return loyaltyFor(s, phone);
}
