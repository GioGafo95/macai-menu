import { Router } from 'express';
import { getSettings, getCatalog, bySort, PUBLIC_KEYS } from '../data.js';
import { buildOrder, createOrder, getOrderByToken, publicOrder, activeZones, formatOrderText, formatDriverText, isAvailable, byDistance, estimatedTimeFor, listOrders } from '../orders.js';
import { quoteDelivery, parsePoint } from '../distance.js';
import { catalogWithStock } from '../inventory.js';
import { livePromos, withPromoBonuses } from '../promos.js';
import { applyCoupon, countCouponUse, evaluateCoupon, couponLabel } from '../coupons.js';
import { loyaltyOn, loyaltyFor } from '../loyalty.js';
import { openNow, nextOpening, scheduleOn, scheduleSlots } from '../hours.js';
import { subscribeCustomer } from '../customer-notify.js';
import { publicKey } from '../push.js';
import { notifyReceipt } from '../notify.js';
import { store } from '../data.js';
import multer from 'multer';
import { placesEnabled, autocomplete as placesAutocomplete, details as placeDetails } from '../places.js';
import { notifyNewOrder } from '../notify.js';
import { getGiveaway, publicGiveaway } from '../giveaway.js';
import { HttpError, rateLimit, settle, baseUrlOf } from '../util.js';

const r = Router();

export { baseUrlOf };

r.get('/menu', async (req, res) => {
  res.set('Cache-Control', 'no-store');
  res.json(await menuPayload());
});

/** Sorteo: ruleta, premios y ganadores (página /sorteo/). */
r.get('/sorteo', async (req, res) => {
  res.set('Cache-Control', 'no-store');
  res.json(publicGiveaway(await getGiveaway()));
});

/** Menú visible (productos activos, opciones y zonas). Lo usan la página de pedidos y el modo mesero. */
export async function menuPayload() {
  const [s, rawCat] = await Promise.all([getSettings(), getCatalog()]);
  const cat = withPromoBonuses(await catalogWithStock(rawCat, s)); // lo agotado no se muestra; promos que regalan opciones
  const settings = Object.fromEntries(PUBLIC_KEYS.map((k) => [k, s[k]]));
  settings.address_search = placesEnabled(s) ? 'google' : 'osm';
  // Abierto "ahorita" (interruptor + horario automático) y horarios para programar
  settings.store_open = openNow(s) ? '1' : '0';
  settings.store_switch = s.store_open;
  settings.next_open = nextOpening(s)?.label || '';
  settings.schedule_enabled = scheduleOn(s) && s.store_open === '1' ? '1' : '0';
  settings.schedule_slots = settings.schedule_enabled === '1' ? scheduleSlots(s) : [];

  const categories = cat.categories.filter((c) => c.active).sort(bySort).map(({ id, name }) => ({ id, name }));
  const groups = {};
  for (const g of [...cat.groups].sort(bySort)) {
    groups[g.id] = {
      id: g.id, name: g.name, min_select: g.min_select, max_select: g.max_select, extra: !!g.extra,
      options: g.toppings.filter((t) => t.active).sort(bySort)
        .map(({ id, name, price, description }) => ({ id, name, price, description: description || '' })),
    };
  }

  // Un producto con un grupo obligatorio sin opciones disponibles (todo agotado) no se puede pedir
  const missingRequired = (p) => (p.group_ids || []).some((gid) => {
    const g = cat.groups.find((x) => x.id === gid);
    return g && g.min_select > 0 && groups[gid].options.length < g.min_select;
  });
  const products = cat.products.filter((p) => isAvailable(p, cat) && !missingRequired(p)).sort(bySort).map((p) => ({
    id: p.id, category_id: p.category_id, name: p.name, description: p.description, price: p.price,
    image: p.image, featured: !!p.featured, allow_notes: !!p.allow_notes,
    included_count: p.included_count || 0, included_value: p.included_value || 0,
    combo_count: Number(p.combo_count) >= 2 ? Number(p.combo_count) : 0, combo_label: p.combo_label || '',
    tags: p.tags || [], bonus_included: p.bonus_included || 0, bonus_title: p.bonus_title || '',
    groups: (p.group_ids || []).filter((gid) => groups[gid]?.options.length),
  }));

  // Productos sin categoría van en "Otros"
  if (products.some((p) => !categories.find((c) => c.id === p.category_id))) {
    categories.push({ id: 0, name: 'Otros' });
    for (const p of products) if (!categories.find((c) => c.id === p.category_id)) p.category_id = 0;
  }

  const promos = livePromos(rawCat, new Set(products.map((p) => p.id)));
  const g = await getGiveaway();
  const giveaway = g.active ? { title: g.title, winners: g.draws.length, prizes: g.prizes.length } : null;
  return { settings, categories, products, groups, zones: activeZones(cat), popular: await popular(products, groups), promos, giveaway };
}

/**
 * Lo más pedido de los últimos 60 días: producto + sabor (la opción del grupo obligatorio de "elige 1").
 * Se recalcula cada 10 minutos. Devuelve [{ product_id, option_id|null, count }].
 */
let popularCache = { at: 0, rows: [] };
async function popular(products, groups) {
  if (Date.now() - popularCache.at > 10 * 60_000) {
    try {
      const from = new Date(Date.now() - 60 * 86400_000).toISOString();
      const { data: orders } = await listOrders({ from, limit: 500 });
      const counts = new Map();
      for (const o of orders) {
        if (o.status === 'cancelado') continue;
        for (const it of o.items || []) {
          const k = `${it.product_id}|${(it.toppings || []).map((t) => t.id).join(',')}`;
          counts.set(k, (counts.get(k) || 0) + (it.quantity || 1));
        }
      }
      popularCache = { at: Date.now(), rows: [...counts].map(([k, n]) => [k.split('|'), n]) };
    } catch (e) {
      console.error('No se pudo calcular lo más pedido:', e.message);
      popularCache = { at: Date.now(), rows: [] };
    }
  }
  // Se agrupa por producto + sabor con el menú actual (solo lo que sigue disponible)
  const out = new Map();
  for (const [[pid, tops], n] of popularCache.rows) {
    const p = products.find((x) => x.id === Number(pid));
    if (!p) continue;
    const ids = tops ? tops.split(',').map(Number) : [];
    const flavorGroup = p.groups.map((g) => groups[g]).find((g) => g.min_select > 0 && g.max_select === 1);
    const opt = flavorGroup ? ids.find((id) => flavorGroup.options.some((o) => o.id === id)) ?? null : null;
    const k = `${p.id}|${opt}`;
    const cur = out.get(k) || { product_id: p.id, option_id: opt, count: 0 };
    cur.count += n;
    out.set(k, cur);
  }
  return [...out.values()].sort((a, b) => b.count - a.count).slice(0, 6);
}

// Costo de envío según el punto que el cliente marca en el mapa
r.post('/delivery-quote', rateLimit({ windowMs: 10 * 60_000, max: 60, message: 'Demasiadas consultas. Intenta en unos minutos.' }), async (req, res) => {
  const s = await getSettings();
  if (!byDistance(s)) throw new HttpError(400, 'El envío no se calcula por distancia');
  res.set('Cache-Control', 'no-store');
  res.json(await quoteDelivery(req.body, s));
});

// Promos vigentes (la página las vuelve a pedir cada poco para que el contador de regalos se vea en vivo)
r.get('/promos', async (req, res) => {
  const [s, rawCat] = await Promise.all([getSettings(), getCatalog()]);
  const cat = await catalogWithStock(rawCat, s);
  const visible = new Set(cat.products.filter((p) => p.active).map((p) => p.id));
  res.set('Cache-Control', 'no-store');
  res.json({ promos: livePromos(rawCat, visible) });
});

// Revisar un cupón antes de confirmar (el descuento final se recalcula al crear el pedido)
r.post('/coupon', rateLimit({ windowMs: 10 * 60_000, max: 30, message: 'Demasiados intentos. Espera unos minutos.' }), async (req, res) => {
  const b = req.body || {};
  const { coupon, discount } = await evaluateCoupon(await getCatalog(), b.code, {
    subtotal: Number(b.subtotal) || 0, delivery_fee: Number(b.delivery_fee) || 0, fulfillment: b.fulfillment, phone: b.phone,
  });
  res.set('Cache-Control', 'no-store');
  res.json({ code: coupon.code, type: coupon.type, value: coupon.value, min_subtotal: coupon.min_subtotal || 0, label: couponLabel(coupon), discount });
});

// Comprobante de transferencia: el cliente sube la foto desde la página de su pedido
const receiptUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 8 * 1024 * 1024, files: 1 },
  fileFilter: (req, file, cb) => (RECEIPT_EXT[file.mimetype] ? cb(null, true) : cb(new HttpError(400, 'Sube una foto (JPG, PNG o WEBP) de tu comprobante'))),
});
const RECEIPT_EXT = { 'image/jpeg': '.jpg', 'image/png': '.png', 'image/webp': '.webp' };
r.post('/orders/:token/receipt', rateLimit({ windowMs: 10 * 60_000, max: 10, message: 'Demasiados intentos. Espera unos minutos.' }), receiptUpload.single('image'), async (req, res) => {
  const order = await store.getOrderByToken(req.params.token);
  if (!order) throw new HttpError(404, 'Pedido no encontrado');
  if (order.payment_method !== 'transfer' || order.status === 'cancelado') throw new HttpError(400, 'Este pedido no es por transferencia');
  if (!req.file) throw new HttpError(400, 'No se recibió ninguna foto');
  order.receipt_url = await store.saveUpload(req.file.buffer, RECEIPT_EXT[req.file.mimetype], req.file.mimetype);
  order.receipt_at = new Date().toISOString();
  await store.putOrder(order);
  await notifyReceipt(order);
  res.status(201).json({ receipt_url: order.receipt_url });
});

// Avisos push al cliente cuando cambia el estado de su pedido
r.get('/push-key', async (req, res) => res.json({ key: await publicKey() }));
r.post('/orders/:token/push', rateLimit({ windowMs: 10 * 60_000, max: 20, message: 'Demasiados intentos.' }), async (req, res) => {
  res.json(await subscribeCustomer(req.params.token, req.body?.subscription));
});

// Tarjeta de lealtad: sellos de un teléfono
r.post('/loyalty', rateLimit({ windowMs: 10 * 60_000, max: 30, message: 'Demasiadas consultas. Espera unos minutos.' }), async (req, res) => {
  const s = await getSettings();
  if (!loyaltyOn(s)) throw new HttpError(404, 'La tarjeta de lealtad no está activa');
  res.set('Cache-Control', 'no-store');
  res.json({ ...(await loyaltyFor(s, req.body?.phone)), reward: s.loyalty_reward });
});

// Buscador de direcciones (Google Places). La clave se queda en el servidor.
const placesLimit = rateLimit({ windowMs: 10 * 60_000, max: 120, message: 'Demasiadas búsquedas. Espera un momento o toca el mapa.' });
r.post('/places/autocomplete', placesLimit, async (req, res) => {
  const s = await getSettings();
  if (!placesEnabled(s)) throw new HttpError(404, 'Buscador no configurado');
  res.set('Cache-Control', 'no-store');
  res.json({ results: await placesAutocomplete(s, req.body || {}) });
});
r.post('/places/details', placesLimit, async (req, res) => {
  const s = await getSettings();
  if (!placesEnabled(s)) throw new HttpError(404, 'Buscador no configurado');
  res.set('Cache-Control', 'no-store');
  res.json(await placeDetails(s, req.body || {}));
});

r.post('/orders', rateLimit({ windowMs: 10 * 60_000, max: 15, message: 'Has enviado muchos pedidos seguidos. Intenta en unos minutos o escríbenos por WhatsApp.' }), async (req, res) => {
  const [s, rawCat] = await Promise.all([getSettings(), getCatalog()]);
  const cat = withPromoBonuses(await catalogWithStock(rawCat, s));
  const body = req.body || {};
  let quote = null;
  if (body.fulfillment !== 'pickup' && byDistance(s) && s.delivery_enabled === '1') {
    const point = parsePoint(body.location);
    if (point) quote = { ...(await quoteDelivery(point, s)), ...point };
  }
  const data = await applyCoupon(buildOrder(body, s, cat, { quote }), rawCat, body.coupon_code);
  if (loyaltyOn(s)) {
    const card = await loyaltyFor(s, data.customer.phone).catch(() => null);
    if (card?.rewards) data.loyalty_reward = s.loyalty_reward || 'Premio de lealtad';
  }
  const order = await createOrder(data);
  if (order.coupon) await countCouponUse(order.coupon.code);
  const baseUrl = s.public_url || baseUrlOf(req);

  let whatsapp_url = null;
  const wa = (s.whatsapp_number || '').replace(/\D/g, '');
  if (wa) whatsapp_url = `https://wa.me/${wa}?text=${encodeURIComponent(formatOrderText(order, s, { baseUrl, forCustomer: true }))}`;

  await settle(notifyNewOrder(order, baseUrl), 'notificación');
  res.status(201).json({ id: order.id, token: order.token, total: order.total, whatsapp_url });
});

// Enlace del mensaje de WhatsApp a la tienda: abre WhatsApp con el texto para el grupo de repartidores
r.get('/orders/:token/repartidor', async (req, res) => {
  const order = await getOrderByToken(req.params.token);
  if (!order) throw new HttpError(404, 'Pedido no encontrado');
  const s = await getSettings();
  res.set('Cache-Control', 'no-store');
  res.redirect(302, `https://wa.me/?text=${encodeURIComponent(formatDriverText(order, s))}`);
});

r.get('/orders/:token', async (req, res) => {
  const order = await getOrderByToken(req.params.token);
  if (!order) throw new HttpError(404, 'Pedido no encontrado');
  const s = await getSettings();
  const out = publicOrder(order, s);
  const wa = (s.whatsapp_number || '').replace(/\D/g, '');
  out.whatsapp_url = wa
    ? `https://wa.me/${wa}?text=${encodeURIComponent(formatOrderText(order, s, { baseUrl: s.public_url || baseUrlOf(req), forCustomer: true }))}`
    : null;
  out.business_name = s.business_name;
  out.currency = s.currency;
  out.locale = s.locale;
  out.estimated_time = estimatedTimeFor(order, s);
  res.set('Cache-Control', 'no-store');
  res.json(out);
});

export default r;
