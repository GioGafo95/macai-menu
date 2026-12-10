import { todayLocal } from './purchases.js';

/**
 * Promociones (catálogo → promos): tarjetas que salen al inicio de la página de pedidos.
 *   { id, title, description, price, old_price, badge, theme, image, product_id,
 *     days: [0-6] (0 = domingo; vacío = todos los días), starts, ends ('YYYY-MM-DD' o ''), active, sort }
 * Una promo con product_id abre ese producto al tocarla (para combos, crea el combo como producto).
 */
export const PROMO_THEMES = ['naranja', 'turquesa', 'morado', 'verde', 'rosa'];
export const WEEKDAYS = ['Domingo', 'Lunes', 'Martes', 'Miércoles', 'Jueves', 'Viernes', 'Sábado'];

/** Día de la semana en Los Mochis para 'YYYY-MM-DD' (0 = domingo). */
const weekdayOf = (ymd) => new Date(`${ymd}T12:00:00Z`).getUTCDay();

export function isPromoLive(p, today = todayLocal()) {
  if (!p.active) return false;
  if (p.starts && today < p.starts) return false;
  if (p.ends && today > p.ends) return false;
  if (p.days?.length && !p.days.includes(weekdayOf(today))) return false;
  return true;
}

/** Promos visibles hoy para la página de clientes (sin datos internos). */
export function livePromos(cat, visibleProductIds) {
  const today = todayLocal();
  return (cat.promos || [])
    .filter((p) => isPromoLive(p, today))
    .sort((a, b) => (a.sort ?? 0) - (b.sort ?? 0) || a.id - b.id)
    .map((p) => ({
      id: p.id, title: p.title, description: p.description, price: p.price, old_price: p.old_price,
      badge: p.badge, theme: p.theme, image: p.image, ends: p.ends || '', days: p.days || [],
      layout: p.layout === 'poster' && p.image ? 'poster' : 'card',
      counter: promoCounter(p),
      product_id: p.product_id && visibleProductIds.has(p.product_id) ? p.product_id : null,
    }));
}

/**
 * Promos que regalan opciones (ej. "Topping extra gratis en bowl grande"): mientras están vigentes,
 * los productos elegidos incluyen `bonus_included` opciones más sin costo. Se aplica igual en el menú
 * y al cobrar el pedido, así el cliente ve y paga lo mismo.
 */
export function withPromoBonuses(cat, today = todayLocal()) {
  const bonus = new Map();
  for (const p of cat.promos || []) {
    const n = Number(p.bonus_included) || 0;
    if (n <= 0 || !isPromoLive(p, today)) continue;
    for (const id of p.bonus_product_ids || []) {
      const cur = bonus.get(id) || { n: 0, title: p.title };
      bonus.set(id, { n: cur.n + n, title: cur.title });
    }
  }
  if (!bonus.size) return cat;
  return {
    ...cat,
    products: cat.products.map((p) => {
      const b = bonus.get(p.id);
      if (!b) return p;
      // Se regala con el mismo tope por opción que ya tiene el producto; si no tenía incluidas, la opción completa
      return { ...p, included_count: (p.included_count || 0) + b.n, included_value: p.included_value > 0 ? p.included_value : 9999, bonus_included: b.n, bonus_title: b.title };
    }),
  };
}

/**
 * Contador de regalos ("Quedan 23 de 30 lates"): counter_total = cuántos hay, counter_given = cuántos se han entregado
 * (se descuentan desde el panel → Menú → Promos). null si la promo no lleva contador.
 */
export function promoCounter(p) {
  const total = Number(p.counter_total) || 0;
  if (total <= 0) return null;
  const given = Math.min(Math.max(Number(p.counter_given) || 0, 0), total);
  return { total, left: total - given, label: p.counter_label || 'disponibles' };
}
