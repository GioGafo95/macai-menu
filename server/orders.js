import crypto from 'node:crypto';
import { parseScheduled, openNow, nextOpening, scheduleOn, scheduledLabel } from './hours.js';
import { store, bySort } from './data.js';
import { ACTIVE_STATUSES } from './store/common.js';
import { HttpError, round2, str, nowIso, money } from './util.js';
import { applyOrderStock } from './inventory.js';

export { ACTIVE_STATUSES };
export const STATUSES = ['nuevo', 'preparando', 'listo', 'en_camino', 'entregado', 'cancelado'];
export const STATUS_LABELS = {
  nuevo: 'Recibido',
  preparando: 'Preparando',
  listo: 'Listo',
  en_camino: 'En camino',
  entregado: 'Entregado',
  cancelado: 'Cancelado',
};
export const PAYMENT_LABELS = { cash: 'Efectivo', transfer: 'Transferencia', card: 'Tarjeta en sucursal' };
export const PAYMENT_METHODS = Object.keys(PAYMENT_LABELS);

/** Tiempo estimado según el tipo de pedido: recoger (y comer aquí) es más rápido que a domicilio. */
export const estimatedTimeFor = (o, s) =>
  (o.fulfillment === 'delivery' ? s.estimated_time : s.pickup_estimated_time || s.estimated_time) || '';
export const FULFILLMENT_LABELS = { delivery: 'Envío a domicilio', pickup: 'Recoger en tienda', dine_in: 'Comer aquí' };
export const FULFILLMENTS = Object.keys(FULFILLMENT_LABELS);

/* ------------------------------------------------------------------ */
/* Crear pedido: valida todo y calcula precios en el servidor          */
/* ------------------------------------------------------------------ */

/** Enlace de Google Maps al punto que marcó el cliente (o a su dirección escrita). */
export function mapsLink(o) {
  return o.location
    ? `https://www.google.com/maps/search/?api=1&query=${o.location.lat},${o.location.lng}`
    : `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(o.address || '')}`;
}

export function activeZones(cat) {
  return cat.zones.filter((z) => z.active).sort(bySort).map(({ id, name, fee }) => ({ id, name, fee }));
}

export function deliveryFeeFor(subtotal, zone, s, quote = null) {
  const freeOver = Number(s.free_delivery_over) || 0;
  if (freeOver > 0 && subtotal >= freeOver) return 0;
  if (quote) return round2(quote.fee);
  return round2(zone ? zone.fee : Number(s.delivery_flat_fee) || 0);
}

export const byDistance = (s) => s.delivery_mode === 'distance';

/**
 * "Incluye N opciones de hasta $X": descuenta hasta X a las N opciones con costo más caras.
 * Modifica cada topping: price = lo que se cobra, list_price = precio normal, included = true si entró en el paquete.
 * La misma regla está en public/app.js (solo para mostrar el precio; el servidor manda).
 */
/** Tope de seguridad de veces que se puede pedir la misma opción (solo evita errores de dedo). Igual en public/app.js. */
export const MAX_REPEAT = 20;

/** Agrupa opciones repetidas para mostrarlas: [{ name, n, price }] (price = suma de lo cobrado). */
export function groupToppings(list = []) {
  const out = [];
  for (const t of list) {
    const same = out.find((x) => x.id === t.id && x.name === t.name);
    if (same) { same.n++; same.price = round2(same.price + (t.price || 0)); } else out.push({ id: t.id, name: t.name, n: 1, price: t.price || 0 });
  }
  return out;
}
/** Opciones separadas por pieza de combo: [[label, toppings]] (un solo grupo sin etiqueta si no es combo). */
export function byPart(list = []) {
  if (!list.some((t) => t.part)) return [['', list]];
  const out = new Map();
  for (const t of list) {
    const k = t.part_label || `Pieza ${t.part}`;
    if (!out.has(k)) out.set(k, []);
    out.get(k).push(t);
  }
  return [...out];
}
export const toppingText = (t, m) => `${t.name}${t.n > 1 ? ` ×${t.n}` : ''}${t.price > 0 ? ` (+${m(t.price)})` : ''}`;

export function applyIncluded(toppings, count, value) {
  for (const t of toppings) { t.list_price = t.price; t.included = false; }
  if (!(count > 0 && value > 0)) return toppings;
  // Los extras (ej. proteína) siempre se cobran aparte: no usan las opciones incluidas
  const order = toppings.map((t, i) => i).filter((i) => toppings[i].list_price > 0 && !toppings[i].extra)
    .sort((a, b) => toppings[b].list_price - toppings[a].list_price || a - b);
  for (const i of order.slice(0, count)) {
    const t = toppings[i];
    t.price = round2(Math.max(0, t.list_price - value));
    t.included = true;
  }
  return toppings;
}

/** Combo: un producto que se arma N veces (ej. 2 mini bowls, cada uno con su sabor y toppings). */
export const comboCount = (p) => (Number(p?.combo_count) >= 2 ? Math.min(Number(p.combo_count), 6) : 0);
export const comboLabel = (p) => (p?.combo_label || 'Bowl').trim();

/** Opciones elegidas para un producto (o una pieza de un combo), validadas contra sus grupos. */
function pickToppings(p, cat, rawTops, where = `"${p.name}"`) {
  const selected = new Map();
  for (const id of rawTops) selected.set(id, (selected.get(id) || 0) + 1);
  const toppings = [];
  for (const gid of p.group_ids || []) {
    const g = cat.groups.find((x) => x.id === gid);
    if (!g) continue;
    const picked = g.toppings.filter((o) => o.active).sort(bySort).filter((o) => selected.has(o.id));
    const counted = new Map(picked.map((o) => [o.id, selected.get(o.id)]));
    const times = (o) => counted.get(o.id);
    for (const o of picked) {
      if (times(o) > 1 && g.max_select === 1) throw new HttpError(400, `${where}: en "${g.name}" solo se elige una`);
      if (times(o) > MAX_REPEAT) throw new HttpError(400, `${where}: máximo ${MAX_REPEAT} veces "${o.name}"`);
    }
    const total = picked.reduce((a, o) => a + times(o), 0);
    picked.forEach((o) => selected.delete(o.id));
    if (total < g.min_select) throw new HttpError(400, `${where}: elige al menos ${g.min_select} en "${g.name}"`);
    if (g.max_select > 0 && total > g.max_select) throw new HttpError(400, `${where}: máximo ${g.max_select} en "${g.name}"`);
    for (const o of picked) for (let k = 0; k < times(o); k++) toppings.push({ id: o.id, name: o.name, price: o.price, group: g.name, ...(g.extra ? { extra: true } : {}) });
  }
  if (selected.size) throw new HttpError(400, `Algunas opciones de "${p.name}" ya no están disponibles. Revisa tu carrito.`);
  // Las opciones incluidas cuentan por producto (en un combo, por cada pieza)
  return applyIncluded(toppings, p.included_count, p.included_value);
}

/** Producto disponible: activo y con su categoría visible (o sin categoría). */
export function isAvailable(p, cat) {
  if (!p?.active) return false;
  const c = cat.categories.find((x) => x.id === p.category_id);
  return !c || c.active;
}

/** Arma los renglones del pedido (precio, opciones validadas) a partir de lo que manda el carrito. */
export function buildItems(rawItems, cat) {
  const items = [];
  for (const it of rawItems) {
    const p = cat.products.find((x) => x.id === Number(it?.product_id));
    if (!isAvailable(p, cat)) throw new HttpError(400, 'Uno de los productos ya no está disponible. Revisa tu carrito.');
    const quantity = Math.floor(Number(it.quantity));
    if (!(quantity >= 1 && quantity <= 50)) throw new HttpError(400, `Cantidad inválida para "${p.name}"`);

    // Las opciones pueden venir repetidas (doble topping): se cuentan
    const ids = (list) => (Array.isArray(list) ? list : []).slice(0, 60).map(Number);
    let toppings;
    const n = comboCount(p);
    if (n) {
      // Combo: cada pieza (ej. "Mini bowl 1", "Mini bowl 2") se arma con sus propias opciones
      const parts = Array.isArray(it.parts) ? it.parts : [];
      if (parts.length !== n) throw new HttpError(400, `"${p.name}": arma los ${n} ${comboLabel(p).toLowerCase()}s`);
      toppings = parts.flatMap((list, k) => {
        const label = `${comboLabel(p)} ${k + 1}`;
        return pickToppings(p, cat, ids(list), `"${p.name}" (${label})`).map((t) => ({ ...t, part: k + 1, part_label: label }));
      });
    } else {
      toppings = pickToppings(p, cat, ids(it.toppings));
    }
    const unit_price = round2(p.price + toppings.reduce((a, t) => a + t.price, 0));
    const line_total = round2(unit_price * quantity);
    items.push({
      product_id: p.id,
      name: p.name,
      unit_price,
      quantity,
      toppings,
      note: p.allow_notes ? str(it.note, 200) : '',
      line_total,
    });
  }
  return items;
}


/**
 * quote: cotización por distancia calculada en el servidor (quoteDelivery) cuando el envío es por km.
 * staff: pedido capturado por un mesero (modo mesero). Puede ser "comer aquí" con mesa, no exige teléfono
 *        (salvo a domicilio), ignora tienda cerrada / pedido mínimo y puede marcarse como ya pagado.
 */
export function buildOrder(input, s, cat, { quote = null, staff = null } = {}) {
  input = input || {};
  // Programado: el cliente eligió una hora (también sirve para pedir "para cuando abramos")
  const scheduled_for = staff ? null : parseScheduled(s, input.scheduled_for);
  if (!staff && s.store_open !== '1') throw new HttpError(409, s.closed_message || 'Por ahora no estamos recibiendo pedidos.');
  if (!staff && !scheduled_for && !openNow(s)) {
    const next = nextOpening(s);
    throw new HttpError(409, `Ahorita estamos cerrados${next ? `; abrimos ${next.label}` : ''}.${scheduleOn(s) ? ' Puedes programar tu pedido para cuando abramos.' : ''}`);
  }

  const rawItems = Array.isArray(input.items) ? input.items : [];
  if (!rawItems.length) throw new HttpError(400, 'Tu carrito está vacío');
  if (rawItems.length > 50) throw new HttpError(400, 'Demasiados productos en un solo pedido');

  const items = buildItems(rawItems, cat);
  const subtotal = round2(items.reduce((a, i) => a + i.line_total, 0));

  const minOrder = Number(s.min_order) || 0;

  if (!staff && minOrder > 0 && subtotal < minOrder) {
    throw new HttpError(400, `El pedido mínimo es de ${money(minOrder, s)}`);
  }

  if (input.fulfillment === 'dine_in' && !staff && s.dine_in_enabled !== '1') throw new HttpError(400, 'La opción de comer aquí no está disponible');
  const fulfillment = input.fulfillment === 'dine_in' ? 'dine_in' : input.fulfillment === 'pickup' ? 'pickup' : 'delivery';
  const table = fulfillment === 'dine_in' ? str(input.table, 20) : '';
  // El mesero siempre pone la mesa; el cliente puede pedir para comer aquí sin saberla todavía
  if (fulfillment === 'dine_in' && staff && !table) throw new HttpError(400, 'Escribe el número de mesa');

  let customer_name = str(input.customer_name, 80);
  if (!customer_name && table) customer_name = `Mesa ${table}`;
  if (customer_name.length < 2) throw new HttpError(400, staff ? 'Escribe el nombre del cliente' : 'Escribe tu nombre');
  const customer_phone = str(input.customer_phone, 30).replace(/[^\d+]/g, '');
  const needsPhone = !staff || fulfillment === 'delivery' || customer_phone;
  if (needsPhone && customer_phone.replace(/\D/g, '').length < 8) throw new HttpError(400, 'Escribe un teléfono válido (al menos 8 dígitos)');

  let address = null, address_ref = null, zone = null, delivery_fee = 0, location = null;
  if (fulfillment === 'dine_in') {
    // en el local: sin envío
  } else if (fulfillment === 'pickup') {
    if (!staff && s.pickup_enabled !== '1') throw new HttpError(400, 'La opción de recoger no está disponible');
  } else {
    if (s.delivery_enabled !== '1') throw new HttpError(400, 'El envío a domicilio no está disponible');
    address = str(input.address, 300);
    if (address.length < 5) throw new HttpError(400, 'Escribe tu dirección completa');
    address_ref = str(input.address_ref, 200) || null;
    if (byDistance(s)) {
      if (!quote) throw new HttpError(400, 'Marca tu ubicación en el mapa');
      if (!quote.available) throw new HttpError(400, quote.message);
      location = { lat: quote.lat, lng: quote.lng, distance_km: quote.distance_km };
    } else {
      const zones = activeZones(cat);
      if (zones.length) {
        zone = zones.find((z) => z.id === Number(input.zone_id));
        if (!zone) throw new HttpError(400, 'Elige tu zona de entrega');
      }
    }
    delivery_fee = deliveryFeeFor(subtotal, zone, s, byDistance(s) ? quote : null);
  }

  const total = round2(subtotal + delivery_fee);

  const payment_method = PAYMENT_METHODS.includes(input.payment_method) ? input.payment_method : null;
  if (!payment_method) throw new HttpError(400, 'Elige un método de pago');
  if (payment_method === 'card') {
    if (fulfillment === 'delivery') throw new HttpError(400, 'El pago con tarjeta es solo para pedidos que recoges en sucursal');
    if (!staff && s.card_enabled !== '1') throw new HttpError(400, 'El pago con tarjeta no está disponible');
  }
  if (!staff && payment_method === 'cash' && s.cash_enabled !== '1') throw new HttpError(400, 'El pago en efectivo no está disponible');
  if (!staff && payment_method === 'transfer' && s.transfer_enabled !== '1') throw new HttpError(400, 'El pago por transferencia no está disponible');

  let cash_amount = null;
  if (payment_method === 'cash' && input.cash_amount !== undefined && input.cash_amount !== null && input.cash_amount !== '') {
    cash_amount = Number(input.cash_amount);
    if (!Number.isFinite(cash_amount) || cash_amount < total) {
      throw new HttpError(400, `El monto con el que pagas debe ser de al menos ${money(total, s)}`);
    }
    cash_amount = round2(cash_amount);
  }

  return {
    customer: { name: customer_name, phone: customer_phone },
    fulfillment, address, address_ref,
    ...(table ? { table } : {}),
    ...(staff ? { source: 'mesero', taken_by: str(staff.name, 40) || null, paid: input.paid === true } : {}),
    zone: zone ? { id: zone.id, name: zone.name } : null,
    location,
    delivery_fee, subtotal, total, payment_method, cash_amount,
    notes: str(input.notes, 500) || null,
    ...(scheduled_for ? { scheduled_for } : {}),
    items,
  };
}

/**
 * Fecha de un pedido capturado después (pedidos pasados). Acepta fecha ISO.
 * No se permiten fechas futuras (5 min de margen) ni de hace más de 2 años.
 */
export function parseOrderDate(v) {
  if (v === undefined || v === null || v === '') return null;
  const d = new Date(String(v));
  if (Number.isNaN(d.getTime())) throw new HttpError(400, 'Fecha del pedido inválida');
  if (d.getTime() > Date.now() + 5 * 60_000) throw new HttpError(400, 'La fecha del pedido no puede ser en el futuro');
  if (d.getTime() < Date.now() - 2 * 365 * 86_400_000) throw new HttpError(400, 'La fecha del pedido es demasiado antigua');
  return d.toISOString();
}

/** createdAt: fecha del pedido si se captura después (solo admin); si no, ahora. */
export async function createOrder(o, { createdAt = null } = {}) {
  const now = nowIso();
  const order = {
    id: await store.nextId('orders'),
    token: crypto.randomBytes(9).toString('base64url'),
    created_at: createdAt || now,
    updated_at: now,
    status: 'nuevo',
    paid: false,
    ...o,
    stock_applied: true,
  };
  await store.createOrder(order);
  await syncStock(order, -1);
  return present(order);
}

/**
 * Descuenta / regresa ingredientes del inventario. Un error aquí no debe tumbar el pedido:
 * solo se registra en los logs. Si algo bajó del mínimo, avisa al celular.
 */
async function syncStock(order, sign) {
  try {
    const crossed = await applyOrderStock(order, sign);
    if (crossed.length) {
      const { notifyLowStock } = await import('./notify.js');
      await notifyLowStock(crossed).catch((e) => console.error('[inventario] aviso:', e.message));
    }
  } catch (e) {
    console.error(`[inventario] pedido #${order.id}:`, e.message);
  }
}

/* ------------------------------------------------------------------ */
/* Lectura                                                             */
/* ------------------------------------------------------------------ */

/** Agrega campos calculados (etiqueta de estado, cambio) para mostrar y para la API. */
export function present(o) {
  if (!o) return null;
  return {
    id: o.id,
    token: o.token,
    created_at: o.created_at,
    updated_at: o.updated_at,
    status: o.status,
    status_label: STATUS_LABELS[o.status] || o.status,
    customer: o.customer,
    fulfillment: o.fulfillment,
    fulfillment_label: FULFILLMENT_LABELS[o.fulfillment] || o.fulfillment,
    table: o.table ?? null,
    source: o.source || 'web',
    taken_by: o.taken_by ?? null,
    address: o.address ?? null,
    address_ref: o.address_ref ?? null,
    zone: o.zone ?? null,
    location: o.location ?? null,
    payment_method: o.payment_method,
    cash_amount: o.cash_amount ?? null,
    change_due: o.cash_amount ? round2(o.cash_amount - o.total) : null,
    paid: !!o.paid,
    notes: o.notes ?? null,
    subtotal: o.subtotal,
    delivery_fee: o.delivery_fee,
    discount: o.discount || 0,
    coupon: o.coupon || null,
    loyalty_reward: o.loyalty_reward || null,
    scheduled_for: o.scheduled_for || null,
    receipt_url: o.receipt_url || null,
    driver: o.driver || null,
    total: o.total,
    items: o.items,
    edited_at: o.edits?.length ? o.edits[o.edits.length - 1].at : null,
  };
}

export async function getOrder(id) {
  return present(await store.getOrder(id));
}

export async function getOrderByToken(token) {
  return present(await store.getOrderByToken(token));
}

/**
 * Filtros: from, to, updated_since (ISO), statuses[], paid (bool), fulfillment,
 * payment_method, limit, offset, sort ('asc'|'desc').
 */
export async function listOrders(f = {}) {
  const limit = Math.min(Math.max(Number(f.limit) || 100, 1), 500);
  const offset = Math.max(Number(f.offset) || 0, 0);
  const desc = f.sort !== 'asc';

  let rows;
  const onlyActive = f.statuses?.length && f.statuses.every((x) => ACTIVE_STATUSES.includes(x));
  if (f.updated_since) {
    rows = await store.queryOrders({ index: 'updated', from: f.updated_since, desc });
    if (f.from) rows = rows.filter((o) => o.created_at >= f.from);
    if (f.to) rows = rows.filter((o) => o.created_at <= f.to);
  } else if (onlyActive && !f.from && !f.to) {
    rows = await store.queryOrders({ index: 'active', desc });
  } else {
    // Volumen bajo: se leen todos los del rango (máx. 20 000) y se filtra en memoria
    rows = await store.queryOrders({ index: 'created', from: f.from, to: f.to, desc, limit: 20000 });
  }
  if (f.statuses?.length) rows = rows.filter((o) => f.statuses.includes(o.status));
  if (f.paid !== undefined) rows = rows.filter((o) => !!o.paid === !!f.paid);
  if (f.fulfillment) rows = rows.filter((o) => o.fulfillment === f.fulfillment);
  if (f.payment_method) rows = rows.filter((o) => o.payment_method === f.payment_method);

  return {
    data: rows.slice(offset, offset + limit).map(present),
    pagination: { total: rows.length, limit, offset },
  };
}

/** created_at: solo desde el panel de admin (corregir la fecha de un pedido capturado después). */
export async function updateOrder(id, { status, paid, created_at }) {
  const order = await store.getOrder(id);
  if (!order) throw new HttpError(404, 'Pedido no encontrado');
  if (status === undefined && paid === undefined && created_at === undefined) throw new HttpError(400, 'Nada que actualizar (usa "status" y/o "paid")');
  if (created_at !== undefined) order.created_at = parseOrderDate(created_at) || order.created_at;
  if (status !== undefined) {
    if (!STATUSES.includes(status)) throw new HttpError(400, `Estado inválido. Usa: ${STATUSES.join(', ')}`);
    // Cancelar regresa los ingredientes al inventario; reactivar un cancelado los vuelve a descontar.
    // (Pedidos anteriores al inventario no traen stock_applied y no se tocan.)
    if (status === 'cancelado' && order.status !== 'cancelado' && order.stock_applied === true) {
      await syncStock(order, +1);
      order.stock_applied = false;
    } else if (status !== 'cancelado' && order.status === 'cancelado' && order.stock_applied === false) {
      await syncStock(order, -1);
      order.stock_applied = true;
    }
    order.status = status;
  }
  if (paid !== undefined) order.paid = !!paid;
  order.updated_at = nowIso();
  await store.putOrder(order);
  return present(order);
}

/**
 * Corregir los datos de un pedido desde el panel de admin (cliente, entrega, pago, envío, notas, fecha).
 * Los productos no se tocan. El total se recalcula: subtotal + envío (solo a domicilio).
 * Si cambia de/para "comer aquí", se reajustan los desechables del inventario.
 */
export async function editOrder(id, input = {}, { cat = null } = {}) {
  const order = await store.getOrder(id);
  if (!order) throw new HttpError(404, 'Pedido no encontrado');
  const before = { ...order, customer: { ...order.customer }, items: order.items };
  const has = (k) => input[k] !== undefined;

  // Productos: los que ya estaban conservan su precio (solo cambia la cantidad; 0 = quitar);
  // los nuevos se arman con los precios y opciones actuales del menú.
  if (Array.isArray(input.items)) {
    const next = [];
    for (const it of input.items.slice(0, 50)) {
      const qty = Math.floor(Number(it?.quantity));
      if (it && Number.isInteger(it.index)) {
        const old = order.items[it.index];
        if (!old) throw new HttpError(400, 'Uno de los productos del pedido no existe');
        if (!(qty >= 0 && qty <= 50)) throw new HttpError(400, `Cantidad inválida para "${old.name}"`);
        if (qty > 0) next.push({ ...old, quantity: qty, line_total: round2(old.unit_price * qty) });
      } else {
        if (!cat) throw new HttpError(500, 'Falta el menú para agregar productos');
        next.push(...buildItems([it], cat));
      }
    }
    if (!next.length) throw new HttpError(400, 'El pedido debe tener al menos un producto (para quitarlo todo, cancélalo)');
    order.items = next;
    order.subtotal = round2(next.reduce((a, i) => a + i.line_total, 0));
    if (order.discount) order.discount = Math.min(order.discount, order.subtotal);
  }
  if (has('driver')) {
    const d = str(input.driver, 40);
    if (d) order.driver = d; else delete order.driver;
  }

  if (has('customer_name')) {
    const name = str(input.customer_name, 80);
    if (name.length < 2) throw new HttpError(400, 'Escribe el nombre del cliente');
    order.customer = { ...order.customer, name };
  }
  if (has('customer_phone')) order.customer = { ...order.customer, phone: str(input.customer_phone, 30).replace(/[^\d+]/g, '') };
  if (has('fulfillment')) {
    if (!FULFILLMENTS.includes(input.fulfillment)) throw new HttpError(400, 'Forma de entrega inválida');
    order.fulfillment = input.fulfillment;
  }
  if (order.fulfillment === 'delivery') {
    if (has('address')) order.address = str(input.address, 300) || null;
    if (has('address_ref')) order.address_ref = str(input.address_ref, 200) || null;
    if (!order.address || order.address.length < 5) throw new HttpError(400, 'Escribe la dirección de entrega');
    if (has('delivery_fee')) {
      const fee = Number(input.delivery_fee);
      if (!Number.isFinite(fee) || fee < 0 || fee > 10_000) throw new HttpError(400, 'Costo de envío inválido');
      order.delivery_fee = round2(fee);
    }
  } else {
    order.delivery_fee = 0;
  }
  if (order.fulfillment === 'dine_in') {
    if (has('table')) order.table = str(input.table, 20) || null;
  } else if (has('fulfillment')) {
    delete order.table;
  }
  // El cupón de envío gratis deja de aplicar si ya no es a domicilio; los demás descuentos se quedan igual
  if (order.coupon?.type === 'free_delivery') order.discount = order.fulfillment === 'delivery' ? order.delivery_fee || 0 : 0;
  order.total = round2(order.subtotal + (order.fulfillment === 'delivery' ? order.delivery_fee || 0 : 0) - (order.discount || 0));

  if (has('payment_method')) {
    if (!PAYMENT_METHODS.includes(input.payment_method)) throw new HttpError(400, 'Método de pago inválido');
    order.payment_method = input.payment_method;
  }
  if (order.payment_method !== 'cash') order.cash_amount = null;
  else if (has('cash_amount')) {
    if (input.cash_amount === null || input.cash_amount === '') order.cash_amount = null;
    else {
      const cash = Number(input.cash_amount);
      if (!Number.isFinite(cash) || cash < order.total) throw new HttpError(400, `"Paga con" debe ser de al menos $${order.total}`);
      order.cash_amount = round2(cash);
    }
  }
  if (order.cash_amount != null && order.cash_amount < order.total) order.cash_amount = null; // el total subió: ya no aplica
  if (has('notes')) order.notes = str(input.notes, 500) || null;
  if (has('paid')) order.paid = !!input.paid;
  if (has('created_at')) order.created_at = parseOrderDate(input.created_at) || order.created_at;

  // Desechables: solo se descuentan si no es para comer aquí
  const wasDine = before.fulfillment === 'dine_in', isDine = order.fulfillment === 'dine_in';
  const itemsChanged = JSON.stringify(before.items) !== JSON.stringify(order.items);
  if ((wasDine !== isDine || itemsChanged) && order.stock_applied === true && order.status !== 'cancelado') {
    await syncStock(before, +1);
    await syncStock(order, -1);
  }

  const changed = ['fulfillment', 'address', 'address_ref', 'table', 'delivery_fee', 'total', 'payment_method', 'cash_amount', 'notes', 'paid', 'created_at', 'driver', 'items']
    .filter((k) => JSON.stringify(before[k] ?? null) !== JSON.stringify(order[k] ?? null));
  if (before.customer.name !== order.customer.name) changed.push('customer_name');
  if (before.customer.phone !== order.customer.phone) changed.push('customer_phone');
  if (!changed.length) return present(order);
  order.edits = [...(order.edits || []), { at: nowIso(), fields: changed }].slice(-20);
  order.updated_at = nowIso();
  await store.putOrder(order);
  return present(order);
}

/** Vista pública (cliente final): sin datos internos. */
export function publicOrder(o, s) {
  return {
    id: o.id,
    created_at: o.created_at,
    status: o.status,
    status_label: o.status_label,
    fulfillment: o.fulfillment,
    customer_name: o.customer.name,
    address: o.address,
    zone: o.zone?.name || null,
    payment_method: o.payment_method,
    cash_amount: o.cash_amount,
    change_due: o.change_due,
    paid: o.paid,
    notes: o.notes,
    items: o.items.map(({ product_id, ...rest }) => rest),
    subtotal: o.subtotal,
    delivery_fee: o.delivery_fee,
    discount: o.discount || 0,
    coupon: o.coupon?.code || null,
    loyalty_reward: o.loyalty_reward || null,
    scheduled_for: o.scheduled_for || null,
    receipt_url: o.receipt_url || null,
    total: o.total,
    review_url: o.status === 'entregado' ? s.google_review_url || '' : '',
    bank_info: o.payment_method === 'transfer' ? s.bank_info : null,
    pickup_address: o.fulfillment !== 'delivery' ? s.pickup_address : null,
  };
}

/* ------------------------------------------------------------------ */
/* Resumen de ventas                                                   */
/* ------------------------------------------------------------------ */

export async function salesSummary({ from, to } = {}) {
  const all = await store.queryOrders({ index: 'created', from, to, limit: 20000 });
  const valid = all.filter((o) => o.status !== 'cancelado');
  const r = (n) => round2(n || 0);
  const sum = (arr, k) => arr.reduce((a, o) => a + (Number(o[k]) || 0), 0);
  const groupBy = (key) => {
    const out = {};
    for (const o of valid) {
      out[o[key]] ||= { orders: 0, total: 0 };
      out[o[key]].orders++;
      out[o[key]].total = r(out[o[key]].total + o.total);
    }
    return out;
  };
  const products = new Map();
  for (const o of valid) {
    for (const i of o.items) {
      const k = `${i.product_id}|${i.name}`;
      const cur = products.get(k) || { product_id: i.product_id, name: i.name, quantity: 0, total: 0 };
      cur.quantity += i.quantity;
      cur.total = r(cur.total + i.line_total);
      products.set(k, cur);
    }
  }
  const total = sum(valid, 'total');
  const paidTotal = sum(valid.filter((o) => o.paid), 'total');
  return {
    from: from || null,
    to: to || null,
    orders: valid.length,
    cancelled_orders: all.length - valid.length,
    total: r(total),
    subtotal: r(sum(valid, 'subtotal')),
    delivery_fees: r(sum(valid, 'delivery_fee')),
    paid_total: r(paidTotal),
    unpaid_total: r(total - paidTotal),
    average_ticket: valid.length ? r(total / valid.length) : 0,
    by_payment_method: groupBy('payment_method'),
    by_fulfillment: groupBy('fulfillment'),
    top_products: [...products.values()].sort((a, b) => b.quantity - a.quantity).slice(0, 10),
  };
}

/* ------------------------------------------------------------------ */
/* Texto para notificaciones / WhatsApp                                */
/* ------------------------------------------------------------------ */

/**
 * Mensaje para el grupo de repartidores (WhatsApp): solo lo que necesitan para entregar y cobrar.
 * Usa *negritas* de WhatsApp.
 */
export function formatDriverText(o, s) {
  const m = (n) => money(n, s);
  const L = [`🛵 *PEDIDO #${o.id}* · ${s.business_name || ''}`.trim(), ''];
  L.push(`👤 *Nombre:* ${o.customer.name}`);
  if (o.customer.phone) L.push(`📱 *Celular:* ${o.customer.phone}`);
  if (o.fulfillment === 'delivery') {
    L.push(`📍 *Dirección:* ${o.address}`);
    if (o.address_ref) L.push(`🏠 *Referencias:* ${o.address_ref}`);
    if (o.zone) L.push(`🗺️ *Zona:* ${o.zone.name}`);
    if (o.location) L.push(`📏 *Distancia:* ${o.location.distance_km} km`);
    L.push(`🧭 *Ubicación:* ${mapsLink(o)}`);
  } else {
    L.push('🏪 *Recoge en tienda*');
  }
  if (o.scheduled_for) L.push(`⏰ *Entregar:* ${scheduledLabel(o.scheduled_for)}`);
  L.push(`📦 *Lleva:* ${o.items.map((it) => `${it.quantity}x ${it.name}`).join(', ')}`);
  if (o.paid) {
    L.push(`✅ *Ya pagado* (${PAYMENT_LABELS[o.payment_method].toLowerCase()}) · no cobrar`);
  } else if (o.payment_method === 'cash') {
    let pay = `💵 *Cobrar:* ${m(o.total)} en efectivo`;
    if (o.fulfillment === 'delivery' && o.delivery_fee) pay += ` (incluye envío ${m(o.delivery_fee)})`;
    L.push(pay);
    if (o.cash_amount) L.push(`💱 *Paga con:* ${m(o.cash_amount)} → llevar *${m(o.change_due ?? round2(o.cash_amount - o.total))}* de cambio`);
  } else {
    L.push(`🏦 *Transferencia:* ${m(o.total)} · confirmar el pago antes de entregar`);
  }
  if (o.notes) L.push(`📝 *Notas:* ${o.notes}`);
  return L.join('\n');
}

/** Enlace corto que abre WhatsApp con el mensaje para repartidores listo para reenviar. */
export const driverShareLink = (o, baseUrl) => (baseUrl && o.token ? `${baseUrl}/api/public/orders/${o.token}/repartidor` : '');

export function formatOrderText(o, s, { baseUrl = '', forCustomer = false } = {}) {
  const m = (n) => money(n, s);
  const L = [];
  if (forCustomer) {
    L.push(`Hola ${s.business_name || ''}, acabo de hacer el pedido #${o.id}`);
  } else {
    L.push(`🥣 NUEVO PEDIDO #${o.id}`);
  }
  if (!forCustomer && o.source === 'mesero') L.push(`🧑‍🍳 Lo tomó: ${o.taken_by || 'mesero'}`);
  if (o.scheduled_for) L.push(`⏰ ${forCustomer ? 'Lo quiero' : 'PROGRAMADO para'} ${scheduledLabel(o.scheduled_for)}`);
  L.push(`Cliente: ${o.customer.name}${o.customer.phone ? ` · ${o.customer.phone}` : ''}`);
  if (o.fulfillment === 'dine_in') {
    L.push(`🍽️ Comer aquí${o.table ? ` · Mesa ${o.table}` : ' (en el local)'}`);
  } else if (o.fulfillment === 'delivery') {
    L.push(`Envío a domicilio${o.zone ? ` (${o.zone.name})` : ''}${o.location ? ` · ${o.location.distance_km} km` : ''}`);
    L.push(`Dirección: ${o.address}`);
    if (o.address_ref) L.push(`Referencias: ${o.address_ref}`);
    if (o.location) L.push(`Ubicación: ${mapsLink(o)}`);
  } else {
    L.push(o.source === 'mesero' ? 'Para llevar' : 'Recoge en tienda');
  }
  L.push('');
  for (const it of o.items) {
    L.push(`${it.quantity}x ${it.name} — ${m(it.line_total)}`);
    for (const [label, list] of byPart(it.toppings)) {
      if (list.length) L.push(`   ${label ? `${label}: ` : '+ '}${groupToppings(list).map((t) => toppingText(t, m)).join(', ')}`);
    }
    if (it.note) L.push(`   Nota: ${it.note}`);
  }
  L.push('');
  L.push(`Subtotal: ${m(o.subtotal)}`);
  if (o.fulfillment === 'delivery') L.push(`Envío: ${o.delivery_fee ? m(o.delivery_fee) : 'Gratis'}`);
  if (o.discount) L.push(`Descuento${o.coupon ? ` (cupón ${o.coupon.code})` : ''}: −${m(o.discount)}`);
  L.push(`TOTAL: ${m(o.total)}`);
  if (o.loyalty_reward && !forCustomer) L.push(`🎁 Tarjeta de lealtad completa: ${o.loyalty_reward} (canjéalo en Reportes → Clientes si se lo das)`);
  let pay = `Pago: ${PAYMENT_LABELS[o.payment_method]}`;
  if (o.payment_method === 'cash' && o.cash_amount) pay += ` (paga con ${m(o.cash_amount)}, cambio ${m(o.change_due)})`;
  if (o.paid) pay += ' · ✅ ya pagado';
  L.push(pay);
  if (o.notes) L.push(`Notas: ${o.notes}`);
  if (baseUrl) {
    L.push('');
    L.push(forCustomer ? `Seguimiento: ${baseUrl}/pedido.html?t=${o.token}` : `Panel: ${baseUrl}/admin/`);
    if (!forCustomer && o.fulfillment === 'delivery' && o.token) L.push(`📤 Pasar al grupo de repartidores: ${driverShareLink(o, baseUrl)}`);
  }
  return L.join('\n');
}
