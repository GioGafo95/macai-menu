/**
 * Reportes del panel (pestaña 📊 Reportes):
 *  - Corte de caja de un día: cuánto entró por método de pago, envíos, lo que falta por cobrar y el cierre con efectivo contado.
 *  - Ventas de un periodo: por día, por hora y día de la semana, productos más vendidos y comparación con el periodo anterior.
 *  - Clientes: agrupados por teléfono (cuánto han gastado, cuántas veces, último pedido, favorito).
 * Las fechas se manejan en hora de Los Mochis.
 */
import { store } from './store/index.js';
import { mutateDoc } from './data.js';
import { HttpError, round2, str, nowIso } from './util.js';
import { todayLocal } from './purchases.js';

const TZ = 'America/Mazatlan';
const r2 = (n) => round2(n || 0);
const ymdRe = /^\d{4}-\d{2}-\d{2}$/;

/** 'YYYY-MM-DD' en Los Mochis → [inicio ISO, fin ISO). Mazatlán no tiene horario de verano (UTC−7). */
export function localDayRange(ymd) {
  if (!ymdRe.test(ymd)) throw new HttpError(400, 'Fecha inválida (usa AAAA-MM-DD)');
  const start = new Date(`${ymd}T00:00:00-07:00`);
  return [start.toISOString(), new Date(start.getTime() + 86_400_000).toISOString()];
}
const localParts = (iso) => {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-CA', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', hourCycle: 'h23', weekday: 'short' })
    .formatToParts(new Date(iso)).map((x) => [x.type, x.value]));
  return { ymd: `${p.year}-${p.month}-${p.day}`, hour: Number(p.hour), wd: ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(p.weekday) };
};
const addDays = (ymd, n) => new Date(Date.parse(`${ymd}T12:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);

async function ordersBetween(fromYmd, toYmd) {
  const [from] = localDayRange(fromYmd);
  const [, to] = localDayRange(toYmd);
  const rows = await store.queryOrders({ index: 'created', from, to, limit: 20000 });
  return rows.filter((o) => o.created_at >= from && o.created_at < to);
}

/* ------------------------------ Corte de caja ------------------------------ */

const METHODS = { cash: 'Efectivo', transfer: 'Transferencia', card: 'Tarjeta' };

export async function cashReport(date = todayLocal()) {
  const all = await ordersBetween(date, date);
  const valid = all.filter((o) => o.status !== 'cancelado');
  const by = {};
  for (const k of Object.keys(METHODS)) by[k] = { method: k, label: METHODS[k], orders: 0, total: 0, paid: 0, unpaid: 0 };
  for (const o of valid) {
    const m = by[o.payment_method] || (by[o.payment_method] = { method: o.payment_method, label: o.payment_method, orders: 0, total: 0, paid: 0, unpaid: 0 });
    m.orders++;
    m.total = r2(m.total + o.total);
    if (o.paid) m.paid = r2(m.paid + o.total); else m.unpaid = r2(m.unpaid + o.total);
  }
  const deliveries = valid.filter((o) => o.fulfillment === 'delivery');
  const closes = (await store.getDoc('cash-closes'))?.data?.list || [];
  const close = closes.find((c) => c.date === date) || null;
  const total = r2(valid.reduce((a, o) => a + o.total, 0));
  return {
    date,
    orders: valid.length,
    cancelled: all.length - valid.length,
    total,
    subtotal: r2(valid.reduce((a, o) => a + o.subtotal, 0)),
    delivery_fees: r2(deliveries.reduce((a, o) => a + (o.delivery_fee || 0), 0)),
    deliveries: deliveries.length,
    methods: Object.values(by),
    by_fulfillment: ['delivery', 'pickup', 'dine_in'].map((f) => {
      const list = valid.filter((o) => o.fulfillment === f);
      return { fulfillment: f, orders: list.length, total: r2(list.reduce((a, o) => a + o.total, 0)) };
    }),
    expected_cash: by.cash.paid,
    unpaid: valid.filter((o) => !o.paid).map((o) => ({ id: o.id, name: o.customer?.name, total: o.total, payment_method: o.payment_method, status: o.status })),
    close,
  };
}

/** Cerrar caja: guarda el efectivo contado y la diferencia contra lo esperado. */
export async function closeCash(date, { counted_cash, notes } = {}) {
  if (!ymdRe.test(date)) throw new HttpError(400, 'Fecha inválida');
  const counted = Number(counted_cash);
  if (!Number.isFinite(counted) || counted < 0) throw new HttpError(400, 'Escribe cuánto efectivo contaste');
  const rep = await cashReport(date);
  const entry = {
    date, closed_at: nowIso(), counted_cash: r2(counted), expected_cash: rep.expected_cash, difference: r2(counted - rep.expected_cash),
    total: rep.total, orders: rep.orders, unpaid_count: rep.unpaid.length, notes: str(notes, 300) || null,
    methods: Object.fromEntries(rep.methods.map((m) => [m.method, { total: m.total, paid: m.paid }])),
  };
  await mutateDoc('cash-closes', () => ({ list: [] }), (doc) => {
    doc.list = [entry, ...doc.list.filter((c) => c.date !== date)].slice(0, 400);
  });
  return entry;
}

export async function cashHistory(limit = 31) {
  return ((await store.getDoc('cash-closes'))?.data?.list || []).slice(0, limit);
}

/* --------------------------------- Ventas --------------------------------- */

function summarize(list) {
  const valid = list.filter((o) => o.status !== 'cancelado');
  const total = r2(valid.reduce((a, o) => a + o.total, 0));
  return { orders: valid.length, total, average: valid.length ? r2(total / valid.length) : 0, valid };
}

export async function salesReport({ from, to } = {}) {
  to ||= todayLocal();
  from ||= addDays(to, -29);
  if (!ymdRe.test(from) || !ymdRe.test(to) || from > to) throw new HttpError(400, 'Periodo inválido');
  const days = Math.round((Date.parse(to) - Date.parse(from)) / 86_400_000) + 1;
  if (days > 400) throw new HttpError(400, 'El periodo máximo es de 400 días');
  const prevTo = addDays(from, -1), prevFrom = addDays(prevTo, -(days - 1));
  const [cur, prev] = await Promise.all([ordersBetween(from, to), ordersBetween(prevFrom, prevTo)]);
  const now = summarize(cur), before = summarize(prev);

  const byDay = new Map();
  for (let i = 0; i < days; i++) byDay.set(addDays(from, i), { date: addDays(from, i), orders: 0, total: 0 });
  const byHour = Array.from({ length: 24 }, (_, h) => ({ hour: h, orders: 0, total: 0 }));
  const byWeekday = Array.from({ length: 7 }, (_, d) => ({ weekday: d, orders: 0, total: 0 }));
  const products = new Map();
  const methods = {}, fulfillments = {};
  for (const o of now.valid) {
    const { ymd, hour, wd } = localParts(o.created_at);
    const d = byDay.get(ymd);
    if (d) { d.orders++; d.total = r2(d.total + o.total); }
    byHour[hour].orders++; byHour[hour].total = r2(byHour[hour].total + o.total);
    byWeekday[wd].orders++; byWeekday[wd].total = r2(byWeekday[wd].total + o.total);
    methods[o.payment_method] = r2((methods[o.payment_method] || 0) + o.total);
    fulfillments[o.fulfillment] = (fulfillments[o.fulfillment] || 0) + 1;
    for (const it of o.items || []) {
      const p = products.get(it.product_id) || { product_id: it.product_id, name: it.name, quantity: 0, total: 0 };
      p.quantity += it.quantity;
      p.total = r2(p.total + it.line_total);
      products.set(it.product_id, p);
    }
  }
  const pct = (a, b) => (b ? Math.round(((a - b) / b) * 100) : null);
  return {
    from, to, days,
    orders: now.orders, total: now.total, average: now.average,
    previous: { from: prevFrom, to: prevTo, orders: before.orders, total: before.total, average: before.average },
    change: { orders: pct(now.orders, before.orders), total: pct(now.total, before.total), average: pct(now.average, before.average) },
    by_day: [...byDay.values()],
    by_hour: byHour,
    by_weekday: byWeekday,
    methods, fulfillments,
    products: [...products.values()].sort((a, b) => b.quantity - a.quantity).slice(0, 15),
  };
}

/* -------------------------------- Clientes -------------------------------- */

const phoneKey = (p) => String(p || '').replace(/\D/g, '').slice(-10);

/** Clientes agrupados por teléfono (los pedidos sin teléfono, como comer aquí sin datos, no cuentan). */
export async function customersReport({ q = '', limit = 300 } = {}) {
  const all = await store.queryOrders({ index: 'created', limit: 20000 });
  const today = todayLocal();
  const map = new Map();
  for (const o of all) {
    if (o.status === 'cancelado') continue;
    const key = phoneKey(o.customer?.phone);
    if (key.length < 8) continue;
    const c = map.get(key) || { phone: o.customer.phone, name: '', orders: 0, total: 0, first: o.created_at, last: o.created_at, products: new Map(), last_order_id: o.id };
    c.orders++;
    c.total = r2(c.total + o.total);
    if (o.created_at < c.first) c.first = o.created_at;
    if (o.created_at >= c.last) { c.last = o.created_at; c.name = o.customer.name; c.phone = o.customer.phone; c.last_order_id = o.id; }
    if (!c.name) c.name = o.customer.name;
    for (const it of o.items || []) c.products.set(it.name, (c.products.get(it.name) || 0) + it.quantity);
    map.set(key, c);
  }
  const needle = String(q || '').toLowerCase().trim();
  const rows = [...map.values()].map((c) => {
    const lastYmd = localParts(c.last).ymd;
    const fav = [...c.products.entries()].sort((a, b) => b[1] - a[1])[0];
    return {
      phone: c.phone, name: c.name, orders: c.orders, total: c.total, average: r2(c.total / c.orders),
      first: c.first, last: c.last, last_order_id: c.last_order_id,
      days_since: Math.round((Date.parse(today) - Date.parse(lastYmd)) / 86_400_000),
      favorite: fav ? fav[0] : null,
    };
  }).filter((c) => !needle || c.name.toLowerCase().includes(needle) || phoneKey(c.phone).includes(needle.replace(/\D/g, '') || '¬'))
    .sort((a, b) => b.total - a.total);
  return {
    customers: rows.length,
    repeat: rows.filter((c) => c.orders > 1).length,
    inactive: rows.filter((c) => c.orders > 1 && c.days_since > 30).length,
    rows: rows.slice(0, limit),
  };
}

/* ------------------------------ Repartidores ------------------------------ */

/**
 * Liquidación de repartidores de un periodo: por repartidor, cuántos envíos llevó, cuánto se le paga
 * (la suma de los envíos cobrados) y cuánto efectivo traía de los clientes (pedidos en efectivo).
 */
export async function driversReport({ from, to } = {}) {
  const today = todayLocal();
  to = ymdRe.test(to || '') ? to : today;
  from = ymdRe.test(from || '') ? from : to;
  const rows = (await ordersBetween(from, to)).filter((o) => o.status !== 'cancelado' && o.fulfillment === 'delivery');
  const by = new Map();
  for (const o of rows) {
    const k = o.driver || '';
    const d = by.get(k) || { driver: k || 'Sin asignar', assigned: !!k, deliveries: 0, fees: 0, cash_to_collect: 0, orders: [] };
    d.deliveries += 1;
    d.fees += o.delivery_fee || 0;
    if (o.payment_method === 'cash') d.cash_to_collect += o.total || 0;
    d.orders.push({ id: o.id, name: o.customer?.name || '', fee: o.delivery_fee || 0, total: o.total, payment_method: o.payment_method, status: o.status, km: o.location?.distance_km ?? null });
    by.set(k, d);
  }
  const drivers = [...by.values()].map((d) => ({ ...d, fees: r2(d.fees), cash_to_collect: r2(d.cash_to_collect) }))
    .sort((a, b) => (a.assigned === b.assigned ? b.deliveries - a.deliveries : a.assigned ? -1 : 1));
  return { from, to, deliveries: rows.length, fees: r2(rows.reduce((a, o) => a + (o.delivery_fee || 0), 0)), drivers };
}
