import { Router } from 'express';
import multer from 'multer';
import {
  store, getSettings, updateSettings, getCatalog, mutateCatalog, nextSeq, bySort,
  EDITABLE_KEYS, PRIVATE_KEYS, randomKey,
} from '../data.js';
import { requireAdmin, requireRole, verifyPassword, setSessionCookie, clearSessionCookie, changePassword, setWaiterPassword, verifyUser, setUserCookie, clearUserCookie, listUsers, saveUser, deleteUser, ROLES } from '../auth.js';
import { listOrders, updateOrder, editOrder, getOrder, salesSummary, formatDriverText, STATUSES, ACTIVE_STATUSES } from '../orders.js';
import { notifyOrderUpdated, sendTest } from '../notify.js';
import { publicKey, subscribe, unsubscribe, subscriptionCount } from '../push.js';
import { PROMO_THEMES, isPromoLive, promoCounter } from '../promos.js';
import { cashReport, closeCash, cashHistory, salesReport, customersReport, driversReport } from '../reports.js';
import { COUPON_TYPES, normCode } from '../coupons.js';
import { normalizeHours } from '../hours.js';
import { loyaltyOn, loyaltyMap, redeemReward, phoneKey } from '../loyalty.js';
import { todayLocal } from '../purchases.js';
import { parseTiers } from '../distance.js';
import inventoryRoutes from './inventory.js';
import { getGiveaway, publicGiveaway, updateGiveaway, spin, undoLast, resetDraws } from '../giveaway.js';
import { HttpError, reqStr, str, int, num, bool, parseDate, rateLimit, isSafeImageUrl, settle, baseUrlOf } from '../util.js';

const r = Router();
const idOf = (req) => Number(req.params.id) || 0;
const must = (row, what = 'Elemento') => {
  if (!row) throw new HttpError(404, `${what} no encontrado`);
  return row;
};
const find = (list, id) => list.find((x) => x.id === id);

/* ------------------------------ Sesión ------------------------------ */

r.post('/login', rateLimit({ windowMs: 15 * 60_000, max: 10, message: 'Demasiados intentos. Espera 15 minutos.' }), async (req, res) => {
  const user = str(req.body?.user, 40);
  const password = str(req.body?.password, 200);
  if (user) {
    // Empleado con usuario propio
    const u = await verifyUser(user, password);
    if (!u) throw new HttpError(401, 'Usuario o contraseña incorrectos');
    if (u.role === 'mesero') throw new HttpError(403, 'Los meseros entran en /mesero/');
    if (/(^|;\s*)macai_admin=/.test(req.headers.cookie || '')) clearSessionCookie(res);
    await setUserCookie(req, res, u);
    return res.json({ ok: true, role: u.role, name: u.name });
  }
  if (!(await verifyPassword(password))) throw new HttpError(401, 'Contraseña incorrecta');
  // Solo si había sesión de empleado: así el primer Set-Cookie es la sesión (clientes simples leen solo ese)
  if (/(^|;\s*)macai_user=/.test(req.headers.cookie || '')) clearUserCookie(res);
  await setSessionCookie(req, res);
  res.json({ ok: true, role: 'admin' });
});

r.post('/logout', (req, res) => {
  clearSessionCookie(res);
  clearUserCookie(res);
  res.json({ ok: true });
});

r.use(requireAdmin);
r.use(requireRole);

r.get('/me', (req, res) => res.json({ ok: true, ...req.user, role_label: ROLES[req.user.role] }));

/* ------------------------- Empleados (solo admin) ------------------------- */

r.get('/drivers', async (req, res) => res.json((await getSettings()).drivers.split('\n').map((x) => x.trim()).filter(Boolean)));
r.get('/reports/drivers', async (req, res) => res.json(await driversReport({ from: req.query.from ? String(req.query.from) : undefined, to: req.query.to ? String(req.query.to) : undefined })));

r.get('/users', async (req, res) => res.json({ users: await listUsers(), roles: ROLES }));
r.post('/users', async (req, res) => res.status(201).json(await saveUser(req.body || {})));
r.put('/users/:id', async (req, res) => res.json(await saveUser(req.body || {}, idOf(req))));
r.delete('/users/:id', async (req, res) => { await deleteUser(idOf(req)); res.json({ ok: true }); });

r.use('/inventory', inventoryRoutes);

/* ------------------------------ Sorteo ------------------------------ */

r.use('/sorteo', (req, res, next) => { res.set('Cache-Control', 'no-store'); next(); });
r.get('/sorteo', async (req, res) => res.json(publicGiveaway(await getGiveaway())));
r.put('/sorteo', async (req, res) => res.json(await updateGiveaway(req.body || {})));
r.post('/sorteo/spin', async (req, res) => res.json(await spin()));
r.post('/sorteo/undo', async (req, res) => res.json(await undoLast()));
r.post('/sorteo/reset', async (req, res) => res.json(await resetDraws()));

/* ----------------------------- Categorías ----------------------------- */

r.get('/categories', async (req, res) => res.json((await getCatalog()).categories.sort(bySort)));

r.post('/categories', async (req, res) => {
  const b = req.body || {};
  const name = reqStr(b.name, 'El nombre', 60);
  const c = await mutateCatalog((cat) => {
    const row = { id: nextSeq(cat, 'category'), name, sort: int(b.sort), active: bool(b.active, true) };
    cat.categories.push(row);
    return row;
  });
  res.status(201).json(c);
});

r.put('/categories/:id', async (req, res) => {
  const b = req.body || {};
  const c = await mutateCatalog((cat) => {
    const row = must(find(cat.categories, idOf(req)), 'Categoría');
    if (b.name !== undefined) row.name = reqStr(b.name, 'El nombre', 60);
    if (b.sort !== undefined) row.sort = int(b.sort);
    if (b.active !== undefined) row.active = bool(b.active);
    return row;
  });
  res.json(c);
});

r.delete('/categories/:id', async (req, res) => {
  await mutateCatalog((cat) => {
    must(find(cat.categories, idOf(req)), 'Categoría');
    cat.categories = cat.categories.filter((c) => c.id !== idOf(req));
    for (const p of cat.products) if (p.category_id === idOf(req)) p.category_id = null;
  });
  res.json({ ok: true });
});

/* ------------------------------ Productos ------------------------------ */

const PRODUCT_TAGS = ['vegano', 'sin_gluten', 'sin_azucar', 'proteina', 'nuevo'];
const productOut = (p) => ({ ...p, topping_group_ids: p.group_ids || [] });

function applyProductFields(cat, p, b) {
  const has = (k) => b[k] !== undefined;
  if (has('image')) {
    const image = str(b.image, 500) || null;
    if (!isSafeImageUrl(image)) throw new HttpError(400, 'La imagen debe ser un archivo subido o una URL https://');
    p.image = image;
  }
  if (has('category_id')) {
    const cid = b.category_id === null || b.category_id === '' ? null : int(b.category_id) || null;
    if (cid && !find(cat.categories, cid)) throw new HttpError(400, 'La categoría no existe');
    p.category_id = cid;
  }
  if (has('name')) p.name = reqStr(b.name, 'El nombre', 80);
  if (has('description')) p.description = str(b.description, 500);
  if (has('price')) p.price = num(b.price, 'El precio');
  if (has('active')) p.active = bool(b.active);
  if (has('featured')) p.featured = bool(b.featured);
  if (has('allow_notes')) p.allow_notes = bool(b.allow_notes);
  if (has('sort')) p.sort = int(b.sort);
  if (has('included_count')) p.included_count = Math.max(0, int(b.included_count));
  if (has('included_value')) p.included_value = num(b.included_value || 0, 'El valor de las opciones incluidas');
  // Combo: el cliente arma N piezas, cada una con sus opciones (0 o 1 = producto normal)
  if (has('combo_count')) {
    const n = b.combo_count === '' || b.combo_count === null ? 0 : int(b.combo_count);
    if (n < 0 || n > 6) throw new HttpError(400, 'Un combo puede tener de 2 a 6 piezas');
    p.combo_count = n >= 2 ? n : 0;
  }
  if (has('combo_label')) p.combo_label = str(b.combo_label, 30);
  if (Array.isArray(b.tags)) p.tags = [...new Set(b.tags.map(String))].filter((x) => PRODUCT_TAGS.includes(x));
  if (Array.isArray(b.topping_group_ids)) {
    p.group_ids = [...new Set(b.topping_group_ids.map(Number))].filter((gid) => find(cat.groups, gid));
  }
}

r.get('/products', async (req, res) => {
  res.json((await getCatalog()).products.sort(bySort).map(productOut));
});

r.post('/products', async (req, res) => {
  const b = req.body || {};
  if (b.price === undefined) throw new HttpError(400, 'El precio es obligatorio');
  reqStr(b.name, 'El nombre', 80);
  const p = await mutateCatalog((cat) => {
    const row = {
      id: nextSeq(cat, 'product'), category_id: null, name: '', description: '', price: 0, image: null,
      active: true, featured: false, allow_notes: true, sort: 0, included_count: 0, included_value: 0, group_ids: [],
    };
    applyProductFields(cat, row, b);
    cat.products.push(row);
    return row;
  });
  res.status(201).json(productOut(p));
});

r.put('/products/:id', async (req, res) => {
  const p = await mutateCatalog((cat) => {
    const row = must(find(cat.products, idOf(req)), 'Producto');
    applyProductFields(cat, row, req.body || {});
    return row;
  });
  res.json(productOut(p));
});

r.delete('/products/:id', async (req, res) => {
  await mutateCatalog((cat) => {
    must(find(cat.products, idOf(req)), 'Producto');
    cat.products = cat.products.filter((p) => p.id !== idOf(req));
  });
  res.json({ ok: true });
});

/* ------------------------------- Promociones ------------------------------- */

const ymd = (v) => {
  const t = str(v, 10);
  if (!t) return '';
  if (!/^\d{4}-\d{2}-\d{2}$/.test(t) || Number.isNaN(Date.parse(t))) throw new HttpError(400, 'Fecha inválida (usa AAAA-MM-DD)');
  return t;
};
const optMoney = (v, what) => (v === undefined || v === null || v === '' ? null : num(v, what));

function applyPromoFields(cat, p, b) {
  const has = (k) => b[k] !== undefined;
  if (has('title')) p.title = reqStr(b.title, 'El título', 60);
  if (has('description')) p.description = str(b.description, 200);
  if (has('price')) p.price = optMoney(b.price, 'El precio');
  if (has('old_price')) p.old_price = optMoney(b.old_price, 'El precio anterior');
  if (has('badge')) p.badge = str(b.badge, 24);
  if (has('theme')) p.theme = PROMO_THEMES.includes(b.theme) ? b.theme : 'naranja';
  if (has('image')) {
    const image = str(b.image, 500) || null;
    if (!isSafeImageUrl(image)) throw new HttpError(400, 'La imagen debe ser un archivo subido o una URL https://');
    p.image = image;
  }
  if (has('product_id')) {
    const pid = b.product_id === null || b.product_id === '' ? null : int(b.product_id) || null;
    if (pid && !find(cat.products, pid)) throw new HttpError(400, 'El producto no existe');
    p.product_id = pid;
  }
  if (Array.isArray(b.days)) p.days = [...new Set(b.days.map(Number))].filter((d) => d >= 0 && d <= 6).sort();
  if (has('starts')) p.starts = ymd(b.starts);
  if (has('ends')) p.ends = ymd(b.ends);
  if (p.starts && p.ends && p.ends < p.starts) throw new HttpError(400, 'La fecha de fin es antes que la de inicio');
  if (has('active')) p.active = bool(b.active);
  if (has('sort')) p.sort = int(b.sort);
  if (has('layout')) p.layout = b.layout === 'poster' ? 'poster' : 'card';
  if (has('counter_total')) {
    const n = b.counter_total === '' || b.counter_total === null ? 0 : int(b.counter_total);
    if (!(n >= 0 && n <= 100_000)) throw new HttpError(400, 'La cantidad del contador no es válida');
    p.counter_total = n;
    p.counter_given = Math.min(p.counter_given || 0, n);
  }
  if (has('counter_label')) p.counter_label = str(b.counter_label, 30);
  if (has('counter_given')) {
    const g = int(b.counter_given);
    if (!(g >= 0)) throw new HttpError(400, 'Entregados no es válido');
    p.counter_given = Math.min(g, p.counter_total || 0);
  }
  // Regalo automático: N opciones gratis en los productos elegidos (ej. "topping extra gratis")
  if (has('bonus_included')) p.bonus_included = Math.max(0, Math.min(5, int(b.bonus_included) || 0));
  if (Array.isArray(b.bonus_product_ids)) p.bonus_product_ids = [...new Set(b.bonus_product_ids.map(Number))].filter((id) => find(cat.products, id));
}

// Contador de regalos: delta -1 = se entregó uno (quedan menos), +1 = corregir
r.post('/promos/:id/counter', async (req, res) => {
  const delta = int(req.body?.given_delta);
  if (![1, -1].includes(delta)) throw new HttpError(400, 'given_delta debe ser 1 o -1');
  const p = await mutateCatalog((cat) => {
    const row = must(find(cat.promos || [], idOf(req)), 'Promoción');
    if (!row.counter_total) throw new HttpError(400, 'Esta promo no tiene contador');
    const given = (row.counter_given || 0) + delta;
    if (given > row.counter_total) throw new HttpError(400, 'Ya se entregaron todos');
    row.counter_given = Math.max(0, given);
    return row;
  });
  res.json({ ...p, counter: promoCounter(p) });
});

r.get('/promos', async (req, res) => {
  const cat = await getCatalog();
  const today = todayLocal();
  res.json((cat.promos || []).sort(bySort).map((p) => ({ ...p, live: isPromoLive(p, today), counter: promoCounter(p) })));
});

r.post('/promos', async (req, res) => {
  const b = req.body || {};
  reqStr(b.title, 'El título', 60);
  const p = await mutateCatalog((cat) => {
    cat.promos ||= [];
    const row = {
      id: nextSeq(cat, 'promo'), title: '', description: '', price: null, old_price: null, badge: 'Promo',
      theme: 'naranja', image: null, product_id: null, days: [], starts: '', ends: '', active: true, sort: cat.promos.length + 1,
    };
    applyPromoFields(cat, row, b);
    cat.promos.push(row);
    return row;
  });
  res.status(201).json(p);
});

r.put('/promos/:id', async (req, res) => {
  const p = await mutateCatalog((cat) => {
    const row = must(find(cat.promos || [], idOf(req)), 'Promoción');
    applyPromoFields(cat, row, req.body || {});
    return row;
  });
  res.json(p);
});

r.delete('/promos/:id', async (req, res) => {
  await mutateCatalog((cat) => {
    must(find(cat.promos || [], idOf(req)), 'Promoción');
    cat.promos = cat.promos.filter((p) => p.id !== idOf(req));
  });
  res.json({ ok: true });
});

/* ------------------------------- Cupones ------------------------------- */

function applyCouponFields(cat, c, b) {
  const has = (k) => b[k] !== undefined;
  if (has('code')) {
    const code = normCode(b.code);
    if (!/^[A-Z0-9_-]{3,30}$/.test(code)) throw new HttpError(400, 'El código debe tener de 3 a 30 letras o números, sin espacios');
    if ((cat.coupons || []).some((x) => x.code === code && x.id !== c.id)) throw new HttpError(400, 'Ya existe un cupón con ese código');
    c.code = code;
  }
  if (has('type')) c.type = COUPON_TYPES.includes(b.type) ? b.type : 'percent';
  if (has('value')) c.value = b.value === '' || b.value == null ? 0 : num(b.value, 'El valor');
  if (c.type === 'percent' && !(c.value > 0 && c.value <= 100)) throw new HttpError(400, 'El porcentaje debe ser de 1 a 100');
  if (c.type === 'amount' && !(c.value > 0)) throw new HttpError(400, 'Escribe cuánto descuenta el cupón');
  if (has('min_subtotal')) c.min_subtotal = b.min_subtotal === '' || b.min_subtotal == null ? 0 : num(b.min_subtotal, 'El mínimo');
  if (has('max_uses')) c.max_uses = b.max_uses === '' || b.max_uses == null ? 0 : Math.max(0, int(b.max_uses));
  if (has('once_per_phone')) c.once_per_phone = bool(b.once_per_phone);
  if (has('starts')) c.starts = ymd(b.starts);
  if (has('ends')) c.ends = ymd(b.ends);
  if (c.starts && c.ends && c.ends < c.starts) throw new HttpError(400, 'La fecha de fin es antes que la de inicio');
  if (has('active')) c.active = bool(b.active);
  if (has('note')) c.note = str(b.note, 120);
}

r.get('/coupons', async (req, res) => res.json(((await getCatalog()).coupons || []).sort((a, b) => b.id - a.id)));

r.post('/coupons', async (req, res) => {
  const b = req.body || {};
  const c = await mutateCatalog((cat) => {
    cat.coupons ||= [];
    const row = { id: nextSeq(cat, 'coupon'), code: '', type: 'percent', value: 10, min_subtotal: 0, max_uses: 0, uses: 0, once_per_phone: false, starts: '', ends: '', active: true, note: '' };
    applyCouponFields(cat, row, { code: '', ...b });
    cat.coupons.push(row);
    return row;
  });
  res.status(201).json(c);
});

r.put('/coupons/:id', async (req, res) => {
  const c = await mutateCatalog((cat) => {
    const row = must(find(cat.coupons || [], idOf(req)), 'Cupón');
    applyCouponFields(cat, row, req.body || {});
    return row;
  });
  res.json(c);
});

r.delete('/coupons/:id', async (req, res) => {
  await mutateCatalog((cat) => {
    must(find(cat.coupons || [], idOf(req)), 'Cupón');
    cat.coupons = cat.coupons.filter((c) => c.id !== idOf(req));
  });
  res.json({ ok: true });
});

/* --------------------------- Tarjeta de lealtad --------------------------- */

r.post('/loyalty/redeem', async (req, res) => {
  const s = await getSettings();
  if (!loyaltyOn(s)) throw new HttpError(400, 'Activa la tarjeta de lealtad en Ajustes');
  res.json(await redeemReward(s, req.body?.phone));
});

/* ------------------------------- Imágenes ------------------------------- */

const MIME_EXT = { 'image/jpeg': '.jpg', 'image/png': '.png', 'image/webp': '.webp', 'image/gif': '.gif' };
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 5 * 1024 * 1024, files: 1 },
  fileFilter: (req, file, cb) => {
    if (MIME_EXT[file.mimetype]) cb(null, true);
    else cb(new HttpError(400, 'Solo se permiten imágenes JPG, PNG, WEBP o GIF'));
  },
});

r.post('/upload', upload.single('image'), async (req, res) => {
  if (!req.file) throw new HttpError(400, 'No se recibió ninguna imagen');
  const url = await store.saveUpload(req.file.buffer, MIME_EXT[req.file.mimetype], req.file.mimetype);
  res.status(201).json({ url });
});

/* --------------------------- Grupos de toppings --------------------------- */

const groupOut = (g) => ({ ...g, toppings: [...g.toppings].sort(bySort) });

function applyGroupFields(g, b) {
  if (b.name !== undefined) g.name = reqStr(b.name, 'El nombre', 60);
  if (b.min_select !== undefined) g.min_select = Math.max(0, int(b.min_select));
  if (b.max_select !== undefined) g.max_select = Math.max(0, int(b.max_select));
  if (b.sort !== undefined) g.sort = int(b.sort);
  if (b.extra !== undefined) g.extra = bool(b.extra);
  if (g.max_select > 0 && g.min_select > g.max_select) throw new HttpError(400, 'El mínimo no puede ser mayor que el máximo');
}

const findTopping = (cat, id) => {
  for (const g of cat.groups) {
    const t = find(g.toppings, id);
    if (t) return { g, t };
  }
  return null;
};

r.get('/topping-groups', async (req, res) => {
  res.json((await getCatalog()).groups.sort(bySort).map(groupOut));
});

r.post('/topping-groups', async (req, res) => {
  const b = req.body || {};
  reqStr(b.name, 'El nombre', 60);
  const g = await mutateCatalog((cat) => {
    const row = { id: nextSeq(cat, 'group'), name: '', min_select: 0, max_select: 0, sort: 0, toppings: [] };
    applyGroupFields(row, b);
    cat.groups.push(row);
    return row;
  });
  res.status(201).json(groupOut(g));
});

r.put('/topping-groups/:id', async (req, res) => {
  const g = await mutateCatalog((cat) => {
    const row = must(find(cat.groups, idOf(req)), 'Grupo');
    applyGroupFields(row, req.body || {});
    return row;
  });
  res.json(groupOut(g));
});

r.delete('/topping-groups/:id', async (req, res) => {
  await mutateCatalog((cat) => {
    must(find(cat.groups, idOf(req)), 'Grupo');
    cat.groups = cat.groups.filter((g) => g.id !== idOf(req));
    for (const p of cat.products) p.group_ids = (p.group_ids || []).filter((gid) => gid !== idOf(req));
  });
  res.json({ ok: true });
});

r.post('/topping-groups/:id/toppings', async (req, res) => {
  const b = req.body || {};
  const name = reqStr(b.name, 'El nombre', 60);
  const price = num(b.price ?? 0, 'El precio');
  const g = await mutateCatalog((cat) => {
    const grp = must(find(cat.groups, idOf(req)), 'Grupo');
    grp.toppings.push({
      id: nextSeq(cat, 'topping'), name, price, description: str(b.description, 200),
      active: bool(b.active, true), sort: int(b.sort),
    });
    return grp;
  });
  res.status(201).json(groupOut(g));
});

r.put('/toppings/:id', async (req, res) => {
  const b = req.body || {};
  const g = await mutateCatalog((cat) => {
    const { g: grp, t } = must(findTopping(cat, idOf(req)), 'Topping');
    if (b.name !== undefined) t.name = reqStr(b.name, 'El nombre', 60);
    if (b.price !== undefined) t.price = num(b.price, 'El precio');
    if (b.description !== undefined) t.description = str(b.description, 200);
    if (b.active !== undefined) t.active = bool(b.active);
    if (b.sort !== undefined) t.sort = int(b.sort);
    return grp;
  });
  res.json(groupOut(g));
});

r.delete('/toppings/:id', async (req, res) => {
  const g = await mutateCatalog((cat) => {
    const { g: grp } = must(findTopping(cat, idOf(req)), 'Topping');
    grp.toppings = grp.toppings.filter((t) => t.id !== idOf(req));
    return grp;
  });
  res.json(groupOut(g));
});

/* ---------------------------- Zonas de envío ---------------------------- */

r.get('/zones', async (req, res) => res.json((await getCatalog()).zones.sort(bySort)));

r.post('/zones', async (req, res) => {
  const b = req.body || {};
  const name = reqStr(b.name, 'El nombre', 80);
  const fee = num(b.fee ?? 0, 'El costo');
  const z = await mutateCatalog((cat) => {
    const row = { id: nextSeq(cat, 'zone'), name, fee, active: bool(b.active, true), sort: int(b.sort) };
    cat.zones.push(row);
    return row;
  });
  res.status(201).json(z);
});

r.put('/zones/:id', async (req, res) => {
  const b = req.body || {};
  const z = await mutateCatalog((cat) => {
    const row = must(find(cat.zones, idOf(req)), 'Zona');
    if (b.name !== undefined) row.name = reqStr(b.name, 'El nombre', 80);
    if (b.fee !== undefined) row.fee = num(b.fee, 'El costo');
    if (b.active !== undefined) row.active = bool(b.active);
    if (b.sort !== undefined) row.sort = int(b.sort);
    return row;
  });
  res.json(z);
});

r.delete('/zones/:id', async (req, res) => {
  await mutateCatalog((cat) => {
    must(find(cat.zones, idOf(req)), 'Zona');
    cat.zones = cat.zones.filter((z) => z.id !== idOf(req));
  });
  res.json({ ok: true });
});

/* ------------------------------- Pedidos ------------------------------- */

r.get('/orders', async (req, res) => {
  const q = req.query;
  let statuses;
  if (q.view === 'active') statuses = ACTIVE_STATUSES;
  else if (q.status) statuses = String(q.status).split(',').filter((x) => STATUSES.includes(x));
  res.set('Cache-Control', 'no-store');
  const s = await getSettings();
  const out = await listOrders({
    from: parseDate(q.from),
    to: parseDate(q.to, true),
    statuses,
    limit: q.limit || 200,
    offset: q.offset,
    sort: q.view === 'active' ? 'asc' : 'desc',
  });
  out.data = out.data.map((o) => withDriver(o, s));
  res.json(out);
});

/** Agrega el texto para el grupo de repartidores (botón "Copiar para repartidor" del panel). */
const withDriver = (o, s) => ({ ...o, driver_text: formatDriverText(o, s) });

r.get('/orders/:id', async (req, res) => res.json(withDriver(must(await getOrder(idOf(req)), 'Pedido'), await getSettings())));

r.patch('/orders/:id', async (req, res) => {
  const b = req.body || {};
  const order = await updateOrder(idOf(req), { status: b.status, paid: b.paid === undefined ? undefined : bool(b.paid), created_at: b.created_at });
  await settle(notifyOrderUpdated(order), 'webhook');
  res.json(withDriver(order, await getSettings()));
});

/* ------------------------------- Reportes ------------------------------- */
r.get('/reports/cash', async (req, res) => res.json(await cashReport(req.query.date ? String(req.query.date) : undefined)));
r.post('/reports/cash/close', async (req, res) => res.json(await closeCash(String(req.body?.date || ''), req.body || {})));
r.get('/reports/cash/history', async (req, res) => res.json(await cashHistory()));
r.get('/reports/sales', async (req, res) => res.json(await salesReport({ from: req.query.from ? String(req.query.from) : undefined, to: req.query.to ? String(req.query.to) : undefined })));
r.get('/reports/customers', async (req, res) => {
  const [rep, s] = await Promise.all([customersReport({ q: String(req.query.q || '') }), getSettings()]);
  if (loyaltyOn(s)) {
    const { card } = await loyaltyMap(s);
    for (const row of rep.rows) row.loyalty = card(phoneKey(row.phone));
    rep.loyalty = { goal: Number(s.loyalty_goal), reward: s.loyalty_reward };
  }
  res.json(rep);
});

// Editar los datos del pedido (cliente, entrega, pago, envío, notas, fecha)
r.put('/orders/:id', async (req, res) => {
  const order = await editOrder(idOf(req), req.body || {}, { cat: await getCatalog() });
  await settle(notifyOrderUpdated(order), 'webhook');
  res.json(withDriver(order, await getSettings()));
});

r.get('/summary', async (req, res) => {
  res.json(await salesSummary({ from: parseDate(req.query.from), to: parseDate(req.query.to, true) }));
});

/* ------------------------------- Ajustes ------------------------------- */

const publicView = (s) => {
  s.waiter_enabled = s.waiter_password_hash ? '1' : '0';
  for (const k of PRIVATE_KEYS) delete s[k];
  return s;
};

r.get('/settings', async (req, res) => {
  const s = publicView(await getSettings());
  if (req.user?.role !== 'admin') {
    // Cajero / cocina: solo lo necesario para ver pedidos (sin claves ni integraciones)
    for (const k of Object.keys(s)) if (/^(api_key|webhook_url|google_maps_key|notify_)/.test(k)) delete s[k];
  }
  res.json(s);
});

r.put('/settings', async (req, res) => {
  const b = req.body || {};
  const url = (k) => {
    const v = str(b[k], 500);
    if (v && !/^https?:\/\/[^\s]+$/.test(v)) throw new HttpError(400, `"${k}" debe ser una URL que empiece con http:// o https://`);
    return v.replace(/\/+$/, '');
  };
  const patch = {};
  for (const k of EDITABLE_KEYS) {
    if (b[k] === undefined) continue;
    patch[k] = k === 'webhook_url' || k === 'public_url' ? url(k) : str(b[k], 2000);
  }
  if (patch.delivery_tiers !== undefined) {
    patch.delivery_tiers = parseTiers(patch.delivery_tiers, { strict: true }).map((t) => `${t.km} = ${t.fee}`).join('\n');
  }
  if (patch.delivery_mode !== undefined && !['distance', 'zones'].includes(patch.delivery_mode)) patch.delivery_mode = 'distance';
  if (patch.open_hours !== undefined) patch.open_hours = normalizeHours(patch.open_hours);
  for (const k of ['store_lat', 'store_lng']) {
    if (patch[k] === undefined) continue;
    const n = Number(patch[k]);
    if (!Number.isFinite(n) || Math.abs(n) > (k === 'store_lat' ? 90 : 180)) throw new HttpError(400, 'Ubicación del negocio inválida');
    patch[k] = String(Math.round(n * 1e6) / 1e6);
  }
  res.json(publicView(await updateSettings(patch)));
});

r.post('/settings/regenerate-api-key', async (req, res) => {
  res.json(publicView(await updateSettings({ api_key: randomKey('mk_') })));
});

r.post('/settings/regenerate-webhook-secret', async (req, res) => {
  res.json(publicView(await updateSettings({ webhook_secret: randomKey('whsec_') })));
});

r.post('/password', async (req, res) => {
  await changePassword(str(req.body?.current, 200), str(req.body?.next, 200));
  await setSessionCookie(req, res); // la sesión anterior queda invalidada; emitimos una nueva
  res.json({ ok: true });
});

// Contraseña del modo mesero (/mesero/). Vacía = desactivar el acceso de meseros.
r.post('/waiter-password', async (req, res) => {
  await setWaiterPassword(str(req.body?.password, 200));
  res.json(publicView(await getSettings()));
});

/* ---------------- Notificaciones push (app del panel) ---------------- */
r.get('/push', async (req, res) => {
  res.set('Cache-Control', 'no-store');
  res.json({ public_key: await publicKey(), devices: await subscriptionCount() });
});
r.post('/push/subscribe', async (req, res) => {
  const b = req.body || {};
  await subscribe(b.subscription, { label: b.label, subject: `${baseUrlOf(req)}/admin/` });
  res.json({ ok: true, devices: await subscriptionCount() });
});
r.post('/push/unsubscribe', async (req, res) => {
  await unsubscribe(String(req.body?.endpoint || ''));
  res.json({ ok: true, devices: await subscriptionCount() });
});

r.post('/notify/test', async (req, res) => {
  res.json({ results: await sendTest() });
});

export default r;
