import { $, $$, esc, money, setCurrency, api, toast, store, emojiFor, toppingsText } from '/common.js';
import { createMap, searchAddress, placesSuggest, placeLocation, newPlacesSession } from '/map.js';

/* ================================ Constantes ================================ */

const STATUS = {
  nuevo: 'Nuevo', preparando: 'Preparando', listo: 'Listo',
  en_camino: 'En camino', entregado: 'Entregado', cancelado: 'Cancelado',
};
const NEXT = {
  delivery: { nuevo: 'preparando', preparando: 'listo', listo: 'en_camino', en_camino: 'entregado' },
  pickup: { nuevo: 'preparando', preparando: 'listo', listo: 'entregado' },
  dine_in: { nuevo: 'preparando', preparando: 'listo', listo: 'entregado' },
};
const PAY_ICON = { cash: '💵', transfer: '🏦', card: '💳' };
const PAY_LABEL = { cash: 'Efectivo', transfer: 'Transferencia', card: 'Tarjeta en sucursal' };
const NEXT_LABEL = { preparando: '👩‍🍳 Preparar', listo: '✅ Listo', en_camino: '🛵 Enviar', entregado: '📦 Entregado' };
const POLL_MS = 10_000;

let settings = {};
let ME = { role: 'admin' }; // usuario con sesión: { name, role: admin | cajero | cocina }
const ROLE_TABS = { cajero: ['home', 'orders', 'kitchen', 'reports'], cocina: ['kitchen', 'orders'] };
const ROLE_SECTIONS = { cajero: { reports: ['cash', 'customers', 'drivers'] } };
const can = (tabName) => ME.role === 'admin' || (ROLE_TABS[ME.role] || []).includes(tabName);

/** Oculta lo que el rol del empleado no puede usar. */
function applyRole() {
  $$('#tabs button[data-tab]').forEach((b) => b.classList.toggle('hidden', b.dataset.tab !== 'more' && !can(b.dataset.tab)));
  layoutTabs();
  $('#store-open')?.closest('.switch')?.classList.toggle('hidden', ME.role !== 'admin');
  $('#store-open-label')?.classList.toggle('hidden', ME.role !== 'admin');
  $('#top-name').textContent = ME.role === 'admin' && !ME.id ? 'Panel' : `${ME.name} · ${ME.role_label || ME.role}`;
}
let tab = 'orders';
let orderView = store.get('adm_order_view', 'active');
let knownIds = null;
let soundOn = store.get('adm_sound', false);
let audioCtx = null;
let pollTimer = null;
let pendingNew = 0;
const baseTitle = document.title;

const view = $('#view');

/* ================================== API ================================== */

async function A(path, opts) {
  try {
    return await api('/api/admin' + path, opts);
  } catch (e) {
    if (e.status === 401) showLogin();
    throw e;
  }
}

/* ============================ Login / arranque ============================ */

function showLogin() {
  clearInterval(pollTimer);
  pollTimer = null;
  knownIds = null;
  $('#app').classList.add('hidden');
  $('#login').classList.remove('hidden');
  setTimeout(() => $('#pw').focus(), 50);
}

$('#login-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const err = $('#login-error');
  err.classList.add('hidden');
  try {
    await api('/api/admin/login', { method: 'POST', body: { user: $('#login-user').value.trim(), password: $('#pw').value } });
    $('#pw').value = '';
    showApp();
  } catch (ex) {
    err.textContent = ex.message;
    err.classList.remove('hidden');
  }
});

$('#logout').addEventListener('click', async () => {
  await api('/api/admin/logout', { method: 'POST' }).catch(() => {});
  showLogin();
});

async function showApp() {
  $('#login').classList.add('hidden');
  $('#app').classList.remove('hidden');
  await loadSettings();
  ME = await A('/me').catch(() => ({ role: 'admin' }));
  applyRole();
  updateSoundBtn();
  setTab(location.hash.replace('#', '') || (ME.role === 'cocina' ? 'kitchen' : 'home'));
  startPolling();
  refreshInvBadge();
}

let DRIVERS = [];
async function loadSettings() {
  settings = await A('/settings');
  DRIVERS = String(settings.drivers || '').split('\n').map((x) => x.trim()).filter(Boolean);
  setCurrency(settings.locale, settings.currency);
  $('#top-name').textContent = ME.id ? `${ME.name} · ${ME.role_label || ME.role}` : 'Panel';
  $('#store-open').checked = settings.store_open === '1';
  $('#store-open-label').textContent = settings.store_open === '1' ? 'Abierto' : 'Cerrado';
}

$('#store-open').addEventListener('change', async (e) => {
  const open = e.target.checked;
  try {
    settings = await A('/settings', { method: 'PUT', body: { store_open: open ? '1' : '0' } });
    $('#store-open-label').textContent = open ? 'Abierto' : 'Cerrado';
    toast(open ? '🟢 Tienda abierta: ya puedes recibir pedidos' : '🔴 Tienda cerrada: no se aceptan pedidos');
  } catch (ex) {
    e.target.checked = !open;
    toast(ex.message);
  }
});

/* ================================ Pestañas ================================ */

/**
 * 4 pestañas principales; Menú, Inventario y Ajustes se dividen en secciones (barra de abajo del encabezado).
 * La sección elegida se recuerda. Las direcciones viejas (#toppings, #delivery) siguen funcionando.
 */
const SECTIONS = {
  menu: [['products', '🥗 Productos'], ['toppings', '🧩 Toppings y opciones'], ['promos', '🏷️ Promos'], ['coupons', '🎟️ Cupones']],
  reports: [['cash', '💵 Corte de caja'], ['sales', '📈 Ventas'], ['customers', '👥 Clientes'], ['drivers', '🛵 Repartidores']],
  inventory: [['stock', '📦 Existencias'], ['purchases', '🧾 Compras'], ['costs', '💰 Costos y ganancia']],
  settings: [['general', '🏪 Negocio y pagos'], ['delivery', '🛵 Envío y entrega'], ['notify', '🔔 Avisos'], ['staff', '🧑‍🍳 Meseros y acceso'], ['api', '🔌 Integraciones']],
};
const ALIASES = { toppings: ['menu', 'toppings'], delivery: ['settings', 'delivery'] };
const sectionOf = (t) => {
  const allowed = ROLE_SECTIONS[ME.role]?.[t];
  const list = SECTIONS[t]?.filter(([k]) => !allowed || allowed.includes(k));
  if (!list) return null;
  const v = store.get(`adm_sec_${t}`, list[0][0]);
  return list.some(([k]) => k === v) ? v : list[0][0];
};
const setSection = (t, s) => store.set(`adm_sec_${t}`, s);
const renderSettingsSection = () => (sectionOf('settings') === 'delivery' ? renderDelivery() : renderSettings());
const TABS = {
  home: renderHome,
  orders: renderOrders,
  menu: () => ({ toppings: renderToppings, promos: renderPromos, coupons: renderCoupons }[sectionOf('menu')] || renderMenu)(),
  inventory: () => renderInventory(),
  reports: () => ({ sales: renderSalesReport, customers: renderCustomers, drivers: renderDriversReport }[sectionOf('reports')] || renderCash)(),
  kitchen: renderKitchen,
  settings: renderSettingsSection,
};

function drawSubnav() {
  const nav = $('#subnav');
  const list = SECTIONS[tab];
  nav.classList.toggle('hidden', !list);
  if (!list) { nav.innerHTML = ''; return; }
  const cur = sectionOf(tab);
  nav.innerHTML = `<div class="subnav-in">${list.map(([k, l]) => `<button class="chip${k === cur ? ' active' : ''}" data-sec="${k}">${l}</button>`).join('')}</div>`;
  $('.chip.active', nav)?.scrollIntoView({ block: 'nearest', inline: 'center' });
}

function setTab(name, section) {
  if (ALIASES[name]) [name, section] = ALIASES[name];
  const [base, sub] = String(name).split('/');
  name = base;
  section ||= sub;
  if (!TABS[name] || !can(name)) name = can('home') ? 'home' : can('orders') ? 'orders' : 'kitchen';
  if (section && SECTIONS[name]?.some(([k]) => k === section)) setSection(name, section);
  tab = name;
  const sec = sectionOf(name);
  history.replaceState(null, '', `#${name}${sec ? `/${sec}` : ''}`);
  $$('#tabs button').forEach((b) => b.classList.toggle('active', b.dataset.tab === name || (b.dataset.tab === 'more' && moreTabs().includes(name))));
  if (name === 'orders') clearNewAlert();
  drawSubnav();
  view.innerHTML = '<div class="spinner"></div>';
  window.scrollTo(0, 0);
  TABS[name]().catch((e) => {
    if (e.status !== 401) view.innerHTML = `<div class="panel">⚠️ ${esc(e.message)} <button class="btn btn-sm" data-retry>Reintentar</button></div>`;
  });
}
$('#tabs').addEventListener('click', (e) => {
  const b = e.target.closest('button[data-tab]');
  if (b?.dataset.tab === 'more') openMoreSheet();
  else if (b) setTab(b.dataset.tab);
});
$('#subnav').addEventListener('click', (e) => {
  const b = e.target.closest('[data-sec]');
  if (b) setTab(tab, b.dataset.sec);
});
view.addEventListener('click', (e) => { if (e.target.closest('[data-retry]')) setTab(tab); });
window.addEventListener('hashchange', () => {
  const name = location.hash.replace('#', '');
  const cur = `${tab}${sectionOf(tab) ? `/${sectionOf(tab)}` : ''}`;
  if (name !== cur && !$('#app').classList.contains('hidden')) setTab(name);
});

/* ============================ Alertas de pedidos ============================ */

function updateSoundBtn() {
  $('#sound-btn').textContent = soundOn ? '🔔' : '🔕';
  $('#sound-btn').title = soundOn ? 'Sonido activado' : 'Activar sonido de nuevos pedidos';
}

$('#sound-btn').addEventListener('click', async () => {
  soundOn = !soundOn;
  store.set('adm_sound', soundOn);
  updateSoundBtn();
  if (soundOn) {
    ensureAudio();
    beep();
    if ('Notification' in window && Notification.permission === 'default') {
      await Notification.requestPermission().catch(() => {});
    }
    toast('🔔 Te avisaremos con sonido cuando llegue un pedido (deja esta pestaña abierta)');
  }
});

function ensureAudio() {
  try {
    audioCtx ||= new (window.AudioContext || window.webkitAudioContext)();
    if (audioCtx.state === 'suspended') audioCtx.resume();
  } catch { /* sin audio */ }
}
// Los navegadores solo permiten audio después de una interacción
document.addEventListener('pointerdown', () => { if (soundOn) ensureAudio(); }, { once: true });

function beep() {
  if (!audioCtx) return;
  const t0 = audioCtx.currentTime;
  [0, 0.25, 0.5].forEach((d, i) => {
    const o = audioCtx.createOscillator();
    const g = audioCtx.createGain();
    o.type = 'sine';
    o.frequency.value = i === 2 ? 1320 : 880;
    g.gain.setValueAtTime(0.0001, t0 + d);
    g.gain.exponentialRampToValueAtTime(0.4, t0 + d + 0.02);
    g.gain.exponentialRampToValueAtTime(0.0001, t0 + d + 0.22);
    o.connect(g).connect(audioCtx.destination);
    o.start(t0 + d);
    o.stop(t0 + d + 0.25);
  });
}

function newOrderAlert(orders) {
  pendingNew += orders.length;
  document.title = `(${pendingNew}) 🔔 Nuevo pedido · ${baseTitle}`;
  if (soundOn) { ensureAudio(); beep(); }
  navigator.vibrate?.([200, 100, 200]);
  const o = orders[0];
  toast(`🔔 Nuevo pedido #${o.id} · ${o.customer.name} · ${money(o.total)}`, 5000);
  if (soundOn && 'Notification' in window && Notification.permission === 'granted' && document.hidden) {
    try { new Notification(`Nuevo pedido #${o.id}`, { body: `${o.customer.name} · ${money(o.total)}`, tag: `order-${o.id}` }); } catch { /* móvil */ }
  }
}

function clearNewAlert() {
  pendingNew = 0;
  document.title = baseTitle;
}

function updateBadge(active) {
  const n = active.filter((o) => o.status === 'nuevo').length;
  const b = $('#new-badge');
  b.textContent = n;
  b.classList.toggle('hidden', n === 0);
  syncMoreBadge();
}

async function poll() {
  try {
    const { data } = await A('/orders?view=active');
    updateBadge(data);
    const fresh = knownIds ? data.filter((o) => !knownIds.has(o.id) && o.status === 'nuevo') : [];
    knownIds = new Set([...(knownIds || []), ...data.map((o) => o.id)]);
    if (fresh.length) newOrderAlert(fresh);
    if (tab === 'kitchen' && !document.querySelector('.sheet-backdrop')) drawKitchen(data, fresh.map((o) => o.id));
    if (tab === 'home') refreshHomeLive(data);
    if (tab === 'orders' && (fresh.length || orderView === 'active') && !document.querySelector('.sheet-backdrop')) {
      if (orderView === 'active') renderOrderList(data, fresh.map((o) => o.id));
      else if (fresh.length) refreshOrders();
      refreshStats();
    }
  } catch { /* reintenta en el siguiente ciclo */ }
}

function startPolling() {
  clearInterval(pollTimer);
  poll();
  pollTimer = setInterval(poll, POLL_MS);
}
document.addEventListener('visibilitychange', () => {
  if (!document.hidden && pollTimer) { poll(); if (tab === 'orders') clearNewAlert(); }
});

/* ================================= Inicio ================================= */

const TAB_ORDER = ['home', 'orders', 'kitchen', 'menu', 'inventory', 'reports', 'settings'];
const TAB_INFO = { home: ['🏠', 'Inicio'], orders: ['📋', 'Pedidos'], kitchen: ['👩‍🍳', 'Cocina'], menu: ['🥗', 'Menú'], inventory: ['📦', 'Inventario'], reports: ['📊', 'Estadísticas'], settings: ['⚙️', 'Ajustes'] };
/** En el celular la barra de abajo muestra 4 pestañas + "Más" (el resto va en una hoja). */
const moreTabs = () => { const list = TAB_ORDER.filter(can); return list.length > 5 ? list.slice(4) : []; };

function layoutTabs() {
  const more = moreTabs();
  $$('#tabs button[data-tab]').forEach((b) => b.classList.toggle('in-more', more.includes(b.dataset.tab)));
  $('#tabs').classList.toggle('has-more', more.length > 0);
  $$('#tabs .nav-group').forEach((g) => g.classList.toggle('hidden', ME.role !== 'admin'));
  syncMoreBadge();
}
function syncMoreBadge() {
  const n = $$('#tabs button.in-more .badge:not(.hidden)').reduce((a, b) => a + (Number(b.textContent) || 0), 0);
  const el = $('#more-badge');
  if (!el) return;
  el.textContent = n;
  el.classList.toggle('hidden', !n);
}

function openMoreSheet() {
  const badgeOf = (t) => $(`#tabs button[data-tab="${t}"] .badge:not(.hidden)`)?.textContent;
  const sheet = openSheet(`
    <div class="sheet-title"><h2>Más opciones</h2><button class="icon-btn" data-close aria-label="Cerrar">×</button></div>
    <div class="sheet-body">
      <div class="more-list">${moreTabs().map((t) => `
        <button class="more-item${t === tab ? ' active' : ''}" data-go="${t}">
          <span aria-hidden="true">${TAB_INFO[t][0]}</span><b>${TAB_INFO[t][1]}</b>${badgeOf(t) ? `<em class="badge">${esc(badgeOf(t))}</em>` : '<i></i>'}
          <small>${esc((SECTIONS[t] || []).map(([, l]) => l.replace(/^\S+\s/, '')).join(' · '))}</small>
        </button>`).join('')}
      </div>
      <div class="more-extra">
        <button class="btn btn-ghost" data-more-sound>${soundOn ? '🔔 Sonido activado' : '🔕 Activar sonido'}</button>
        <button class="btn btn-ghost" data-more-logout>Cerrar sesión</button>
      </div>
    </div>`);
  $$('[data-go]', sheet).forEach((b) => b.addEventListener('click', () => { closeSheet(); setTab(b.dataset.go); }));
  $('[data-more-sound]', sheet).addEventListener('click', () => { closeSheet(); $('#sound-btn').click(); });
  $('[data-more-logout]', sheet).addEventListener('click', () => { closeSheet(); $('#logout').click(); });
}

const greet = () => { const h = new Date().getHours(); return h < 12 ? 'Buenos días' : h < 19 ? 'Buenas tardes' : 'Buenas noches'; };
const LIVE = [['nuevo', '🆕', 'Nuevos'], ['preparando', '👩‍🍳', 'Preparando'], ['listo', '✅', 'Listos'], ['en_camino', '🛵', 'En camino']];

function homeLiveHtml(active) {
  const count = (s) => active.filter((o) => o.status === s).length;
  const sched = active.filter((o) => o.scheduled_for && Date.parse(o.scheduled_for) > Date.now()).length;
  const unpaid = active.filter((o) => !o.paid).length;
  return `<div class="live-grid">${LIVE.map(([s, i, l]) => `
      <button class="live-tile s-${s}${count(s) ? '' : ' zero'}" data-go-orders="${s}" aria-label="${l}: ${count(s)}">
        <span aria-hidden="true">${i}</span><strong>${count(s)}</strong><small>${l}</small></button>`).join('')}</div>
    <p class="muted small live-foot">${active.length
      ? `${active.length} pedido${active.length === 1 ? '' : 's'} en curso${sched ? ` · ⏰ ${sched} programado${sched === 1 ? '' : 's'}` : ''}${unpaid ? ` · ${unpaid} sin pagar` : ''} · toca un cuadro para verlos`
      : 'Sin pedidos en curso. Los nuevos suenan y aparecen aquí solos.'}</p>`;
}
function refreshHomeLive(active) {
  const el = $('#home-live');
  if (el) el.innerHTML = homeLiveHtml(active);
}

/** Comparación contra el mismo día de la semana pasada, a la misma hora. */
function vsLastWeek(now, before) {
  if (!before) return `<small class="muted">${now ? 'primer registro para comparar' : '&nbsp;'}</small>`;
  const p = Math.round(((now - before) / before) * 100);
  const wd = new Date().toLocaleDateString('es-MX', { weekday: 'long' });
  return `<small class="${p >= 0 ? 'good' : 'warn'}">${p >= 0 ? '▲' : '▼'} ${Math.abs(p)}% vs. el ${wd} pasado</small>`;
}

async function renderHome() {
  const isAdmin = ME.role === 'admin';
  const today = ymdLocal();
  const t0 = new Date(startOfToday());
  const wk = 7 * 86_400_000;
  const [act, sNow, sBefore, sales, inv] = await Promise.allSettled([
    A('/orders?view=active'),
    A(`/summary?from=${encodeURIComponent(t0.toISOString())}`),
    A(`/summary?from=${encodeURIComponent(new Date(t0 - wk).toISOString())}&to=${encodeURIComponent(new Date(Date.now() - wk).toISOString())}`),
    isAdmin ? A(`/reports/sales?from=${shiftYmd(today, -6)}&to=${today}`) : null,
    isAdmin ? A('/inventory') : null,
  ]);
  const val = (r) => (r.status === 'fulfilled' ? r.value : null);
  const active = val(act)?.data || [];
  const s = val(sNow) || {};
  const b = val(sBefore) || {};
  const week = val(sales);
  const invData = val(inv);
  if (val(act)) updateBadge(active);
  const open = settings.store_open === '1';

  const refill = (invData?.items || []).filter((i) => i.active !== false && i.status !== 'ok').sort((x, y) => urgency(x) - urgency(y));
  if (invData) updateInvBadge(refill.length);
  const topMax = Math.max(1, ...(week?.products || []).map((p) => p.total));
  const shortcuts = isAdmin
    ? [['🧾', 'Tomar un pedido', '/mesero/'], ['💵', 'Corte de caja', 'reports/cash'], ['📥', 'Registrar compra', 'inventory/purchases'],
      ['🥗', 'Productos y precios', 'menu/products'], ['🏷️', 'Promos', 'menu/promos'], ['🎟️', 'Cupones', 'menu/coupons']]
    : [['🧾', 'Tomar un pedido', '/mesero/'], ['💵', 'Corte de caja', 'reports/cash'], ['👥', 'Clientes', 'reports/customers'], ['🛵', 'Repartidores', 'reports/drivers']];

  view.innerHTML = `
    <div class="home-hello">
      <h2>${greet()}${ME.id ? `, ${esc(String(ME.name).split(' ')[0])}` : ''} 👋</h2>
      <p class="muted">${esc(prettyDay(today))} · ${open ? '🟢 Recibiendo pedidos' : '🔴 Tienda cerrada: no se aceptan pedidos'}</p>
    </div>
    <div id="push-nudge"></div>
    <h3 class="section-label">Ahora mismo</h3>
    <div id="home-live">${homeLiveHtml(active)}</div>
    <h3 class="section-label">Hoy</h3>
    <div class="stats">
      <div class="stat"><small>Ventas</small><strong>${money(s.total || 0)}</strong>${vsLastWeek(s.total || 0, b.total || 0)}</div>
      <div class="stat"><small>Pedidos</small><strong>${s.orders || 0}</strong>${vsLastWeek(s.orders || 0, b.orders || 0)}</div>
      <div class="stat"><small>Ticket promedio</small><strong>${money(s.average_ticket || 0)}</strong><small class="muted">por pedido</small></div>
      <button class="stat stat-btn" data-go-orders="unpaid" data-view="today"><small>Por cobrar</small><strong>${money(s.unpaid_total || 0)}</strong><small class="muted">${s.unpaid_total ? 'toca para ver cuáles' : 'todo cobrado ✓'}</small></button>
    </div>
    <div class="home-grid">
      ${week ? `
      <div class="panel">
        <div class="panel-head"><h3>Últimos 7 días</h3><button class="link-btn" data-go="reports/sales">Ver estadísticas ›</button></div>
        <p class="home-big">${money(week.total)} <small class="muted">· ${week.orders} pedidos</small></p>
        ${week.change.total == null ? '' : `<small class="${week.change.total >= 0 ? 'good' : 'warn'}">${week.change.total >= 0 ? '▲' : '▼'} ${Math.abs(week.change.total)}% vs. los 7 días anteriores</small>`}
        ${barChart(week.by_day, { label: (d) => WD_SHORT[new Date(`${d.date}T12:00:00`).getDay()], value: (d) => d.total, tip: (d) => `${prettyDay(d.date, { weekday: 'short', day: 'numeric', month: 'short' })}: ${money(d.total)} · ${d.orders} pedido${d.orders === 1 ? '' : 's'}` })}
      </div>
      <div class="panel">
        <div class="panel-head"><h3>Lo más vendido (7 días)</h3></div>
        ${week.products.length ? `<ul class="top-list">${week.products.slice(0, 5).map((p) => `
          <li><span>${esc(p.name)}</span><b>${p.quantity} · ${money(p.total)}</b><span class="meter"><i style="width:${Math.round((p.total / topMax) * 100)}%"></i></span></li>`).join('')}</ul>`
          : '<p class="muted">Aún no hay ventas esta semana.</p>'}
      </div>` : ''}
      ${invData ? `
      <div class="panel">
        <div class="panel-head"><h3>Inventario por rellenar</h3><button class="link-btn" data-go="inventory/stock">Ver inventario ›</button></div>
        ${!invData.items.length ? '<p class="muted">Agrega tus ingredientes en Inventario para saber qué comprar.</p>'
          : refill.length ? `<ul class="top-list inv-mini">${refill.slice(0, 6).map((i) => `
            <li><span>${esc(i.name)}</span><span class="inv-chip s-${i.status}">${INV_STATUS[i.status]}</span></li>`).join('')}</ul>
            ${refill.length > 6 ? `<p class="muted small">y ${refill.length - 6} más</p>` : ''}`
          : '<p>✅ Todo en orden: no falta nada.</p>'}
      </div>` : ''}
      <div class="panel">
        <div class="panel-head"><h3>Atajos</h3></div>
        <div class="shortcuts">${shortcuts.map(([i, l, go]) => (go.startsWith('/')
          ? `<a class="shortcut" href="${go}" target="_blank" rel="noopener"><span aria-hidden="true">${i}</span>${l}</a>`
          : `<button class="shortcut" data-go="${go}"><span aria-hidden="true">${i}</span>${l}</button>`)).join('')}
          ${isAdmin ? '<button class="shortcut" data-copy-menu><span aria-hidden="true">🔗</span>Copiar link del menú</button>' : ''}
        </div>
      </div>
    </div>`;
  $('[data-copy-menu]', view)?.addEventListener('click', async () => {
    try { await navigator.clipboard.writeText(location.origin + '/'); toast('✓ Link del menú copiado'); } catch { toast(location.origin + '/'); }
  });
  pushNudge($('#push-nudge', view));
}

// Botones que llevan a otra pestaña (Inicio, hoja "Más") o a Pedidos ya filtrado por estado
view.addEventListener('click', (e) => {
  const o = e.target.closest('[data-go-orders]');
  if (o) {
    orderView = o.dataset.view || 'active';
    store.set('adm_order_view', orderView);
    orderStatus = o.dataset.goOrders;
    setTab('orders');
    return;
  }
  const g = e.target.closest('[data-go]');
  if (g && tab === 'home') setTab(g.dataset.go);
});

/* ================================= Pedidos ================================= */

const startOfToday = () => { const d = new Date(); d.setHours(0, 0, 0, 0); return d.toISOString(); };

function timeAgo(iso) {
  const s = Math.floor((Date.now() - new Date(iso)) / 1000);
  if (s < 60) return 'hace un momento';
  if (s < 3600) return `hace ${Math.floor(s / 60)} min`;
  const d = new Date(iso);
  const sameDay = d.toDateString() === new Date().toDateString();
  return sameDay ? d.toLocaleTimeString('es-MX', { hour: '2-digit', minute: '2-digit' })
    : d.toLocaleString('es-MX', { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' });
}

async function renderOrders() {
  view.innerHTML = `
    <div id="push-nudge"></div>
    <div class="view-head">
      <h2>Pedidos</h2>
      <div class="filters">
        ${[['active', 'Activos'], ['today', 'Hoy'], ['history', 'Historial']].map(([k, l]) =>
          `<button class="chip${orderView === k ? ' active' : ''}" data-view="${k}">${l}</button>`).join('')}
      </div>
    </div>
    <div class="order-tools">
      <input class="input" type="search" id="order-q" placeholder="🔍 Buscar por nombre, teléfono, dirección o # de pedido" value="${esc(orderQuery)}" autocomplete="off">
      <div class="filters" id="status-filter" role="group" aria-label="Filtrar por estado"></div>
    </div>
    <div id="order-list"><div class="spinner"></div></div>`;
  $('#order-q', view).addEventListener('input', (e) => { orderQuery = e.target.value; renderOrderList(lastOrders); });
  $('#status-filter', view).addEventListener('click', (e) => {
    const c = e.target.closest('[data-st]');
    if (!c) return;
    orderStatus = c.dataset.st;
    renderOrderList(lastOrders);
  });
  $$('[data-view]', view).forEach((b) => b.addEventListener('click', () => {
    orderView = b.dataset.view;
    store.set('adm_order_view', orderView);
    $$('[data-view]', view).forEach((x) => x.classList.toggle('active', x === b));
    refreshOrders();
  }));
  await refreshOrders();
  pushNudge($('#push-nudge', view));
}

async function refreshStats() {
  const el = $('#stats');
  if (!el) return;
  const s = await A(`/summary?from=${encodeURIComponent(startOfToday())}`);
  el.innerHTML = `
    <div class="stat"><small>Pedidos hoy</small><strong>${s.orders}</strong></div>
    <div class="stat"><small>Ventas hoy</small><strong>${money(s.total)}</strong></div>
    <div class="stat"><small>Por cobrar</small><strong>${money(s.unpaid_total)}</strong></div>
    <div class="stat"><small>Ticket promedio</small><strong>${money(s.average_ticket)}</strong></div>`;
}

async function refreshOrders() {
  const q = orderView === 'active' ? 'view=active'
    : orderView === 'today' ? `from=${encodeURIComponent(startOfToday())}` : 'limit=200';
  const { data } = await A(`/orders?${q}`);
  renderOrderList(data);
}

let orderStatus = 'all';
let orderQuery = '';
let lastOrders = [];
const ORDER_FILTERS = [['all', 'Todos'], ['nuevo', 'Nuevos'], ['preparando', 'Preparando'], ['listo', 'Listos'], ['en_camino', 'En camino'],
  ['entregado', 'Entregados'], ['cancelado', 'Cancelados'], ['unpaid', 'Sin pagar']];
const matchStatus = (o, k) => k === 'all' || (k === 'unpaid' ? !o.paid && o.status !== 'cancelado' : o.status === k);

function drawStatusFilter(orders) {
  const el = $('#status-filter');
  if (!el) return;
  el.innerHTML = ORDER_FILTERS.map(([k, l]) => {
    const n = orders.filter((o) => matchStatus(o, k)).length;
    if (k !== 'all' && !n && orderStatus !== k) return '';
    return `<button class="chip${orderStatus === k ? ' active' : ''}" data-st="${k}">${l} <b>${n}</b></button>`;
  }).join('');
}

function renderOrderList(orders, flashIds = []) {
  const el = $('#order-list');
  if (!el) return;
  lastOrders = orders;
  drawStatusFilter(orders);
  const q = fold(orderQuery.trim().replace(/^#/, ''));
  const shown = orders.filter((o) => matchStatus(o, orderStatus)
    && (!q || fold(`${o.id} ${o.customer?.name} ${o.customer?.phone} ${o.address || ''} ${o.table ? `mesa ${o.table}` : ''}`).includes(q)));
  if (orders.length && !shown.length) {
    el.innerHTML = `<div class="panel empty"><div class="big">🔍</div><p>Ningún pedido coincide con el filtro.</p>
      <button class="btn btn-ghost btn-sm" data-clear-filter>Quitar filtros</button></div>`;
    $('[data-clear-filter]', el).addEventListener('click', () => { orderStatus = 'all'; orderQuery = ''; const i = $('#order-q'); if (i) i.value = ''; renderOrderList(lastOrders); });
    return;
  }
  orders = shown;
  if (!orders.length) {
    el.innerHTML = `<div class="panel empty"><div class="big">${orderView === 'active' ? '😌' : '📭'}</div>
      <p>${orderView === 'active' ? 'No hay pedidos activos. Los nuevos aparecerán aquí automáticamente.' : 'No hay pedidos en este periodo.'}</p></div>`;
    return;
  }
  el.innerHTML = `<div class="orders">${orders.map((o) => orderCard(o, flashIds.includes(o.id))).join('')}</div>`;
}

/** "hoy 7:30 p.m." para pedidos programados (hora de Los Mochis). */
function schedText(iso) {
  const d = new Date(iso);
  const day = (x) => x.toLocaleDateString('en-CA', { timeZone: 'America/Mazatlan' });
  const diff = Math.round((Date.parse(day(d)) - Date.parse(day(new Date()))) / 86_400_000);
  const time = d.toLocaleTimeString('es-MX', { hour: 'numeric', minute: '2-digit', timeZone: 'America/Mazatlan' });
  return `${diff === 0 ? 'hoy' : diff === 1 ? 'mañana' : d.toLocaleDateString('es-MX', { weekday: 'long', day: 'numeric', timeZone: 'America/Mazatlan' })} a las ${time}`;
}

function orderCard(o, flash) {
  const next = NEXT[o.fulfillment]?.[o.status];
  const phone = o.customer.phone.replace(/[^\d+]/g, '');
  const waPhone = phone.replace(/\D/g, '');
  return `
  <article class="order s-${o.status}${flash ? ' flash' : ''}" data-id="${o.id}">
    <div class="order-head">
      <h3>#${o.id}</h3>
      <button class="link-date muted small" data-action="date" title="Cambiar fecha del pedido">${timeAgo(o.created_at)} ✏️</button>
      <span class="status-badge s-${o.status}">${STATUS[o.status]}</span>
    </div>
    <div class="order-body">
      ${o.scheduled_for ? `<div class="sched-banner">⏰ Programado: <strong>${esc(schedText(o.scheduled_for))}</strong></div>` : ''}
      ${o.source === 'mesero' ? `<div class="row"><span>🧑‍🍳</span><div class="muted small">Lo tomó <strong>${esc(o.taken_by || 'mesero')}</strong></div></div>` : ''}
      <div class="row"><span>👤</span><div><strong>${esc(o.customer.name)}</strong>
        ${phone ? `<span class="contact-links"><a href="tel:${esc(phone)}">📞 ${esc(o.customer.phone)}</a>
        <a href="https://wa.me/${esc(waPhone.length === 10 ? '52' + waPhone : waPhone)}" target="_blank" rel="noopener">WhatsApp</a></span>` : ''}</div></div>
      ${o.fulfillment === 'delivery'
        ? `<div class="row"><span>🛵</span><div>${esc(o.address)}${o.zone ? ` <span class="muted">(${esc(o.zone.name)})</span>` : ''}${o.location ? ` <span class="muted">· ${o.location.distance_km} km</span>` : ''}
            ${o.address_ref ? `<div class="muted small">${esc(o.address_ref)}</div>` : ''}
            <a class="small" href="https://www.google.com/maps/search/?api=1&query=${o.location ? `${o.location.lat},${o.location.lng}` : encodeURIComponent(o.address)}" target="_blank" rel="noopener">${o.location ? '📍 Ver ubicación en el mapa' : 'Ver en mapa'}</a></div></div>`
        : o.fulfillment === 'dine_in'
          ? `<div class="row"><span>🍽️</span><div><strong>Comer aquí${o.table ? ` · Mesa ${esc(o.table)}` : ' · en el local'}</strong></div></div>`
          : `<div class="row"><span>🏪</span><div><strong>${o.source === 'mesero' ? 'Para llevar' : 'Recoge en tienda'}</strong></div></div>`}
      <div class="order-items">
        ${o.items.map((i) => `
          <div class="it"><strong>${i.quantity}×</strong> ${esc(i.name)} <span class="muted" style="float:right">${money(i.line_total)}</span></div>
          ${i.toppings.length ? `<div class="extra">+ ${toppingsText(i.toppings)}</div>` : ''}
          ${i.note ? `<div class="note">📝 ${esc(i.note)}</div>` : ''}`).join('')}
      </div>
      ${o.notes ? `<div class="row"><span>💬</span><div style="color:#b35c00;font-weight:600">${esc(o.notes)}</div></div>` : ''}
      <div class="row muted small"><span></span><div>Subtotal ${money(o.subtotal)}${o.fulfillment === 'delivery' ? ` · Envío ${money(o.delivery_fee)}` : ''}${o.discount ? ` · Descuento −${money(o.discount)}${o.coupon ? ` (${esc(o.coupon.code)})` : ''}` : ''}${o.edited_at ? ' · ✏️ editado' : ''}</div>
      ${o.loyalty_reward ? `<div class="row"><span>🎁</span><div class="small"><strong>Tarjeta de lealtad completa:</strong> ${esc(o.loyalty_reward)}</div></div>` : ''}</div>
      <div class="order-total"><span>Total</span><span>${money(o.total)}</span></div>
      <div class="row" style="align-items:center;margin-top:6px">
        <span>${PAY_ICON[o.payment_method] || '💰'}</span>
        <div style="flex:1">${PAY_LABEL[o.payment_method] || esc(o.payment_method)}
          ${o.cash_amount ? `<div class="muted small">Paga con ${money(o.cash_amount)} · <strong>cambio ${money(o.change_due)}</strong></div>` : ''}
          ${o.receipt_url ? `<div><a class="small receipt-link" href="${esc(o.receipt_url)}" target="_blank" rel="noopener">🧾 Ver comprobante</a></div>` : ''}</div>
        <button class="paid-chip ${o.paid ? 'yes' : 'no'}" data-action="paid" title="Cambiar estado de pago">${o.paid ? '✓ Pagado' : 'Sin pagar'}</button>
      </div>
    </div>
    ${o.fulfillment === 'delivery' && DRIVERS.length ? `
    <div class="order-driver">
      <span class="muted small">🛵 Repartidor:</span>
      <select class="input input-sm" data-action="driver" aria-label="Repartidor">
        <option value="">— Sin asignar —</option>
        ${[...new Set([...DRIVERS, ...(o.driver ? [o.driver] : [])])].map((d) => `<option ${d === o.driver ? 'selected' : ''}>${esc(d)}</option>`).join('')}
      </select>
    </div>` : ''}
    ${o.fulfillment === 'delivery' && o.driver_text ? `
    <div class="order-driver">
      <span class="muted small">Grupo de repartidores:</span>
      <button class="btn btn-light btn-sm" data-action="driver-copy" data-text="${esc(o.driver_text)}">📋 Copiar</button>
      <a class="btn btn-light btn-sm" href="https://wa.me/?text=${encodeURIComponent(o.driver_text)}" target="_blank" rel="noopener">📤 Enviar por WhatsApp</a>
    </div>` : ''}
    <div class="order-foot">
      <button class="btn btn-ghost btn-sm" data-action="edit" title="Corregir cliente, entrega, pago, envío o notas">✏️ Editar</button>
      <button class="btn btn-ghost btn-sm" data-action="items" title="Agregar, quitar o cambiar cantidades de productos">🧾 Productos</button>
      <button class="btn btn-ghost btn-sm" data-action="print" title="Imprimir ticket">🖨️</button>
      ${next ? `<button class="btn btn-sm" data-action="next" data-status="${next}">${NEXT_LABEL[next]}</button>` : ''}
      <select data-action="status" aria-label="Cambiar estado">
        ${Object.entries(STATUS).filter(([k]) => o.fulfillment === 'delivery' || k !== 'en_camino')
          .map(([k, l]) => `<option value="${k}" ${k === o.status ? 'selected' : ''}>${l}</option>`).join('')}
      </select>
    </div>
  </article>`;
}

/** 'YYYY-MM-DDTHH:mm' en hora local (para <input type="datetime-local">). */
const toLocalInput = (iso) => {
  const d = new Date(iso);
  d.setMinutes(d.getMinutes() - d.getTimezoneOffset());
  return d.toISOString().slice(0, 16);
};

/** Cambiar la fecha de un pedido (ej. uno pasado que se capturó hoy). */
async function editOrderDate(id) {
  const o = await A(`/orders/${id}`);
  openForm({
    title: `Fecha del pedido #${id}`,
    fields: [{ name: 'created_at', label: 'Fecha y hora del pedido', type: 'datetime-local',
      hint: 'Úsalo para pedidos pasados que capturaste después: se cuentan en las ventas de ese día.' }],
    values: { created_at: toLocalInput(o.created_at) },
    onSubmit: async (v) => {
      if (!v.created_at) throw new Error('Elige la fecha y hora');
      await patchOrder(id, { created_at: new Date(v.created_at).toISOString() });
      toast(`Pedido #${id}: fecha actualizada`);
      refreshOrders();
    },
  });
}

/** Tarifa según "km máximos = costo" (Envío → Tarifas) para sugerir el envío al editar. */
function tierFee(km) {
  const tiers = String(settings?.delivery_tiers || '').split(/\r?\n/)
    .map((l) => l.match(/^\s*(\d+(?:[.,]\d+)?)\s*(?:km)?\s*[=:→-]+\s*\$?\s*(\d+(?:[.,]\d+)?)\s*$/i)).filter(Boolean)
    .map((m) => ({ km: Number(m[1].replace(',', '.')), fee: Number(m[2].replace(',', '.')) })).sort((a, b) => a.km - b.km);
  return tiers.find((t) => km <= t.km)?.fee ?? null;
}

/** Corregir todo lo del pedido: cliente, entrega, pago, envío, notas y fecha (los productos no cambian). */
async function editOrderAll(id) {
  const [o] = await Promise.all([A(`/orders/${id}`), loadSettings().catch(() => {})]);
  const km = o.location?.distance_km;
  const sug = km != null ? tierFee(km) : null;
  const fields = [
    { name: 'customer_name', label: 'Nombre del cliente' },
    { name: 'customer_phone', label: 'Teléfono', type: 'tel' },
    { name: 'fulfillment', label: 'Entrega', type: 'select', options: [
      { value: 'delivery', label: '🛵 A domicilio' }, { value: 'pickup', label: '🏪 Para llevar / recoge' }, { value: 'dine_in', label: '🍽️ Comer aquí' }] },
    { name: 'address', label: 'Dirección', type: 'textarea', rows: 2, only: 'delivery' },
    { name: 'address_ref', label: 'Referencias', only: 'delivery' },
    { name: 'delivery_fee', label: 'Costo de envío', type: 'number', only: 'delivery',
      hint: km != null ? `El cliente marcó a ${km} km${sug != null ? ` → con tus tarifas: ${money(sug)}` : ''}.` : '' },
    { name: 'table', label: 'Mesa', only: 'dine_in' },
    { name: 'payment_method', label: 'Método de pago', type: 'select', options: Object.entries(PAY_LABEL).map(([value, l]) => ({ value, label: `${PAY_ICON[value]} ${l}` })) },
    { name: 'cash_amount', label: 'Paga con (efectivo, opcional)', type: 'number', onlyPay: 'cash', hint: 'Para calcular el cambio. Vacío = paga exacto.' },
    { name: 'paid', label: 'Ya está pagado', type: 'checkbox' },
    { name: 'notes', label: 'Notas del pedido', type: 'textarea', rows: 2 },
    { name: 'created_at', label: 'Fecha y hora del pedido', type: 'datetime-local' },
  ];
  openForm({
    title: `Editar pedido #${id}`,
    fields,
    values: {
      customer_name: o.customer.name, customer_phone: o.customer.phone, fulfillment: o.fulfillment,
      address: o.address || '', address_ref: o.address_ref || '', delivery_fee: o.delivery_fee ?? 0, table: o.table || '',
      payment_method: o.payment_method, cash_amount: o.cash_amount ?? '', paid: o.paid, notes: o.notes || '',
      created_at: toLocalInput(o.created_at),
    },
    submitLabel: 'Guardar cambios',
    onSubmit: async (v) => {
      const body = { ...v, created_at: v.created_at ? new Date(v.created_at).toISOString() : undefined };
      if (body.fulfillment !== 'delivery') { delete body.address; delete body.address_ref; delete body.delivery_fee; }
      if (body.fulfillment !== 'dine_in') delete body.table;
      if (body.payment_method !== 'cash') delete body.cash_amount;
      const saved = await A(`/orders/${id}`, { method: 'PUT', body });
      const card = $(`.order[data-id="${id}"]`);
      if (card) card.outerHTML = orderCard(saved);
      toast(`Pedido #${id} actualizado · total ${money(saved.total)}`);
      refreshStats();
    },
  });
  // Mostrar solo lo que aplica según la entrega y el pago
  const form = $$('.sheet form').pop();
  if (!form?.elements.fulfillment) return;
  const fieldOf = (name) => form.elements[name]?.closest('.field');
  const sync = () => {
    const ful = form.elements.fulfillment.value, pay = form.elements.payment_method.value;
    for (const f of fields) {
      const hide = (f.only && f.only !== ful) || (f.onlyPay && f.onlyPay !== pay);
      fieldOf(f.name)?.classList.toggle('hidden', !!hide);
    }
  };
  form.addEventListener('change', sync);
  sync();
}

async function patchOrder(id, body) {
  const o = await A(`/orders/${id}`, { method: 'PATCH', body });
  const card = $(`.order[data-id="${id}"]`);
  const leaving = orderView === 'active' && ['entregado', 'cancelado'].includes(o.status);
  if (card) {
    if (leaving) card.remove();
    else card.outerHTML = orderCard(o);
  }
  if (orderView === 'active' && !$('.order')) renderOrderList([]);
  refreshStats();
  poll();
  return o;
}

view.addEventListener('click', async (e) => {
  const btn = e.target.closest('[data-action]');
  if (!btn || btn.tagName === 'SELECT') return;
  if (btn.dataset.action === 'driver-copy') {
    copy(btn.dataset.text, '📋 Copiado: pégalo en el grupo de repartidores');
    return;
  }
  const id = btn.closest('.order')?.dataset.id;
  if (!id) return;
  if (btn.dataset.action === 'date') return editOrderDate(id);
  if (btn.dataset.action === 'edit') return editOrderAll(id).catch((ex) => toast(ex.message));
  if (btn.dataset.action === 'items') return editOrderItems(id).catch((ex) => toast(ex.message));
  if (btn.dataset.action === 'print') return A(`/orders/${id}`).then(printTicket).catch((ex) => toast(ex.message));
  btn.disabled = true;
  try {
    if (btn.dataset.action === 'next') {
      await patchOrder(id, { status: btn.dataset.status });
      toast(`Pedido #${id}: ${STATUS[btn.dataset.status]}`);
    } else if (btn.dataset.action === 'paid') {
      const paid = !btn.classList.contains('yes');
      await patchOrder(id, { paid });
    }
  } catch (ex) {
    toast(ex.message);
    btn.disabled = false;
  }
});

view.addEventListener('change', async (e) => {
  const drv = e.target.closest('select[data-action="driver"]');
  if (drv) {
    const id = drv.closest('.order').dataset.id;
    try {
      await A(`/orders/${id}`, { method: 'PUT', body: { driver: drv.value } });
      toast(drv.value ? `🛵 Pedido #${id}: lo lleva ${drv.value}` : `Pedido #${id}: sin repartidor`);
    } catch (ex) { toast(ex.message); }
    return;
  }
  const sel = e.target.closest('select[data-action="status"]');
  if (!sel) return;
  const id = sel.closest('.order').dataset.id;
  if (sel.value === 'cancelado' && !confirm(`¿Cancelar el pedido #${id}?`)) { refreshOrders(); return; }
  try {
    await patchOrder(id, { status: sel.value });
    toast(`Pedido #${id}: ${STATUS[sel.value]}`);
  } catch (ex) { toast(ex.message); }
});

/* ======================= Hoja modal y formularios genéricos ======================= */

function openSheet(html) {
  closeSheet();
  const root = $('#sheet-root');
  root.innerHTML = `<div class="sheet-backdrop" role="dialog" aria-modal="true"><div class="sheet">${html}</div></div>`;
  document.body.style.overflow = 'hidden';
  const bd = root.firstElementChild;
  bd.addEventListener('click', (e) => { if (e.target === bd) closeSheet(); });
  $$('[data-close]', root).forEach((b) => b.addEventListener('click', closeSheet));
  return bd.firstElementChild;
}
function closeSheet() {
  $('#sheet-root').innerHTML = '';
  document.body.style.overflow = '';
}
document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeSheet(); });

/**
 * Campos: { name, label, type: text|number|textarea|select|checkbox|checks|image|password|url, options, hint, placeholder, step }
 */
function fieldHtml(f, value) {
  const id = `f-${f.name}`;
  const hint = f.hint ? `<div class="hint">${f.hint}</div>` : '';
  const ph = f.placeholder ? ` placeholder="${esc(f.placeholder)}"` : '';
  switch (f.type) {
    case 'hidden':
      return `<input type="hidden" name="${f.name}" value="${esc(value ?? '')}">`;
    case 'checkbox':
      return `<label class="check-field"><input type="checkbox" name="${f.name}" ${value === true || value === '1' || value === 1 ? 'checked' : ''}> <span>${esc(f.label)}</span></label>${hint}`;
    case 'textarea':
      return `<div class="field"><label for="${id}">${esc(f.label)}</label><textarea class="input" id="${id}" name="${f.name}" rows="${f.rows || 3}"${ph}>${esc(value ?? '')}</textarea>${hint}</div>`;
    case 'select':
      return `<div class="field"><label for="${id}">${esc(f.label)}</label><select class="input" id="${id}" name="${f.name}">
        ${f.options.map((o) => `<option value="${esc(o.value)}" ${String(o.value) === String(value ?? '') ? 'selected' : ''}>${esc(o.label)}</option>`).join('')}
      </select>${hint}</div>`;
    case 'checks':
      return `<div class="field"><span class="label">${esc(f.label)}</span>${hint}<div class="check-list" data-checks="${f.name}">
        ${f.options.length ? f.options.map((o) => `<label><input type="checkbox" value="${esc(o.value)}" ${(value || []).map(String).includes(String(o.value)) ? 'checked' : ''}> ${esc(o.label)}</label>`).join('')
          : '<span class="muted small">No hay opciones todavía.</span>'}
      </div></div>`;
    case 'image':
      return `<div class="field"><span class="label">${esc(f.label)}</span><div class="img-field">
        ${value ? `<img class="preview" src="${esc(value)}" alt="">` : '<div class="preview">📷</div>'}
        <div style="flex:1">
          <input type="hidden" name="${f.name}" value="${esc(value || '')}">
          <label class="btn btn-light btn-sm" style="cursor:pointer">Subir foto<input type="file" accept="image/*" data-upload hidden></label>
          <button type="button" class="btn btn-ghost btn-sm${value ? '' : ' hidden'}" data-clear-img>Quitar</button>
          <div class="hint">JPG, PNG o WEBP · se ajusta sola al subirla</div>
        </div></div></div>`;
    default:
      return `<div class="field"><label for="${id}">${esc(f.label)}</label><input class="input" id="${id}" name="${f.name}" type="${f.type || 'text'}"
        ${f.type === 'number' ? `inputmode="decimal" step="${f.step || 'any'}" min="0"` : ''} value="${esc(value ?? '')}"${ph} ${f.type === 'password' ? 'autocomplete="new-password"' : ''}>${hint}</div>`;
  }
}

function collect(form, fields, { checkboxAs = 'bool' } = {}) {
  const out = {};
  for (const f of fields) {
    if (f.type === 'checks') {
      out[f.name] = $$(`[data-checks="${f.name}"] input:checked`, form).map((i) => (f.strings ? i.value : Number(i.value)));
    } else if (f.type === 'checkbox') {
      const c = form.elements[f.name].checked;
      out[f.name] = checkboxAs === 'flag' ? (c ? '1' : '0') : c;
    } else if (f.type === 'note') {
      continue;
    } else {
      out[f.name] = form.elements[f.name].value;
    }
  }
  return out;
}

/**
 * Reduce la foto en el navegador (máx. 1600 px, WebP/JPEG) antes de subirla:
 * sube más rápido desde el celular y respeta el límite de tamaño de AWS Lambda.
 */
async function shrinkImage(file, maxSide = 1600) {
  if (file.type === 'image/gif' || !/^image\//.test(file.type)) return file;
  try {
    const bmp = await createImageBitmap(file);
    const scale = Math.min(1, maxSide / Math.max(bmp.width, bmp.height));
    if (scale === 1 && file.size < 700 * 1024) return file;
    const canvas = document.createElement('canvas');
    canvas.width = Math.round(bmp.width * scale);
    canvas.height = Math.round(bmp.height * scale);
    canvas.getContext('2d').drawImage(bmp, 0, 0, canvas.width, canvas.height);
    const toBlob = (type) => new Promise((res) => canvas.toBlob(res, type, 0.85));
    let blob = await toBlob('image/webp');
    if (!blob || blob.type !== 'image/webp') blob = await toBlob('image/jpeg');
    return blob && blob.size < file.size ? new File([blob], 'foto' + (blob.type === 'image/webp' ? '.webp' : '.jpg'), { type: blob.type }) : file;
  } catch {
    return file;
  }
}

function wireImageFields(root) {
  $$('[data-upload]', root).forEach((input) => input.addEventListener('change', async () => {
    const original = input.files[0];
    if (!original) return;
    const box = input.closest('.img-field');
    box.querySelector('.hint').textContent = 'Preparando foto…';
    const file = await shrinkImage(original);
    if (file.size > 4 * 1024 * 1024) {
      box.querySelector('.hint').textContent = '⚠️ La foto es demasiado grande (máx. 4 MB)';
      input.value = '';
      return;
    }
    const fd = new FormData();
    fd.append('image', file);
    box.querySelector('.hint').textContent = 'Subiendo…';
    try {
      const { url } = await A('/upload', { method: 'POST', body: fd });
      box.querySelector('input[type=hidden]').value = url;
      box.querySelector('.preview').outerHTML = `<img class="preview" src="${esc(url)}" alt="">`;
      box.querySelector('[data-clear-img]').classList.remove('hidden');
      box.querySelector('.hint').textContent = '✓ Foto lista';
    } catch (e) {
      box.querySelector('.hint').textContent = `⚠️ ${e.message}`;
    }
    input.value = '';
  }));
  $$('[data-clear-img]', root).forEach((b) => b.addEventListener('click', () => {
    const box = b.closest('.img-field');
    box.querySelector('input[type=hidden]').value = '';
    box.querySelector('.preview').outerHTML = '<div class="preview">📷</div>';
    b.classList.add('hidden');
  }));
}

function openForm({ title, fields, values = {}, submitLabel = 'Guardar', onSubmit, onDelete, deleteConfirm }) {
  const sheet = openSheet(`
    <div class="sheet-title"><h2>${esc(title)}</h2><button class="icon-btn" data-close aria-label="Cerrar">×</button></div>
    <form class="sheet-body" novalidate>
      ${fields.map((f) => fieldHtml(f, values[f.name])).join('')}
      <div class="error-msg hidden" data-error role="alert"></div>
    </form>
    <div class="sheet-foot">
      ${onDelete ? '<button class="btn btn-danger" data-delete>Eliminar</button>' : ''}
      <button class="btn btn-lg" style="flex:1" data-save>${esc(submitLabel)}</button>
    </div>`);
  const form = $('form', sheet);
  wireImageFields(sheet);
  setTimeout(() => form.querySelector('input:not([type=hidden]):not([type=checkbox]):not([type=file]), textarea')?.focus(), 60);

  const error = (m) => { const b = $('[data-error]', sheet); b.textContent = m; b.classList.remove('hidden'); };
  const save = async () => {
    const btn = $('[data-save]', sheet);
    btn.disabled = true;
    try {
      await onSubmit(collect(form, fields));
      closeSheet();
    } catch (e) {
      error(e.message);
      btn.disabled = false;
    }
  };
  $('[data-save]', sheet).addEventListener('click', save);
  form.addEventListener('submit', (e) => { e.preventDefault(); save(); });
  $('[data-delete]', sheet)?.addEventListener('click', async () => {
    if (!confirm(deleteConfirm || '¿Seguro que quieres eliminarlo? No se puede deshacer.')) return;
    try {
      await onDelete();
      closeSheet();
    } catch (e) { error(e.message); }
  });
}

const hoursObj = () => { try { return JSON.parse(settings.open_hours || '{}'); } catch { return {}; } };

/** Panel de ajustes en línea (se guardan en /settings). */
function settingsPanel({ id, title, desc = '', fields, extra = '', two = false }) {
  return `
  <form class="panel" data-settings="${id}" novalidate>
    <h3>${esc(title)}</h3>
    ${desc ? `<p class="muted">${desc}</p>` : ''}
    <div class="form-grid${two ? ' two' : ''}">${fields.map((f) => fieldHtml(f, settings[f.name])).join('')}</div>
    ${extra}
    <div style="display:flex;justify-content:flex-end;margin-top:16px"><button class="btn">Guardar</button></div>
  </form>`;
}

function wireSettings(defs) {
  for (const def of defs) {
    const form = $(`[data-settings="${def.id}"]`);
    if (!form) continue;
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      const btn = $('button:not([type=button])', form);
      btn.disabled = true;
      try {
        def.beforeSave?.(form);
        settings = await A('/settings', { method: 'PUT', body: collect(form, def.fields, { checkboxAs: 'flag' }) });
        setCurrency(settings.locale, settings.currency);
        $('#top-name').textContent = ME.id ? `${ME.name} · ${ME.role_label || ME.role}` : 'Panel';
        toast('✓ Cambios guardados');
      } catch (ex) { toast(ex.message, 4000); }
      btn.disabled = false;
    });
  }
}

const copy = async (text, msg = 'Copiado') => {
  try { await navigator.clipboard.writeText(text); toast(msg); } catch { prompt('Copia este texto:', text); }
};

/* ================================== Menú ================================== */

async function renderMenu() {
  const [cats, products, groups] = await Promise.all([A('/categories'), A('/products'), A('/topping-groups')]);
  const catName = (id) => cats.find((c) => c.id === id)?.name;
  const groupOptions = groups.map((g) => ({ value: g.id, label: `${g.name} (${g.toppings.length} opciones)` }));

  const productFields = () => [
    { name: 'name', label: 'Nombre', placeholder: 'Ej. Bowl Grande' },
    { name: 'description', label: 'Descripción', type: 'textarea', rows: 2, placeholder: 'Ingredientes, porción…' },
    { name: 'price', label: 'Precio', type: 'number', step: '0.5' },
    { name: 'category_id', label: 'Categoría', type: 'select', options: [{ value: '', label: '— Sin categoría —' }, ...cats.map((c) => ({ value: c.id, label: c.name }))] },
    { name: 'image', label: 'Foto', type: 'image' },
    { name: 'topping_group_ids', label: 'Toppings / opciones', type: 'checks', options: groupOptions,
      hint: 'Elige qué grupos de opciones puede personalizar el cliente. Los grupos se crean en Menú → 🧩 Toppings y opciones.' },
    { name: 'included_count', label: 'Opciones incluidas en el precio', type: 'number', step: '1',
      hint: 'Ej. 2 = "incluye 2 toppings, spreads o frutas". 0 = todas se cobran.' },
    { name: 'included_value', label: 'Valor cubierto por cada opción incluida', type: 'number', step: '0.5',
      hint: 'Ej. 10 = cubre opciones de $10; si eligen una de $15 se cobra la diferencia ($5).' },
    { name: 'combo_count', label: 'Combo: ¿cuántas piezas arma el cliente?', type: 'number', step: '1',
      hint: 'Ej. 2 para "2 mini bowls": el cliente elige sabor y toppings de cada uno por separado. Deja 0 si es un producto normal. Las opciones incluidas cuentan por cada pieza.' },
    { name: 'combo_label', label: 'Nombre de cada pieza del combo', placeholder: 'Ej. Mini bowl', hint: 'Se ve como "Mini bowl 1", "Mini bowl 2".' },
    { name: 'tags', label: 'Etiquetas (se ven en la tarjeta del producto)', type: 'checks', strings: true, options: [
      { value: 'vegano', label: '🌱 Vegano' }, { value: 'sin_gluten', label: '🌾 Sin gluten' }, { value: 'sin_azucar', label: '🍯 Sin azúcar añadida' },
      { value: 'proteina', label: '💪 Alto en proteína' }, { value: 'nuevo', label: '✨ Nuevo' }] },
    { name: 'allow_notes', label: 'Permitir notas del cliente (ej. "sin plátano")', type: 'checkbox' },
    { name: 'featured', label: 'Marcar como favorito ⭐', type: 'checkbox' },
    { name: 'active', label: 'Disponible (visible en el menú)', type: 'checkbox' },
    { name: 'sort', label: 'Orden', type: 'number', step: '1', hint: 'Los números menores aparecen primero.' },
  ];

  const editProduct = (p) => openForm({
    title: p ? 'Editar producto' : 'Nuevo producto',
    fields: productFields(),
    values: p || { active: true, allow_notes: true, sort: products.length + 1, category_id: cats[0]?.id ?? '' },
    onSubmit: async (v) => {
      await A(p ? `/products/${p.id}` : '/products', { method: p ? 'PUT' : 'POST', body: v });
      toast(p ? '✓ Producto actualizado' : '✓ Producto creado');
      renderMenu();
    },
    onDelete: p ? async () => { await A(`/products/${p.id}`, { method: 'DELETE' }); toast('Producto eliminado'); renderMenu(); } : null,
    deleteConfirm: p ? `¿Eliminar "${p.name}"? Si solo quieres ocultarlo, desmarca "Disponible".` : '',
  });

  const editCategory = (c) => openForm({
    title: c ? 'Editar categoría' : 'Nueva categoría',
    fields: [
      { name: 'name', label: 'Nombre', placeholder: 'Ej. Bowls' },
      { name: 'active', label: 'Visible en el menú', type: 'checkbox' },
      { name: 'sort', label: 'Orden', type: 'number', step: '1' },
    ],
    values: c || { active: true, sort: cats.length + 1 },
    onSubmit: async (v) => { await A(c ? `/categories/${c.id}` : '/categories', { method: c ? 'PUT' : 'POST', body: v }); renderMenu(); },
    onDelete: c ? async () => { await A(`/categories/${c.id}`, { method: 'DELETE' }); renderMenu(); } : null,
    deleteConfirm: '¿Eliminar la categoría? Sus productos quedarán "Sin categoría".',
  });

  const sections = [...cats.map((c) => ({ id: c.id, name: c.name })), { id: null, name: 'Sin categoría' }]
    .map((c) => ({ ...c, items: products.filter((p) => (c.id === null ? !catName(p.category_id) : p.category_id === c.id)) }))
    .filter((c) => c.items.length);

  view.innerHTML = `
    <div class="view-head"><h2>Productos</h2><button class="btn" data-new-product>+ Nuevo producto</button></div>
    <div class="panel">
      <div class="panel-head"><h3>Productos</h3><span class="muted small">${products.length} en total</span></div>
      ${sections.length ? sections.map((s) => `
        <div class="cat-title">${esc(s.name)}</div>
        ${s.items.map((p) => `
          <div class="list-row ${p.active ? '' : 'inactive'}">
            ${p.image ? `<img class="mini-thumb" src="${esc(p.image)}" alt="">` : `<div class="mini-thumb">${emojiFor(p.id)}</div>`}
            <div class="grow">
              <div class="name">${esc(p.name)} ${p.featured ? '⭐' : ''}</div>
              <div class="sub">${money(p.price)}${p.combo_count >= 2 ? ` · combo de ${p.combo_count} ${esc((p.combo_label || 'piezas').toLowerCase())}` : ''}${p.topping_group_ids.length ? ` · ${p.topping_group_ids.length} grupo(s) de opciones` : ''}${p.included_count ? ` · incluye ${p.included_count}` : ''}${p.active ? '' : ' · Oculto'}</div>
            </div>
            <div class="row-actions">
              <label class="switch" title="Disponible"><input type="checkbox" data-toggle-product="${p.id}" ${p.active ? 'checked' : ''}><span class="slider"></span></label>
              <button class="btn btn-ghost btn-sm" data-recipe-btn="p${p.id}" data-recipe-name="${esc(p.name)}" title="Ingredientes que descuenta del inventario">🧾 Receta</button>
              <button class="btn btn-ghost btn-sm" data-edit-product="${p.id}">Editar</button>
            </div>
          </div>`).join('')}`).join('') : '<p class="muted">Aún no tienes productos. ¡Crea el primero!</p>'}
    </div>
    <div class="panel">
      <div class="panel-head"><h3>Categorías</h3><button class="btn btn-light btn-sm" data-new-cat>+ Nueva categoría</button></div>
      ${cats.map((c) => `
        <div class="list-row ${c.active ? '' : 'inactive'}">
          <div class="grow"><div class="name">${esc(c.name)}</div><div class="sub">${products.filter((p) => p.category_id === c.id).length} productos · orden ${c.sort}${c.active ? '' : ' · Oculta'}</div></div>
          <button class="btn btn-ghost btn-sm" data-edit-cat="${c.id}">Editar</button>
        </div>`).join('') || '<p class="muted">Sin categorías.</p>'}
    </div>`;

  $('[data-new-product]', view).addEventListener('click', () => editProduct(null));
  $('[data-new-cat]', view).addEventListener('click', () => editCategory(null));
  $$('[data-recipe-btn]', view).forEach((b) => b.addEventListener('click', () => openRecipe(b.dataset.recipeBtn, b.dataset.recipeName)));
  $$('[data-edit-product]', view).forEach((b) => b.addEventListener('click', () => editProduct(products.find((p) => p.id === Number(b.dataset.editProduct)))));
  $$('[data-edit-cat]', view).forEach((b) => b.addEventListener('click', () => editCategory(cats.find((c) => c.id === Number(b.dataset.editCat)))));
  $$('[data-toggle-product]', view).forEach((input) => input.addEventListener('change', async () => {
    try {
      await A(`/products/${input.dataset.toggleProduct}`, { method: 'PUT', body: { active: input.checked } });
      input.closest('.list-row').classList.toggle('inactive', !input.checked);
      toast(input.checked ? 'Producto visible' : 'Producto oculto (agotado)');
    } catch (e) { input.checked = !input.checked; toast(e.message); }
  }));
}

/* ================================= Promos ================================= */

const PROMO_THEMES = [['naranja', '🟠 Naranja'], ['turquesa', '🔵 Turquesa'], ['morado', '🟣 Morado (açaí)'], ['verde', '🟢 Verde'], ['rosa', '🩷 Rosa']];
const WEEKDAYS = ['Domingo', 'Lunes', 'Martes', 'Miércoles', 'Jueves', 'Viernes', 'Sábado'];
const WD_SHORT = ['Dom', 'Lun', 'Mar', 'Mié', 'Jue', 'Vie', 'Sáb'];

function promoWhen(p) {
  const parts = [];
  if (p.days?.length && p.days.length < 7) parts.push(p.days.map((d) => WD_SHORT[d]).join(', '));
  const d = (s) => new Date(`${s}T12:00:00`).toLocaleDateString('es-MX', { day: 'numeric', month: 'short' });
  if (p.starts && p.ends) parts.push(`del ${d(p.starts)} al ${d(p.ends)}`);
  else if (p.starts) parts.push(`desde el ${d(p.starts)}`);
  else if (p.ends) parts.push(`hasta el ${d(p.ends)}`);
  return parts.join(' · ') || 'Todos los días';
}

async function renderPromos() {
  const [promos, products] = await Promise.all([A('/promos'), A('/products')]);
  const fields = [
    { name: 'title', label: 'Título', placeholder: 'Ej. 2 mini bowls' },
    { name: 'description', label: 'Descripción corta (opcional)', type: 'textarea', rows: 2, placeholder: 'Ej. Elige 2 sabores. Solo para comer aquí.' },
    { name: 'price', label: 'Precio de la promo (opcional)', type: 'number', step: '0.5', hint: 'Ej. 150. Déjalo vacío si la promo no tiene precio (ej. topping gratis).' },
    { name: 'old_price', label: 'Precio normal (opcional)', type: 'number', step: '0.5', hint: 'Se muestra tachado para que se vea el ahorro. Ej. 180.' },
    { name: 'badge', label: 'Etiqueta', placeholder: 'Promo, Solo hoy, 2x1, Nuevo…' },
    { name: 'theme', label: 'Color de la tarjeta', type: 'select', options: PROMO_THEMES.map(([value, label]) => ({ value, label })) },
    { name: 'image', label: 'Foto (opcional)', type: 'image' },
    { name: 'layout', label: 'Cómo se muestra', type: 'select', options: [
      { value: 'card', label: 'Tarjeta de color (texto + foto chica)' },
      { value: 'poster', label: 'Póster: la imagen completa a todo lo ancho' }],
      hint: 'Póster es para un diseño ya hecho (ej. el flyer de Instagram). Necesita foto.' },
    { name: 'counter_total', label: 'Contador de regalos: ¿cuántos hay? (opcional)', type: 'number', step: '1',
      hint: 'Ej. 30 → en la página sale "Quedan 30 de 30 lates" y baja cada vez que presionas "Entregué 1". Vacío o 0 = sin contador.' },
    { name: 'counter_label', label: '¿Qué se regala?', placeholder: 'lates' },
    { name: 'bonus_included', label: '🎁 Regalo automático: toppings extra gratis (opcional)', type: 'number', step: '1',
      hint: 'Ej. 1 = mientras la promo esté activa, los productos marcados abajo incluyen 1 topping más sin costo (se descuenta solo al cobrar). 0 = sin regalo.' },
    { name: 'bonus_product_ids', label: 'Productos con el topping gratis', type: 'checks', options: products.map((p) => ({ value: p.id, label: p.name })) },
    { name: 'product_id', label: 'Al tocarla abre el producto…', type: 'select',
      options: [{ value: '', label: '— Ninguno (solo informativa) —' }, ...products.map((p) => ({ value: p.id, label: `${p.name} · ${money(p.price)}${p.active ? '' : ' (oculto)'}` }))],
      hint: 'Para que el cliente la pueda pedir: crea el combo como producto en Menú → Productos (ej. "Promo 2 mini bowls", $150, con sus opciones) y elígelo aquí.' },
    { name: 'days', label: 'Días en que aparece', type: 'checks', options: WEEKDAYS.map((l, i) => ({ value: i, label: l })), hint: 'Sin marcar ninguno = todos los días.' },
    { name: 'starts', label: 'Empieza (opcional)', type: 'date' },
    { name: 'ends', label: 'Termina (opcional)', type: 'date', hint: 'Después de esta fecha se oculta sola.' },
    { name: 'active', label: 'Activa', type: 'checkbox' },
    { name: 'sort', label: 'Orden', type: 'number', step: '1', hint: 'Los números menores aparecen primero.' },
  ];
  const editPromo = (p) => openForm({
    title: p ? 'Editar promo' : 'Nueva promo',
    fields,
    values: p ? { ...p, product_id: p.product_id ?? '', price: p.price ?? '', old_price: p.old_price ?? '', layout: p.layout || 'card', counter_total: p.counter_total || '', counter_label: p.counter_label || '', bonus_included: p.bonus_included || '', bonus_product_ids: p.bonus_product_ids || [] }
      : { badge: 'Promo', theme: 'naranja', active: true, days: [], sort: promos.length + 1, layout: 'card' },
    onSubmit: async (v) => {
      await A(p ? `/promos/${p.id}` : '/promos', { method: p ? 'PUT' : 'POST', body: v });
      toast(p ? '✓ Promo actualizada' : '✓ Promo creada');
      renderPromos();
    },
    onDelete: p ? async () => { await A(`/promos/${p.id}`, { method: 'DELETE' }); toast('Promo eliminada'); renderPromos(); } : null,
    deleteConfirm: p ? `¿Eliminar la promo "${p.title}"? Si solo quieres pausarla, desmarca "Activa".` : '',
  });
  const prodName = (id) => products.find((x) => x.id === id)?.name;

  view.innerHTML = `
    <div class="view-head"><h2>Promos</h2><button class="btn" data-new-promo>+ Nueva promo</button></div>
    <p class="muted" style="margin-top:-4px">Salen al inicio de la página de pedidos, en tarjetas de colores. Puedes programarlas por días o fechas.</p>
    <div class="panel">
      ${promos.length ? promos.map((p) => `
        <div class="list-row ${p.active ? '' : 'inactive'}">
          <div class="promo-dot t-${esc(p.theme || 'naranja')}">${p.image ? `<img src="${esc(p.image)}" alt="">` : '🏷️'}</div>
          <div class="grow">
            <div class="name">${esc(p.title)} ${p.price != null ? `<span class="muted">· ${money(p.price)}</span>` : ''}
              ${p.live ? '<span class="inv-chip s-ok">Visible hoy</span>' : `<span class="inv-chip">${p.active ? 'Hoy no se muestra' : 'Pausada'}</span>`}</div>
            <div class="sub">${esc(promoWhen(p))}${p.product_id ? ` · abre ${esc(prodName(p.product_id) || 'producto eliminado')}` : ' · informativa'}${p.layout === 'poster' ? ' · póster' : ''}</div>
            ${p.counter ? `
            <div class="promo-count-ctl">
              <span class="pcc-num"><b>${p.counter.left}</b> de ${p.counter.total} ${esc(p.counter.label)} quedan</span>
              <button class="btn btn-sm" data-give="${p.id}" ${p.counter.left <= 0 ? 'disabled' : ''}>☕ Entregué 1</button>
              <button class="btn btn-ghost btn-sm" data-ungive="${p.id}" title="Deshacer (regresar 1)" ${p.counter.left >= p.counter.total ? 'disabled' : ''}>↩︎</button>
            </div>` : ''}
          </div>
          <div class="row-actions">
            <label class="switch" title="Activa"><input type="checkbox" data-toggle-promo="${p.id}" ${p.active ? 'checked' : ''}><span class="slider"></span></label>
            <button class="btn btn-ghost btn-sm" data-edit-promo="${p.id}">Editar</button>
          </div>
        </div>`).join('') : `<div class="empty"><div class="big">🏷️</div><p>Aún no hay promos.</p>
          <p class="muted small">Ej. "2 mini bowls por $150", "Sandwich clásico + smoothie $200" o "Topping extra gratis en bowl grande".</p></div>`}
    </div>`;

  $('[data-new-promo]', view).addEventListener('click', () => editPromo(null));
  $$('[data-edit-promo]', view).forEach((b) => b.addEventListener('click', () => editPromo(promos.find((p) => p.id === Number(b.dataset.editPromo)))));
  const counterBtn = (sel, delta) => $$(sel, view).forEach((b) => b.addEventListener('click', async () => {
    b.disabled = true;
    try {
      const r = await A(`/promos/${b.dataset.give || b.dataset.ungive}/counter`, { method: 'POST', body: { given_delta: delta } });
      toast(r.counter.left > 0 ? `Quedan ${r.counter.left} de ${r.counter.total} ${r.counter.label}` : `🎉 Se entregaron los ${r.counter.total} ${r.counter.label}`);
      renderPromos();
    } catch (e) { toast(e.message); b.disabled = false; }
  }));
  counterBtn('[data-give]', 1);
  counterBtn('[data-ungive]', -1);
  $$('[data-toggle-promo]', view).forEach((input) => input.addEventListener('change', async () => {
    try {
      await A(`/promos/${input.dataset.togglePromo}`, { method: 'PUT', body: { active: input.checked } });
      toast(input.checked ? 'Promo activada' : 'Promo pausada');
      renderPromos();
    } catch (e) { input.checked = !input.checked; toast(e.message); }
  }));
}

/* ============================ Cocina y tickets ============================ */

let kitchenFresh = new Set();
async function renderKitchen() {
  view.innerHTML = `
    <div class="view-head"><h2>👩‍🍳 Cocina</h2>
      <button class="btn btn-light btn-sm" data-fullscreen>⛶ Pantalla completa</button>
    </div>
    <div class="kitchen" id="kitchen"><div class="spinner"></div></div>`;
  $('[data-fullscreen]', view).addEventListener('click', () => (document.fullscreenElement ? document.exitFullscreen() : document.documentElement.requestFullscreen()).catch(() => {}));
  const { data } = await A('/orders?view=active');
  drawKitchen(data);
}

function drawKitchen(list, fresh = []) {
  const box = $('#kitchen');
  if (!box) return;
  fresh.forEach((id) => kitchenFresh.add(id));
  const cols = [['nuevo', '🆕 Nuevos'], ['preparando', '👩‍🍳 Preparando'], ['listo', '✅ Listos']];
  const mins = (iso) => Math.max(0, Math.round((Date.now() - Date.parse(iso)) / 60000));
  const card = (o) => {
    const next = NEXT[o.fulfillment]?.[o.status];
    const age = mins(o.created_at);
    return `<article class="k-card ${kitchenFresh.has(o.id) ? 'flash' : ''} ${age >= 20 && o.status !== 'listo' ? 'late' : ''}" data-id="${o.id}">
      <header><strong>#${o.id}</strong><span>${o.fulfillment === 'dine_in' ? `🍽️ ${o.table ? `Mesa ${esc(o.table)}` : 'Aquí'}` : o.fulfillment === 'delivery' ? '🛵 Domicilio' : '🥡 Llevar'}</span><span class="k-age">${age < 60 ? `${age} min` : age < 1440 ? `${Math.floor(age / 60)} h ${age % 60} min` : `${Math.floor(age / 1440)} d`}</span></header>
      ${o.scheduled_for ? `<div class="k-sched">⏰ ${esc(schedText(o.scheduled_for))}</div>` : ''}
      <div class="k-name">${esc(o.customer.name || '')}</div>
      <ul>${o.items.map((i) => `<li><b>${i.quantity}×</b> ${esc(i.name)}
        ${i.toppings.length ? `<div class="k-tops">${toppingsText(i.toppings.map((t) => ({ ...t, price: 0 })))}</div>` : ''}
        ${i.note ? `<div class="k-note">📝 ${esc(i.note)}</div>` : ''}</li>`).join('')}</ul>
      ${o.notes ? `<div class="k-note">💬 ${esc(o.notes)}</div>` : ''}
      <footer>
        ${next && ['preparando', 'listo'].includes(next) || (next && o.status === 'listo') ? `<button class="btn" data-k-next="${next}">${NEXT_LABEL[next]}</button>` : ''}
        <button class="btn btn-light" data-k-print title="Imprimir">🖨️</button>
      </footer>
    </article>`;
  };
  box.innerHTML = cols.map(([k, l]) => {
    const rows = list.filter((o) => o.status === k).sort((a, b) => (a.scheduled_for || a.created_at).localeCompare(b.scheduled_for || b.created_at));
    return `<section class="k-col"><h3>${l} <span>${rows.length}</span></h3>${rows.map(card).join('') || '<p class="muted small">—</p>'}</section>`;
  }).join('');
  box.onclick = async (e) => {
    const c = e.target.closest('.k-card');
    if (!c) return;
    const id = Number(c.dataset.id);
    kitchenFresh.delete(id);
    c.classList.remove('flash');
    const nextBtn = e.target.closest('[data-k-next]');
    try {
      if (nextBtn) {
        nextBtn.disabled = true;
        await A(`/orders/${id}`, { method: 'PATCH', body: { status: nextBtn.dataset.kNext } });
        const { data } = await A('/orders?view=active');
        drawKitchen(data);
      } else if (e.target.closest('[data-k-print]')) {
        printTicket(await A(`/orders/${id}`));
      }
    } catch (ex) { toast(ex.message); }
  };
}

/** Ticket para impresora térmica (58/80 mm) o normal: se abre una ventana y se manda a imprimir. */
function printTicket(o) {
  const line = (l, r) => `<div class="r"><span>${l}</span><span>${r}</span></div>`;
  const html = `<!doctype html><html lang="es"><meta charset="utf-8"><title>Pedido #${o.id}</title>
  <style>
    @page { size: 80mm auto; margin: 4mm; }
    body { font: 13px/1.35 ui-monospace, Consolas, monospace; width: 72mm; margin: 0 auto; color: #000; }
    h1 { font-size: 18px; text-align: center; margin: 0 0 2px; } .c { text-align: center; }
    hr { border: 0; border-top: 1px dashed #000; margin: 6px 0; } .r { display: flex; justify-content: space-between; gap: 8px; }
    .t { padding-left: 10px; font-size: 12px; } .big { font-size: 16px; font-weight: 700; } .n { font-weight: 700; }
  </style>
  <body>
    <h1>${esc(settings.business_name || 'Macaí')}</h1>
    <div class="c big">PEDIDO #${o.id}</div>
    <div class="c">${new Date(o.created_at).toLocaleString('es-MX', { timeZone: 'America/Mazatlan', dateStyle: 'short', timeStyle: 'short' })}</div>
    ${o.scheduled_for ? `<div class="c n">⏰ PROGRAMADO: ${esc(schedText(o.scheduled_for))}</div>` : ''}
    <hr>
    <div class="n">${o.fulfillment === 'dine_in' ? `COMER AQUÍ${o.table ? ` · MESA ${esc(o.table)}` : ''}` : o.fulfillment === 'delivery' ? 'A DOMICILIO' : 'PARA LLEVAR'}</div>
    <div>${esc(o.customer.name || '')}${o.customer.phone ? ` · ${esc(o.customer.phone)}` : ''}</div>
    ${o.fulfillment === 'delivery' ? `<div>${esc(o.address || '')}</div>${o.address_ref ? `<div>${esc(o.address_ref)}</div>` : ''}${o.driver ? `<div>Repartidor: ${esc(o.driver)}</div>` : ''}` : ''}
    <hr>
    ${o.items.map((i) => `${line(`<b>${i.quantity}x ${esc(i.name)}</b>`, money(i.line_total))}
      ${i.toppings.length ? `<div class="t">${toppingsText(i.toppings)}</div>` : ''}${i.note ? `<div class="t">Nota: ${esc(i.note)}</div>` : ''}`).join('')}
    ${o.notes ? `<hr><div class="n">Nota: ${esc(o.notes)}</div>` : ''}
    <hr>
    ${line('Subtotal', money(o.subtotal))}
    ${o.fulfillment === 'delivery' ? line('Envío', money(o.delivery_fee)) : ''}
    ${o.discount ? line(`Descuento${o.coupon ? ` ${esc(o.coupon.code)}` : ''}`, `-${money(o.discount)}`) : ''}
    <div class="r big"><span>TOTAL</span><span>${money(o.total)}</span></div>
    <div>${PAY_LABEL[o.payment_method] || o.payment_method}${o.paid ? ' · PAGADO' : ''}${o.cash_amount ? ` · paga con ${money(o.cash_amount)}, cambio ${money(o.change_due)}` : ''}</div>
    <hr><div class="c">¡Gracias por tu pedido!</div>
    <script>window.onload = () => { window.print(); setTimeout(() => window.close(), 500); };<\/script>
  </body></html>`;
  const w = window.open('', '_blank', 'width=380,height=640');
  if (!w) return toast('Permite las ventanas emergentes para imprimir');
  w.document.write(html);
  w.document.close();
}

/* ======================= Productos de un pedido ======================= */

async function editOrderItems(id) {
  const [o, menu] = await Promise.all([A(`/orders/${id}`), api('/api/mesero/menu').catch(() => null)]);
  const products = menu?.products || [];
  const groups = menu?.groups || {};
  let rows = o.items.map((it, index) => ({ index, name: it.name, quantity: it.quantity, unit: it.unit_price, extra: toppingsText(it.toppings) }));
  const added = [];
  const sheet = openSheet(`
    <div class="sheet-title"><h2>Productos del pedido #${id}</h2><button class="icon-btn" data-close aria-label="Cerrar">×</button></div>
    <div class="sheet-body">
      <p class="muted small" style="margin-top:0">Los productos que ya estaban conservan su precio. Pon 0 para quitar uno. Los nuevos se cobran con el precio actual del menú.</p>
      <div data-rows></div>
      <div class="panel" style="margin:12px 0 0;padding:12px">
        <label class="label" for="add-prod">Agregar producto</label>
        <select class="input" id="add-prod"><option value="">Elige…</option>${products.map((p) => `<option value="${p.id}">${esc(p.name)} · ${money(p.price)}</option>`).join('')}</select>
        <div data-add-opts></div>
        <button type="button" class="btn btn-light btn-block" data-add style="margin-top:8px">+ Agregar</button>
      </div>
      <div class="order-total" style="margin-top:12px"><span>Nuevo subtotal</span><span data-sub></span></div>
      <div class="error-msg hidden" data-error role="alert"></div>
    </div>
    <div class="sheet-foot"><button class="btn btn-lg" style="flex:1" data-save>Guardar productos</button></div>`);
  const optionsFor = (p) => (p.groups || []).map((gid) => groups[gid]).filter(Boolean);
  const draw = () => {
    $('[data-rows]', sheet).innerHTML = [...rows.map((r, k) => ({ ...r, k, kind: 'old' })), ...added.map((r, k) => ({ ...r, k, kind: 'new' }))].map((r) => `
      <div class="list-row ${r.quantity ? '' : 'inactive'}">
        <div class="grow"><div class="name">${esc(r.name)}${r.kind === 'new' ? ' <span class="inv-chip s-ok">nuevo</span>' : ''}</div>${r.extra ? `<div class="sub">${r.extra}</div>` : ''}</div>
        <div class="stepper sm"><button type="button" data-q="-1" data-kind="${r.kind}" data-k="${r.k}">−</button><span>${r.quantity}</span><button type="button" data-q="1" data-kind="${r.kind}" data-k="${r.k}">+</button></div>
      </div>`).join('');
    const sub = rows.reduce((a, r) => a + r.unit * r.quantity, 0) + added.reduce((a, r) => a + r.unit * r.quantity, 0);
    $('[data-sub]', sheet).textContent = money(sub) + (added.length ? ' (aprox.)' : '');
  };
  $('#add-prod', sheet).addEventListener('change', (e) => {
    const p = products.find((x) => x.id === Number(e.target.value));
    $('[data-add-opts]', sheet).innerHTML = p ? optionsFor(p).map((g) => `
      <div class="field" style="margin:8px 0 0"><span class="label">${esc(g.name)} <span class="muted small">${g.min_select ? `elige ${g.min_select}${g.max_select > g.min_select ? ` a ${g.max_select}` : ''}` : 'opcional'}</span></span>
        <div class="check-list">${g.options.map((op) => `<label><input type="checkbox" value="${op.id}" data-price="${op.price}"> ${esc(op.name)}${op.price ? ` (+${money(op.price)})` : ''}</label>`).join('')}</div></div>`).join('')
      + (p.combo_count >= 2 ? '<p class="muted small">Los combos se capturan mejor desde el modo mesero.</p>' : '') : '';
  });
  sheet.addEventListener('click', (e) => {
    const b = e.target.closest('button');
    if (!b) return;
    if (b.dataset.q) {
      const list = b.dataset.kind === 'old' ? rows : added;
      const r = list[Number(b.dataset.k)];
      r.quantity = Math.max(0, Math.min(50, r.quantity + Number(b.dataset.q)));
      if (b.dataset.kind === 'new' && !r.quantity) added.splice(Number(b.dataset.k), 1);
      draw();
    } else if ('add' in b.dataset) {
      const p = products.find((x) => x.id === Number($('#add-prod', sheet).value));
      if (!p) return toast('Elige un producto');
      const checked = $$('[data-add-opts] input:checked', sheet);
      added.push({ product_id: p.id, name: p.name, quantity: 1, toppings: checked.map((i) => Number(i.value)),
        unit: p.price + checked.reduce((a, i) => a + Number(i.dataset.price || 0), 0), extra: checked.map((i) => i.parentElement.textContent.trim()).join(', ') });
      $('#add-prod', sheet).value = '';
      $('[data-add-opts]', sheet).innerHTML = '';
      draw();
    } else if ('save' in b.dataset) {
      (async () => {
        b.disabled = true;
        try {
          await A(`/orders/${id}`, { method: 'PUT', body: { items: [
            ...rows.map((r) => ({ index: r.index, quantity: r.quantity })),
            ...added.map((r) => ({ product_id: r.product_id, quantity: r.quantity, toppings: r.toppings })),
          ] } });
          closeSheet();
          toast('✓ Productos actualizados');
          if (tab === 'orders') refreshOrders();
        } catch (ex) {
          const box = $('[data-error]', sheet); box.textContent = ex.message; box.classList.remove('hidden'); b.disabled = false;
        }
      })();
    }
  });
  draw();
}

/* ============================ Empleados ============================ */

async function renderUsersPanel(box) {
  if (!box) return;
  if (ME.role !== 'admin') { box.remove(); return; }
  const { users, roles } = await A('/users');
  const ROLE_HELP = { admin: 'Todo el panel', cajero: 'Pedidos, cocina, corte de caja, clientes y repartidores', cocina: 'Solo la pantalla de cocina y pedidos', mesero: 'Toma pedidos en /mesero/' };
  box.innerHTML = `
    <div class="panel-head"><h3>👥 Usuarios por empleado</h3><button class="btn btn-sm" data-new-user>+ Nuevo usuario</button></div>
    <p class="muted small">Cada empleado entra con su nombre y contraseña, y solo ve lo que le toca. Tú sigues entrando sin usuario, con la contraseña principal.</p>
    ${users.length ? users.map((u) => `
      <div class="list-row ${u.active === false ? 'inactive' : ''}">
        <div class="grow"><div class="name">${esc(u.name)} <span class="inv-chip">${esc(roles[u.role] || u.role)}</span></div><div class="sub">${esc(ROLE_HELP[u.role] || '')}${u.active === false ? ' · desactivado' : ''}</div></div>
        <div class="row-actions"><button class="btn btn-ghost btn-sm" data-edit-user="${u.id}">Editar</button></div>
      </div>`).join('') : '<p class="muted">Aún no hay usuarios. Crea uno para tu cajero o tu cocina.</p>'}`;
  const edit = (u) => openForm({
    title: u ? `Editar a ${u.name}` : 'Nuevo usuario',
    fields: [
      { name: 'name', label: 'Nombre (con el que entra)', placeholder: 'Ej. Karla' },
      { name: 'role', label: 'Rol', type: 'select', options: Object.entries(roles).map(([value, label]) => ({ value, label: `${label} — ${ROLE_HELP[value]}` })) },
      { name: 'password', label: u ? 'Nueva contraseña (vacío = no cambiar)' : 'Contraseña', type: 'password', hint: 'Mínimo 4 caracteres. Al cambiarla se cierra su sesión.' },
      { name: 'active', label: 'Activo (puede entrar)', type: 'checkbox' },
    ],
    values: u ? { ...u, password: '' } : { role: 'cajero', active: true },
    onSubmit: async (v) => {
      await A(u ? `/users/${u.id}` : '/users', { method: u ? 'PUT' : 'POST', body: v });
      toast(u ? '✓ Usuario actualizado' : '✓ Usuario creado');
      renderUsersPanel(box);
    },
    onDelete: u ? async () => { await A(`/users/${u.id}`, { method: 'DELETE' }); renderUsersPanel(box); } : null,
    deleteConfirm: u ? `¿Eliminar el usuario de ${u.name}? Ya no podrá entrar.` : '',
  });
  $('[data-new-user]', box).addEventListener('click', () => edit());
  $$('[data-edit-user]', box).forEach((b) => b.addEventListener('click', () => edit(users.find((x) => x.id === Number(b.dataset.editUser)))));
}

/* ================================ Cupones ================================ */

const COUPON_TYPE_LABEL = { percent: '% de descuento', amount: '$ de descuento', free_delivery: 'Envío gratis' };
const couponText = (c) => (c.type === 'percent' ? `${c.value}% de descuento` : c.type === 'amount' ? `${money(c.value)} de descuento` : 'Envío gratis');

async function renderCoupons() {
  const coupons = await A('/coupons');
  const today = ymdLocal();
  const fields = [
    { name: 'code', label: 'Código', placeholder: 'Ej. INSTA10', hint: 'Lo que escribe el cliente al pagar. Sin espacios; no importan mayúsculas.' },
    { name: 'type', label: 'Tipo', type: 'select', options: Object.entries(COUPON_TYPE_LABEL).map(([value, label]) => ({ value, label })) },
    { name: 'value', label: 'Cuánto descuenta', type: 'number', step: '1', hint: 'Ej. 10 = 10% (o $10 si es "$ de descuento"). En envío gratis no se usa.' },
    { name: 'min_subtotal', label: 'Pedido mínimo (opcional)', type: 'number', step: '1', hint: 'Ej. 150. Vacío = sin mínimo.' },
    { name: 'max_uses', label: 'Cuántas veces se puede usar en total (opcional)', type: 'number', step: '1', hint: 'Ej. 50 para los primeros 50. Vacío = sin límite.' },
    { name: 'once_per_phone', label: 'Una sola vez por cliente (por teléfono)', type: 'checkbox' },
    { name: 'starts', label: 'Empieza (opcional)', type: 'date' },
    { name: 'ends', label: 'Termina (opcional)', type: 'date' },
    { name: 'note', label: 'Nota interna (opcional)', placeholder: 'Ej. para seguidores de Instagram' },
    { name: 'active', label: 'Activo', type: 'checkbox' },
  ];
  const edit = (c) => openForm({
    title: c ? `Cupón ${c.code}` : 'Nuevo cupón',
    fields,
    values: c ? { ...c, min_subtotal: c.min_subtotal || '', max_uses: c.max_uses || '' } : { type: 'percent', value: 10, active: true, once_per_phone: true },
    onSubmit: async (v) => {
      await A(c ? `/coupons/${c.id}` : '/coupons', { method: c ? 'PUT' : 'POST', body: v });
      toast(c ? '✓ Cupón actualizado' : '✓ Cupón creado');
      renderCoupons();
    },
    onDelete: c ? async () => { await A(`/coupons/${c.id}`, { method: 'DELETE' }); toast('Cupón eliminado'); renderCoupons(); } : null,
    deleteConfirm: c ? `¿Eliminar el cupón ${c.code}? Si solo quieres pausarlo, desmarca "Activo".` : '',
  });
  const state = (c) => (!c.active ? 'Pausado' : c.ends && today > c.ends ? 'Vencido' : c.starts && today < c.starts ? 'Programado'
    : c.max_uses && c.uses >= c.max_uses ? 'Agotado' : '');
  view.innerHTML = `
    <div class="view-head"><h2>Cupones</h2><button class="btn" data-new-coupon>+ Nuevo cupón</button></div>
    <p class="muted" style="margin-top:-4px">Códigos que el cliente escribe al pagar (ej. para Instagram o clientes que no han vuelto). El descuento se calcula solo y sale en el pedido.</p>
    <div class="panel">
      ${coupons.length ? coupons.map((c) => `
        <div class="list-row ${state(c) ? 'inactive' : ''}">
          <div class="grow">
            <div class="name"><code class="coupon-code">${esc(c.code)}</code> ${state(c) ? `<span class="inv-chip">${state(c)}</span>` : '<span class="inv-chip s-ok">Activo</span>'}</div>
            <div class="sub">${esc(couponText(c))}${c.min_subtotal ? ` · desde ${money(c.min_subtotal)}` : ''}${c.once_per_phone ? ' · 1 por cliente' : ''}${c.ends ? ` · hasta ${esc(prettyDay(c.ends, { day: 'numeric', month: 'short' }))}` : ''} · usado ${c.uses || 0}${c.max_uses ? ` de ${c.max_uses}` : ''} ${c.uses === 1 ? 'vez' : 'veces'}${c.note ? ` · ${esc(c.note)}` : ''}</div>
          </div>
          <div class="row-actions"><button class="btn btn-ghost btn-sm" data-edit-coupon="${c.id}">Editar</button></div>
        </div>`).join('') : '<div class="empty"><div class="big">🎟️</div><p>Aún no tienes cupones. Crea uno, por ejemplo <strong>INSTA10</strong> con 10% de descuento.</p></div>'}
    </div>`;
  $('[data-new-coupon]', view).addEventListener('click', () => edit());
  $$('[data-edit-coupon]', view).forEach((b) => b.addEventListener('click', () => edit(coupons.find((c) => c.id === Number(b.dataset.editCoupon)))));
}

/* ================================ Reportes ================================ */

const ymdLocal = (d = new Date()) => new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Mazatlan' }).format(d);
const shiftYmd = (ymd, n) => new Date(Date.parse(`${ymd}T12:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);
const prettyDay = (ymd, opts = { weekday: 'long', day: 'numeric', month: 'long' }) => new Date(`${ymd}T12:00:00`).toLocaleDateString('es-MX', opts);
const FUL_LABEL = { delivery: '🛵 A domicilio', pickup: '🏪 Para llevar', dine_in: '🍽️ Comer aquí' };

/** Barras simples (una sola serie) con tooltip al pasar el dedo/mouse. */
function barChart(rows, { label, value, fmt = (v) => v, tip }) {
  const max = Math.max(1, ...rows.map(value));
  return `<div class="bars" role="img" aria-label="Gráfica de barras">${rows.map((r) => {
    const v = value(r);
    return `<div class="bar" title="${esc(tip ? tip(r) : `${label(r)}: ${fmt(v)}`)}"><i style="height:${Math.max(v ? 4 : 0, (v / max) * 100)}%"></i><span>${esc(label(r))}</span></div>`;
  }).join('')}</div>`;
}

let cashDate = null;
async function renderCash() {
  cashDate ||= ymdLocal();
  const [rep, history] = await Promise.all([A(`/reports/cash?date=${cashDate}`), A('/reports/cash/history')]);
  const isToday = cashDate === ymdLocal();
  const cash = rep.methods.find((m) => m.method === 'cash');
  view.innerHTML = `
    <div class="view-head"><h2>Corte de caja</h2>
      <div class="day-pick">
        <button class="btn btn-ghost btn-sm" data-day="-1" aria-label="Día anterior">‹</button>
        <input class="input" type="date" id="cash-date" value="${cashDate}" max="${ymdLocal()}">
        <button class="btn btn-ghost btn-sm" data-day="1" ${isToday ? 'disabled' : ''} aria-label="Día siguiente">›</button>
      </div>
    </div>
    <p class="muted" style="margin-top:-4px">${esc(prettyDay(cashDate))}${isToday ? ' · hoy' : ''} · sin contar pedidos cancelados${rep.cancelled ? ` (${rep.cancelled} cancelado${rep.cancelled > 1 ? 's' : ''})` : ''}</p>
    <div class="stats">
      <div class="stat"><small>Vendido</small><strong>${money(rep.total)}</strong></div>
      <div class="stat"><small>Pedidos</small><strong>${rep.orders}</strong></div>
      <div class="stat"><small>Envíos cobrados</small><strong>${money(rep.delivery_fees)}</strong><small>${rep.deliveries} envío${rep.deliveries === 1 ? '' : 's'}</small></div>
      <div class="stat"><small>Falta por cobrar</small><strong>${money(rep.methods.reduce((a, m) => a + m.unpaid, 0))}</strong></div>
    </div>
    <div class="panel">
      <h3>Por método de pago</h3>
      <table class="tbl">
        <thead><tr><th>Método</th><th>Pedidos</th><th>Total</th><th>Cobrado</th><th>Sin cobrar</th></tr></thead>
        <tbody>${rep.methods.map((m) => `<tr><td>${PAY_ICON[m.method] || '💰'} ${esc(m.label)}</td><td>${m.orders}</td><td>${money(m.total)}</td><td>${money(m.paid)}</td><td${m.unpaid ? ' class="warn"' : ''}>${money(m.unpaid)}</td></tr>`).join('')}</tbody>
      </table>
      <div class="muted small" style="margin-top:8px">${rep.by_fulfillment.filter((f) => f.orders).map((f) => `${FUL_LABEL[f.fulfillment]}: ${f.orders} · ${money(f.total)}`).join(' &nbsp;·&nbsp; ') || 'Sin pedidos este día.'}</div>
    </div>
    ${rep.unpaid.length ? `
    <div class="panel">
      <h3>⚠️ Pedidos sin marcar como pagados (${rep.unpaid.length})</h3>
      <p class="muted small">Revísalos antes de cerrar: si ya se cobraron, márcalos como pagados en Pedidos (o corrige el método con ✏️ Editar).</p>
      ${rep.unpaid.map((o) => `<div class="list-row"><div class="grow"><div class="name">#${o.id} · ${esc(o.name || '')}</div><div class="sub">${PAY_ICON[o.payment_method] || ''} ${esc(PAY_LABEL[o.payment_method] || o.payment_method)} · ${esc(STATUS[o.status] || o.status)}</div></div><strong>${money(o.total)}</strong></div>`).join('')}
    </div>` : ''}
    <div class="panel">
      <h3>💵 Cerrar caja</h3>
      ${rep.close ? `<div class="close-box ${Math.abs(rep.close.difference) < 0.5 ? 'ok' : 'off'}">
          Cerrada ${esc(new Date(rep.close.closed_at).toLocaleTimeString('es-MX', { hour: 'numeric', minute: '2-digit' }))}: contaste <strong>${money(rep.close.counted_cash)}</strong>,
          se esperaban <strong>${money(rep.close.expected_cash)}</strong> →
          ${Math.abs(rep.close.difference) < 0.5 ? '✅ cuadra' : rep.close.difference > 0 ? `sobran <strong>${money(rep.close.difference)}</strong>` : `faltan <strong>${money(-rep.close.difference)}</strong>`}
          ${rep.close.notes ? `<div class="small">📝 ${esc(rep.close.notes)}</div>` : ''}</div>` : ''}
      <p class="muted small">Efectivo esperado en caja (pedidos en efectivo marcados como pagados): <strong>${money(rep.expected_cash)}</strong>${cash.unpaid ? ` · hay ${money(cash.unpaid)} en efectivo sin marcar como pagado` : ''}. No incluye el fondo de caja inicial.</p>
      <form class="close-form" data-close-form>
        ${fieldHtml({ name: 'counted_cash', label: 'Efectivo que contaste', type: 'number', step: '0.5' }, rep.close?.counted_cash ?? '')}
        ${fieldHtml({ name: 'notes', label: 'Nota (opcional)', placeholder: 'Ej. se pagó $50 de hielo con caja' }, rep.close?.notes ?? '')}
        <button class="btn" type="submit">${rep.close ? 'Volver a cerrar' : 'Cerrar caja'}</button>
      </form>
    </div>
    ${history.length ? `
    <div class="panel">
      <h3>Cierres anteriores</h3>
      <table class="tbl">
        <thead><tr><th>Día</th><th>Vendido</th><th>Esperado</th><th>Contado</th><th>Diferencia</th></tr></thead>
        <tbody>${history.map((c) => `<tr><td><button class="link-btn" data-goto-day="${c.date}">${esc(prettyDay(c.date, { weekday: 'short', day: 'numeric', month: 'short' }))}</button></td><td>${money(c.total)}</td><td>${money(c.expected_cash)}</td><td>${money(c.counted_cash)}</td><td class="${Math.abs(c.difference) < 0.5 ? 'good' : 'warn'}">${Math.abs(c.difference) < 0.5 ? '✓' : (c.difference > 0 ? '+' : '−') + money(Math.abs(c.difference))}</td></tr>`).join('')}</tbody>
      </table>
    </div>` : ''}`;

  const go = (d) => { cashDate = d > ymdLocal() ? ymdLocal() : d; renderCash(); };
  $$('[data-day]', view).forEach((b) => b.addEventListener('click', () => go(shiftYmd(cashDate, Number(b.dataset.day)))));
  $$('[data-goto-day]', view).forEach((b) => b.addEventListener('click', () => go(b.dataset.gotoDay)));
  $('#cash-date', view).addEventListener('change', (e) => e.target.value && go(e.target.value));
  $('[data-close-form]', view).addEventListener('submit', async (e) => {
    e.preventDefault();
    const f = e.target;
    try {
      const c = await A('/reports/cash/close', { method: 'POST', body: { date: cashDate, counted_cash: f.elements.counted_cash.value, notes: f.elements.notes.value } });
      toast(Math.abs(c.difference) < 0.5 ? '✅ Caja cerrada: cuadra' : `Caja cerrada: ${c.difference > 0 ? 'sobran' : 'faltan'} ${money(Math.abs(c.difference))}`, 4000);
      renderCash();
    } catch (ex) { toast(ex.message); }
  });
}

let salesRange = 30;
async function renderSalesReport() {
  const to = ymdLocal();
  const from = salesRange === 'month' ? `${to.slice(0, 8)}01` : shiftYmd(to, -(salesRange - 1));
  const s = await A(`/reports/sales?from=${from}&to=${to}`);
  const delta = (v) => (v == null ? '<small class="muted">sin datos antes</small>' : `<small class="${v >= 0 ? 'good' : 'warn'}">${v >= 0 ? '▲' : '▼'} ${Math.abs(v)}% vs. periodo anterior</small>`);
  const hours = s.by_hour.filter((h, i) => h.orders || (i >= 7 && i <= 22));
  const peak = s.by_hour.reduce((a, b) => (b.orders > a.orders ? b : a));
  const bestDay = s.by_weekday.reduce((a, b) => (b.total > a.total ? b : a));
  view.innerHTML = `
    <div class="view-head"><h2>Ventas</h2>
      <div class="seg">${[[7, '7 días'], [30, '30 días'], ['month', 'Este mes'], [90, '90 días']].map(([k, l]) => `<button class="chip${String(salesRange) === String(k) ? ' active' : ''}" data-range="${k}">${l}</button>`).join('')}</div>
    </div>
    <p class="muted" style="margin-top:-4px">${esc(prettyDay(s.from, { day: 'numeric', month: 'short' }))} – ${esc(prettyDay(s.to, { day: 'numeric', month: 'short', year: 'numeric' }))}</p>
    <div class="stats">
      <div class="stat"><small>Ventas</small><strong>${money(s.total)}</strong>${delta(s.change.total)}</div>
      <div class="stat"><small>Pedidos</small><strong>${s.orders}</strong>${delta(s.change.orders)}</div>
      <div class="stat"><small>Ticket promedio</small><strong>${money(s.average)}</strong>${delta(s.change.average)}</div>
      <div class="stat"><small>Hora pico</small><strong>${peak.orders ? `${peak.hour}:00` : '—'}</strong><small>${s.orders ? `mejor día: ${WD_SHORT[bestDay.weekday]}` : ''}</small></div>
    </div>
    <div class="panel"><h3>Ventas por día</h3>
      ${barChart(s.by_day, { label: (d) => (s.days <= 31 ? String(Number(d.date.slice(8))) : ''), value: (d) => d.total, tip: (d) => `${prettyDay(d.date, { weekday: 'short', day: 'numeric', month: 'short' })}: ${money(d.total)} · ${d.orders} pedido${d.orders === 1 ? '' : 's'}` })}
    </div>
    <div class="two-col">
      <div class="panel"><h3>Pedidos por hora</h3>
        ${barChart(hours, { label: (h) => String(h.hour), value: (h) => h.orders, tip: (h) => `${h.hour}:00 – ${h.hour}:59: ${h.orders} pedido${h.orders === 1 ? '' : 's'} · ${money(h.total)}` })}
      </div>
      <div class="panel"><h3>Por día de la semana</h3>
        ${barChart(s.by_weekday, { label: (d) => WD_SHORT[d.weekday], value: (d) => d.total, tip: (d) => `${WD_SHORT[d.weekday]}: ${money(d.total)} · ${d.orders} pedidos` })}
      </div>
    </div>
    <div class="two-col">
      <div class="panel"><h3>Productos más vendidos</h3>
        ${s.products.length ? `<table class="tbl"><thead><tr><th>Producto</th><th>Vendidos</th><th>Total</th></tr></thead><tbody>
          ${s.products.map((p) => `<tr><td>${esc(p.name)}</td><td>${p.quantity}</td><td>${money(p.total)}</td></tr>`).join('')}</tbody></table>` : '<p class="muted">Sin ventas en este periodo.</p>'}
      </div>
      <div class="panel"><h3>Cómo pagan y cómo piden</h3>
        <table class="tbl"><tbody>
          ${Object.entries(s.methods).map(([k, v]) => `<tr><td>${PAY_ICON[k] || '💰'} ${esc(PAY_LABEL[k] || k)}</td><td>${money(v)}</td><td class="muted">${s.total ? Math.round((v / s.total) * 100) : 0}%</td></tr>`).join('')}
          ${Object.entries(s.fulfillments).map(([k, v]) => `<tr><td>${FUL_LABEL[k] || esc(k)}</td><td>${v} pedidos</td><td class="muted">${s.orders ? Math.round((v / s.orders) * 100) : 0}%</td></tr>`).join('')}
        </tbody></table>
        <p class="muted small" style="margin-top:8px">La ganancia por producto (con costos de recetas) está en Inventario → Costos y ganancia.</p>
      </div>
    </div>`;
  $$('[data-range]', view).forEach((b) => b.addEventListener('click', () => { salesRange = b.dataset.range === 'month' ? 'month' : Number(b.dataset.range); renderSalesReport(); }));
}

let customerQuery = '';
async function renderCustomers() {
  const c = await A(`/reports/customers?q=${encodeURIComponent(customerQuery)}`);
  const wa = (p) => { const d = p.replace(/\D/g, ''); return `https://wa.me/${d.length === 10 ? '52' + d : d}`; };
  view.innerHTML = `
    <div class="view-head"><h2>Clientes</h2></div>
    <div class="stats">
      <div class="stat"><small>Clientes</small><strong>${c.customers}</strong></div>
      <div class="stat"><small>Han repetido</small><strong>${c.repeat}</strong><small>${c.customers ? Math.round((c.repeat / c.customers) * 100) : 0}% de tus clientes</small></div>
      <div class="stat"><small>Frecuentes sin pedir +30 días</small><strong>${c.inactive}</strong><small>buena lista para mandarles una promo</small></div>
    </div>
    <div class="panel">
      <input class="input" id="cust-q" type="search" placeholder="🔎 Buscar por nombre o teléfono" value="${esc(customerQuery)}">
      <div class="seg" style="margin:10px 0 2px"><button class="chip active" data-cust-filter="all">Todos</button><button class="chip" data-cust-filter="inactive">Sin pedir +30 días</button><button class="chip" data-cust-filter="new">Una sola vez</button></div>
      <div class="cust-list">
        ${c.rows.map((x) => `
        <div class="list-row" data-cust="${x.orders > 1 && x.days_since > 30 ? 'inactive' : x.orders === 1 ? 'new' : 'regular'}">
          <div class="grow">
            <div class="name">${esc(x.name)} ${x.orders >= 5 ? '<span class="inv-chip s-ok">⭐ Frecuente</span>' : ''}</div>
            <div class="sub">${x.orders} pedido${x.orders === 1 ? '' : 's'} · ${money(x.total)} en total · último hace ${x.days_since} día${x.days_since === 1 ? '' : 's'}${x.favorite ? ` · le gusta: ${esc(x.favorite)}` : ''}</div>
            ${x.loyalty ? `<div class="sub">🎟️ ${x.loyalty.rewards ? `<strong class="good">¡Tarjeta completa! (${x.loyalty.rewards} premio${x.loyalty.rewards > 1 ? 's' : ''})</strong>` : `${x.loyalty.stamps} de ${x.loyalty.goal} sellos`}</div>` : ''}
          </div>
          <div class="row-actions">
            ${x.loyalty?.rewards ? `<button class="btn btn-sm" data-redeem="${esc(x.phone)}" data-redeem-name="${esc(x.name)}">🎁 Canjear</button>` : ''}
            <a class="btn btn-ghost btn-sm" href="tel:${esc(x.phone)}">📞</a>
            <a class="btn btn-light btn-sm" href="${wa(x.phone)}" target="_blank" rel="noopener">WhatsApp</a>
          </div>
        </div>`).join('') || '<p class="muted">Aún no hay clientes con teléfono.</p>'}
      </div>
    </div>`;
  let t = null;
  $('#cust-q', view).addEventListener('input', (e) => { clearTimeout(t); t = setTimeout(() => { customerQuery = e.target.value; renderCustomers().then(() => { const i = $('#cust-q', view); i.focus(); i.setSelectionRange(i.value.length, i.value.length); }); }, 350); });
  $$('[data-redeem]', view).forEach((b) => b.addEventListener('click', async () => {
    if (!confirm(`¿Entregaste el premio (${c.loyalty?.reward || 'premio'}) a ${b.dataset.redeemName}? Se descuentan ${c.loyalty?.goal} sellos de su tarjeta.`)) return;
    try { await A('/loyalty/redeem', { method: 'POST', body: { phone: b.dataset.redeem } }); toast('🎁 Premio canjeado'); renderCustomers(); } catch (ex) { toast(ex.message); }
  }));
  $$('[data-cust-filter]', view).forEach((b) => b.addEventListener('click', () => {
    $$('[data-cust-filter]', view).forEach((x) => x.classList.toggle('active', x === b));
    $$('[data-cust]', view).forEach((row) => row.classList.toggle('hidden', b.dataset.custFilter !== 'all' && row.dataset.cust !== b.dataset.custFilter));
  }));
}

let driversDate = null;
async function renderDriversReport() {
  driversDate ||= ymdLocal();
  const rep = await A(`/reports/drivers?from=${driversDate}&to=${driversDate}`);
  view.innerHTML = `
    <div class="view-head"><h2>Repartidores</h2>
      <div class="day-pick">
        <button class="btn btn-ghost btn-sm" data-day="-1" aria-label="Día anterior">‹</button>
        <input class="input" type="date" id="drv-date" value="${driversDate}" max="${ymdLocal()}">
        <button class="btn btn-ghost btn-sm" data-day="1" ${driversDate === ymdLocal() ? 'disabled' : ''} aria-label="Día siguiente">›</button>
      </div>
    </div>
    <p class="muted" style="margin-top:-4px">${esc(prettyDay(driversDate))} · cuánto pagarle a cada repartidor (suma de los envíos que llevó) y cuánto efectivo de clientes debe entregarte.</p>
    <div class="stats">
      <div class="stat"><small>Envíos</small><strong>${rep.deliveries}</strong></div>
      <div class="stat"><small>Total en envíos</small><strong>${money(rep.fees)}</strong></div>
    </div>
    ${rep.drivers.length ? rep.drivers.map((d) => `
      <div class="panel">
        <div class="panel-head"><h3>🛵 ${esc(d.driver)}</h3><span class="muted small">${d.deliveries} envío${d.deliveries === 1 ? '' : 's'}</span></div>
        <div class="stats" style="margin-bottom:8px">
          <div class="stat"><small>${d.assigned ? 'Pagarle' : 'Envíos sin repartidor'}</small><strong>${money(d.fees)}</strong></div>
          <div class="stat"><small>Efectivo que trae de clientes</small><strong>${money(d.cash_to_collect)}</strong></div>
        </div>
        <table class="tbl"><thead><tr><th>Pedido</th><th>Km</th><th>Envío</th><th>Total</th><th>Pago</th></tr></thead><tbody>
          ${d.orders.map((x) => `<tr><td>#${x.id} ${esc(x.name)}</td><td>${x.km ?? '—'}</td><td>${money(x.fee)}</td><td>${money(x.total)}</td><td>${PAY_ICON[x.payment_method] || ''}</td></tr>`).join('')}
        </tbody></table>
      </div>`).join('') : '<div class="panel"><p class="muted">No hubo envíos a domicilio este día.</p></div>'}
    ${!DRIVERS.length && ME.role === 'admin' ? '<p class="muted small">Agrega a tus repartidores en Ajustes → Meseros y acceso → Repartidores para asignarlos en cada pedido.</p>' : ''}`;
  const go = (d) => { driversDate = d > ymdLocal() ? ymdLocal() : d; renderDriversReport(); };
  $$('[data-day]', view).forEach((b) => b.addEventListener('click', () => go(shiftYmd(driversDate, Number(b.dataset.day)))));
  $('#drv-date', view).addEventListener('change', (e) => e.target.value && go(e.target.value));
}

/* ================================ Toppings ================================ */

function ruleText(g) {
  if (g.min_select > 0 && g.max_select === g.min_select) return `Obligatorio · elige ${g.min_select}`;
  if (g.min_select > 0) return `Obligatorio · mín. ${g.min_select}${g.max_select ? `, máx. ${g.max_select}` : ''}`;
  const rule = g.max_select ? `Opcional · hasta ${g.max_select}` : 'Opcional · sin límite';
  return g.extra ? `${rule} · se cobra aparte` : rule;
}

async function renderToppings() {
  const groups = await A('/topping-groups');

  const groupFields = [
    { name: 'name', label: 'Nombre del grupo', placeholder: 'Ej. Toppings, Spreads, Frutas' },
    { name: 'min_select', label: 'Mínimo a elegir', type: 'number', step: '1', hint: '0 = opcional. 1 o más = obligatorio.' },
    { name: 'max_select', label: 'Máximo a elegir', type: 'number', step: '1', hint: '0 = sin límite. 1 = solo una opción.' },
    { name: 'extra', label: 'Se cobra aparte (no cuenta en las opciones incluidas)', type: 'checkbox',
      hint: 'Ej. proteína: siempre cobra su precio completo aunque el bowl incluya opciones.' },
    { name: 'sort', label: 'Orden', type: 'number', step: '1' },
  ];
  const toppingFields = [
    { name: 'name', label: 'Nombre', placeholder: 'Ej. Granola' },
    { name: 'price', label: 'Precio extra', type: 'number', step: '0.5', hint: '0 si no tiene costo adicional.' },
    { name: 'description', label: 'Descripción (opcional)', placeholder: 'Ej. Açaí, plátano, frutos rojos' },
    { name: 'active', label: 'Disponible', type: 'checkbox' },
    { name: 'sort', label: 'Orden', type: 'number', step: '1' },
  ];

  const editGroup = (g) => openForm({
    title: g ? 'Editar grupo' : 'Nuevo grupo de opciones',
    fields: groupFields,
    values: g || { min_select: 0, max_select: 0, sort: groups.length + 1 },
    onSubmit: async (v) => { await A(g ? `/topping-groups/${g.id}` : '/topping-groups', { method: g ? 'PUT' : 'POST', body: v }); renderToppings(); },
    onDelete: g ? async () => { await A(`/topping-groups/${g.id}`, { method: 'DELETE' }); renderToppings(); } : null,
    deleteConfirm: '¿Eliminar el grupo y todas sus opciones? Se quitará de los productos que lo usen.',
  });
  const editTopping = (g, t) => openForm({
    title: t ? 'Editar opción' : `Nueva opción en "${g.name}"`,
    fields: toppingFields,
    values: t || { price: 0, active: true, sort: g.toppings.length + 1 },
    onSubmit: async (v) => { await A(t ? `/toppings/${t.id}` : `/topping-groups/${g.id}/toppings`, { method: t ? 'PUT' : 'POST', body: v }); renderToppings(); },
    onDelete: t ? async () => { await A(`/toppings/${t.id}`, { method: 'DELETE' }); renderToppings(); } : null,
  });

  view.innerHTML = `
    <div class="view-head"><h2>Toppings y opciones</h2><button class="btn" data-new-group>+ Nuevo grupo</button></div>
    <p class="muted" style="margin-top:-4px">Un <strong>grupo</strong> reúne opciones que el cliente puede elegir (ej. "Proteína: elige 1" o "Extras: hasta 4").
      Después asígnalo a tus productos en <strong>Menú → 🥗 Productos</strong>.</p>
    ${groups.map((g) => `
      <div class="panel">
        <div class="panel-head">
          <div><h3>${esc(g.name)}</h3><span class="muted small">${ruleText(g)}</span></div>
          <div class="row-actions">
            <button class="btn btn-light btn-sm" data-add-top="${g.id}">+ Opción</button>
            <button class="btn btn-ghost btn-sm" data-edit-group="${g.id}">Editar</button>
          </div>
        </div>
        ${g.toppings.map((t) => `
          <div class="list-row ${t.active ? '' : 'inactive'}">
            <div class="grow"><div class="name">${esc(t.name)}</div><div class="sub">${t.price > 0 ? '+' + money(t.price) : 'Sin costo'}${t.description ? ' · ' + esc(t.description) : ''}${t.active ? '' : ' · Agotado'}</div></div>
            <div class="row-actions">
              <label class="switch" title="Disponible"><input type="checkbox" data-toggle-top="${t.id}" ${t.active ? 'checked' : ''}><span class="slider"></span></label>
              <button class="btn btn-ghost btn-sm" data-recipe-btn="t${t.id}" data-recipe-name="${esc(t.name)}" title="Ingredientes que descuenta del inventario">🧾</button>
              <button class="btn btn-ghost btn-sm" data-edit-top="${g.id}:${t.id}">Editar</button>
            </div>
          </div>`).join('') || '<p class="muted small">Sin opciones todavía.</p>'}
      </div>`).join('') || '<div class="panel empty"><p>Aún no hay grupos de toppings.</p></div>'}`;

  $('[data-new-group]', view).addEventListener('click', () => editGroup(null));
  $$('[data-edit-group]', view).forEach((b) => b.addEventListener('click', () => editGroup(groups.find((g) => g.id === Number(b.dataset.editGroup)))));
  $$('[data-recipe-btn]', view).forEach((b) => b.addEventListener('click', () => openRecipe(b.dataset.recipeBtn, b.dataset.recipeName)));
  $$('[data-add-top]', view).forEach((b) => b.addEventListener('click', () => editTopping(groups.find((g) => g.id === Number(b.dataset.addTop)), null)));
  $$('[data-edit-top]', view).forEach((b) => b.addEventListener('click', () => {
    const [gid, tid] = b.dataset.editTop.split(':').map(Number);
    const g = groups.find((x) => x.id === gid);
    editTopping(g, g.toppings.find((t) => t.id === tid));
  }));
  $$('[data-toggle-top]', view).forEach((input) => input.addEventListener('change', async () => {
    try {
      await A(`/toppings/${input.dataset.toggleTop}`, { method: 'PUT', body: { active: input.checked } });
      input.closest('.list-row').classList.toggle('inactive', !input.checked);
    } catch (e) { input.checked = !input.checked; toast(e.message); }
  }));
}

/* ================================== Envío ================================== */

async function renderDelivery() {
  await loadSettings();
  const zones = await A('/zones');
  const defs = [
    {
      id: 'delivery', title: 'Entrega y recolección', two: true,
      fields: [
        { name: 'delivery_enabled', label: 'Ofrecer envío a domicilio', type: 'checkbox' },
        { name: 'pickup_enabled', label: 'Permitir recoger en tienda (para llevar)', type: 'checkbox' },
        { name: 'dine_in_enabled', label: 'Permitir pedir para comer aquí en el local', type: 'checkbox' },
        { name: 'delivery_mode', label: '¿Cómo se cobra el envío?', type: 'select', options: [
          { value: 'distance', label: '📍 Por distancia (el cliente marca su ubicación en un mapa)' },
          { value: 'zones', label: '🗺️ Por zonas o costo fijo' },
        ] },
        { name: 'delivery_flat_fee', label: 'Costo de envío fijo', type: 'number', step: '0.5', hint: 'Solo en modo "por zonas", si no tienes zonas activas.' },
        { name: 'free_delivery_over', label: 'Envío gratis a partir de', type: 'number', step: '1', hint: '0 = desactivado.' },
        { name: 'min_order', label: 'Pedido mínimo', type: 'number', step: '1', hint: '0 = sin mínimo.' },
        { name: 'estimated_time', label: 'Tiempo estimado a domicilio', placeholder: 'Ej. 30 a 45 min' },
        { name: 'pickup_estimated_time', label: 'Tiempo estimado para recoger', placeholder: 'Ej. 10 a 15 min' },
        { name: 'pickup_address', label: 'Dirección para recoger', type: 'textarea', rows: 2, placeholder: 'Calle, número, colonia, referencias' },
      ],
    },
  ];

  const editZone = (z) => openForm({
    title: z ? 'Editar zona' : 'Nueva zona de envío',
    fields: [
      { name: 'name', label: 'Nombre de la zona / colonia', placeholder: 'Ej. Centro' },
      { name: 'fee', label: 'Costo de envío', type: 'number', step: '0.5' },
      { name: 'active', label: 'Activa', type: 'checkbox' },
      { name: 'sort', label: 'Orden', type: 'number', step: '1' },
    ],
    values: z || { active: true, fee: settings.delivery_flat_fee, sort: zones.length + 1 },
    onSubmit: async (v) => { await A(z ? `/zones/${z.id}` : '/zones', { method: z ? 'PUT' : 'POST', body: v }); renderDelivery(); },
    onDelete: z ? async () => { await A(`/zones/${z.id}`, { method: 'DELETE' }); renderDelivery(); } : null,
  });

  defs.push({
    id: 'distance', title: '📍 Envío por distancia',
    desc: 'Se mide la distancia por calle desde tu negocio hasta el punto que marca el cliente, y se cobra según estas tarifas.',
    fields: [
      { name: 'delivery_tiers', label: 'Tarifas (una por renglón: km máximos = costo)', type: 'textarea', rows: 6,
        placeholder: '2 = 35\n4 = 40\n6 = 45\n8 = 50\n10 = 55',
        hint: 'Ej. "2 = 35" → hasta 2 km cuesta $35. Más allá del último rango (ej. ejidos) no se acepta el envío y se le pide al cliente que te escriba por WhatsApp.' },
      { name: 'store_lat', type: 'hidden' },
      { name: 'store_lng', type: 'hidden' },
      { name: 'google_maps_key', label: 'Clave de Google Maps (buscador de direcciones)', type: 'password', placeholder: 'AIza…',
        hint: 'Con esta clave, al escribir su dirección el cliente ve las mismas sugerencias que en Google Maps (colonias, números y lugares de Los Mochis y alrededores). Vacía = se usa el mapa gratis de OpenStreetMap. Activa "Places API (New)" y "Routes API" en Google Cloud: con Routes la distancia del envío se mide igual que en Google Maps (si falla, se usa el cálculo gratis).' },
    ],
    extra: `
      <div class="field" style="margin-top:14px">
        <span class="label">Ubicación de tu negocio</span>
        <div class="hint">Arrastra el pin 🥣 o toca el mapa en el punto exacto de tu local. Después presiona Guardar.</div>
        <div class="search-row" style="margin-top:8px">
          <input class="input" id="store-search" type="search" placeholder="Buscar dirección">
          <button type="button" class="btn btn-light" data-store-search>Buscar</button>
        </div>
        <div class="map-box" data-store-map><div class="map-loading">Cargando mapa…</div></div>
        <div class="muted small" data-store-coords style="margin-top:6px"></div>
      </div>`,
  });

  view.innerHTML = `
    <div class="view-head"><h2>Envío y entrega</h2></div>
    ${settingsPanel(defs[0])}
    ${settingsPanel(defs[1])}
    <div class="panel">
      <div class="panel-head"><h3>Zonas de envío</h3><button class="btn btn-light btn-sm" data-new-zone>+ Nueva zona</button></div>
      <p class="muted">Solo se usan en modo "por zonas". Si tienes zonas activas, el cliente elige la suya y se cobra su costo; si no, se cobra el costo fijo.</p>
      ${zones.map((z) => `
        <div class="list-row ${z.active ? '' : 'inactive'}">
          <div class="grow"><div class="name">${esc(z.name)}</div><div class="sub">${z.fee > 0 ? money(z.fee) : 'Gratis'}${z.active ? '' : ' · Inactiva'}</div></div>
          <button class="btn btn-ghost btn-sm" data-edit-zone="${z.id}">Editar</button>
        </div>`).join('') || '<p class="muted small">Sin zonas: se usa el costo fijo.</p>'}
    </div>`;
  wireSettings(defs);
  wireStoreMap();
  $('[data-new-zone]', view).addEventListener('click', () => editZone(null));
  $$('[data-edit-zone]', view).forEach((b) => b.addEventListener('click', () => editZone(zones.find((z) => z.id === Number(b.dataset.editZone)))));
}

async function wireStoreMap() {
  const form = $('[data-settings="distance"]', view);
  const coords = $('[data-store-coords]', form);
  const point = () => ({ lat: Number(form.elements.store_lat.value), lng: Number(form.elements.store_lng.value) });
  const show = () => { const p = point(); coords.textContent = `Coordenadas: ${p.lat.toFixed(6)}, ${p.lng.toFixed(6)}`; };
  show();
  try {
    const picker = await createMap($('[data-store-map]', form), {
      store: null, pin: point(), pinEmoji: '🥣',
      onPick: (p) => { form.elements.store_lat.value = p.lat; form.elements.store_lng.value = p.lng; show(); },
    });
    $('.map-loading', form)?.remove();
    const search = async () => {
      const q = $('#store-search', form).value.trim();
      if (q.length < 3) return;
      try {
        let r;
        if (settings.google_maps_key) {
          const s = newPlacesSession();
          const [first] = await placesSuggest(q, s).catch(() => []);
          if (first) r = await placeLocation(first.id, s).catch(() => null);
        }
        if (!r) [r] = await searchAddress(q, point());
        if (r) picker.set(r); else toast('No encontramos esa dirección; mueve el pin a mano.', 4000);
      } catch (e) { toast(e.message, 4000); }
    };
    $('[data-store-search]', form).addEventListener('click', search);
    $('#store-search', form).addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); search(); } });
  } catch (e) {
    $('[data-store-map]', form).innerHTML = `<div class="map-loading">${esc(e.message)}</div>`;
  }
}

/* ================================= Ajustes ================================= */

async function renderSettings() {
  await loadSettings();
  const shopUrl = settings.public_url || location.origin;

  const defs = [
    {
      id: 'business', title: 'Tu negocio', two: true,
      fields: [
        { name: 'business_name', label: 'Nombre del negocio' },
        { name: 'tagline', label: 'Frase / eslogan' },
        { name: 'whatsapp_number', label: 'WhatsApp del negocio', placeholder: '5215512345678',
          hint: 'Con código de país, sin espacios ni "+". El cliente podrá enviarte su pedido a este número.' },
        { name: 'closed_message', label: 'Mensaje cuando está cerrado' },
        { name: 'currency', label: 'Moneda (código)', placeholder: 'MXN', hint: 'MXN, USD, COP, PEN, etc.' },
        { name: 'locale', label: 'Formato regional', placeholder: 'es-MX' },
        { name: 'public_url', label: 'URL pública de la tienda', type: 'url', placeholder: 'https://pedidos.tunegocio.com',
          hint: 'Cuando la publiques en internet. Se usa en los enlaces de las notificaciones.' },
      ],
    },
    {
      id: 'page', title: '🌱 Página de clientes', two: true,
      desc: 'Se muestra al final del menú, en "Quédate un rato" y "Visítanos". La dirección es la de Entregas → Dirección para recoger.',
      fields: [
        { name: 'activities', label: 'Qué se puede hacer en el local', type: 'textarea', rows: 5,
          hint: 'Una por renglón, con un emoji al inicio. Ej. 🎲 Juegos de mesa. Déjalo vacío para no mostrar la sección.' },
        { name: 'business_hours', label: 'Horario', type: 'textarea', rows: 3, placeholder: 'Lunes a sábado 8:00 a 21:00 · Domingo 9:00 a 15:00' },
        { name: 'social_instagram', label: 'Instagram', placeholder: '@macaibowls o el enlace' },
        { name: 'social_facebook', label: 'Facebook', placeholder: 'Nombre de la página o el enlace' },
        { name: 'social_tiktok', label: 'TikTok', placeholder: '@macaibowls o el enlace' },
        { name: 'season_theme', label: '🎄 Tema de temporada', type: 'select', options: [
          { value: 'auto', label: 'Automático (Navidad del 1 dic al 6 ene)' },
          { value: 'navidad', label: 'Navidad siempre' },
          { value: 'off', label: 'Apagado' },
        ], hint: 'Nieve, luces, gorro de Santa en el logo y saludo navideño en la página de pedidos.' },
        { name: 'google_review_url', label: '⭐ Enlace para dejar reseña en Google', placeholder: 'https://maps.app.goo.gl/…',
          hint: 'Cuando el pedido se marca como Entregado, el cliente ve un botón para dejar su reseña. Vacío = no se muestra.' },
      ],
    },
    {
      id: 'hours', title: '🕑 Horario y pedidos programados',
      desc: 'Con el horario automático la página abre y cierra sola (el interruptor "Abierto" de arriba sigue mandando: si lo apagas, queda cerrado). Los clientes pueden programar su pedido y también pedir cuando está cerrado, para cuando abras.',
      fields: [
        { name: 'auto_hours', label: 'Abrir y cerrar solo según el horario', type: 'checkbox' },
        { name: 'schedule_enabled', label: 'Permitir pedidos programados (y "para cuando abramos")', type: 'checkbox' },
        { name: 'schedule_days', label: '¿Cuántos días adelante pueden programar?', type: 'select', options: [
          { value: '0', label: 'Solo el mismo día' }, { value: '1', label: 'Hoy y mañana' }, { value: '2', label: 'Hasta 2 días' }, { value: '6', label: 'Toda la semana' }] },
        { name: 'schedule_lead_min', label: 'Anticipación mínima (minutos)', type: 'number', step: '5', hint: 'Ej. 45: si son las 2:00, lo más pronto que pueden programar es 2:45.' },
        { name: 'open_hours', type: 'hidden' },
      ],
      beforeSave: (form) => {
        const h = {};
        for (let i = 0; i < 7; i++) {
          const o = $(`[data-h-open="${i}"]`, form).value, c = $(`[data-h-close="${i}"]`, form).value;
          if (o && c) h[i] = `${o}-${c}`;
        }
        form.elements.open_hours.value = JSON.stringify(h);
      },
      extra: `<div class="field" style="margin-top:10px"><span class="label">Horario por día</span>
        <div class="hint">Deja vacío el día que no abres.</div>
        <div class="hours-grid">${WEEKDAYS.map((l, i) => {
          const [o, c] = (hoursObj()[i] || '-').split('-');
          return `<div class="hours-row"><span>${esc(l)}</span><input class="input" type="time" data-h-open="${i}" value="${esc(o || '')}"><span class="muted">a</span><input class="input" type="time" data-h-close="${i}" value="${esc(c || '')}"></div>`;
        }).join('')}</div></div>`,
    },
    {
      id: 'drivers', title: '🛵 Repartidores',
      desc: 'Escribe a tus repartidores (uno por renglón). En cada pedido a domicilio eliges quién lo lleva, y en Reportes → Repartidores ves cuánto pagarle a cada uno.',
      fields: [{ name: 'drivers', label: 'Repartidores', type: 'textarea', rows: 4, placeholder: 'Luis\nMario' }],
    },
    {
      id: 'loyalty', title: '🎟️ Tarjeta de lealtad',
      desc: 'Cada pedido entregado suma un sello al teléfono del cliente. Al completar la tarjeta se lo indicamos en su pedido y a ti en el aviso; lo canjeas en Reportes → Clientes.',
      fields: [
        { name: 'loyalty_enabled', label: 'Activar tarjeta de lealtad', type: 'checkbox' },
        { name: 'loyalty_goal', label: 'Sellos para ganar', type: 'number', step: '1', hint: 'Ej. 10 pedidos.' },
        { name: 'loyalty_reward', label: 'Premio', placeholder: 'Ej. Un bowl chico gratis' },
      ],
    },
    {
      id: 'payments', title: 'Métodos de pago',
      fields: [
        { name: 'cash_enabled', label: '💵 Efectivo', type: 'checkbox' },
        { name: 'transfer_enabled', label: '🏦 Transferencia', type: 'checkbox' },
        { name: 'card_enabled', label: '💳 Tarjeta en sucursal (solo pedidos para recoger)', type: 'checkbox' },
        { name: 'bank_info', label: 'Datos para transferencia', type: 'textarea', rows: 4,
          hint: 'Se muestran al cliente cuando elige transferencia.' },
      ],
    },
    {
      id: 'notify', title: '🔔 Notificaciones al celular',
      desc: 'Elige uno o varios canales. Te llegará un mensaje con el detalle de cada pedido nuevo. Además, deja este panel abierto con el sonido 🔔 activado.',
      fields: [
        { name: 'notify_telegram_token', label: 'Telegram · Token del bot', placeholder: '123456:ABC…' },
        { name: 'notify_telegram_chat_id', label: 'Telegram · Chat ID', placeholder: '123456789' },
        { name: 'notify_callmebot_phone', label: 'WhatsApp (CallMeBot) · Tu número', placeholder: '+5215512345678' },
        { name: 'notify_callmebot_apikey', label: 'WhatsApp (CallMeBot) · API key' },
        { name: 'notify_twilio_sid', label: 'Twilio · Account SID' },
        { name: 'notify_twilio_token', label: 'Twilio · Auth token', type: 'password' },
        { name: 'notify_twilio_from', label: 'Twilio · Número de origen', placeholder: '+1415…' },
        { name: 'notify_twilio_to', label: 'Twilio · Tu número', placeholder: '+5215512345678' },
        { name: 'notify_twilio_sms', label: 'Twilio: enviarme SMS', type: 'checkbox' },
        { name: 'notify_twilio_whatsapp', label: 'Twilio: enviarme WhatsApp', type: 'checkbox' },
        { name: 'notify_twilio_call', label: 'Twilio: llamarme por teléfono 📞', type: 'checkbox' },
      ],
      two: true,
      extra: `
        <details class="help"><summary>¿Cómo configuro Telegram? (gratis, recomendado)</summary><ol>
          <li>En Telegram abre <strong>@BotFather</strong>, envía <code>/newbot</code> y sigue los pasos. Copia el <em>token</em>.</li>
          <li>Abre tu bot nuevo y envíale cualquier mensaje.</li>
          <li>Abre <strong>@userinfobot</strong> para ver tu <em>Chat ID</em> (o el de un grupo donde agregues al bot).</li>
          <li>Pega ambos datos aquí, guarda y presiona "Enviar prueba".</li></ol></details>
        <details class="help"><summary>¿Cómo recibo los pedidos en el WhatsApp de la tienda? (gratis, con CallMeBot)</summary><ol>
          <li>Desde el celular con el <strong>WhatsApp de la tienda</strong>, entra a <a href="https://www.callmebot.com/blog/free-api-whatsapp-messages/" target="_blank" rel="noopener">callmebot.com</a> y agrega a tus contactos el número que aparece ahí.</li>
          <li>Envíale por WhatsApp el mensaje: <code>I allow callmebot to send me messages</code></li>
          <li>En unos minutos te responde con tu <em>API key</em>.</li>
          <li>Escribe aquí el número de la tienda con código de país (ej. <code>+5216681234567</code>) y la key, guarda y presiona "Enviar prueba".</li></ol>
          <p class="small">Con cada pedido nuevo te llega un WhatsApp con todo el detalle. En los pedidos a domicilio trae al final el enlace <em>📤 Pasar al grupo de repartidores</em>: tócalo, elige el grupo y envía. También puedes copiar ese mensaje desde el pedido en este panel.</p></details>
        <details class="help"><summary>¿Y Twilio? (de pago: SMS, WhatsApp Business o llamada)</summary>
          <p>Crea una cuenta en twilio.com, compra un número y copia el Account SID y Auth token. La llamada lee en voz alta el número y total del pedido.</p></details>
        <div style="margin-top:12px"><button type="button" class="btn btn-light" data-test-notify>Enviar prueba</button></div>
        <div class="results" data-results></div>`,
    },
    {
      id: 'integrations', title: '🔌 API e integraciones',
      desc: 'Conecta tu sistema de registro de ventas. Puede leer los pedidos con la API o recibirlos al instante con un webhook.',
      fields: [
        { name: 'webhook_url', label: 'Webhook (URL que recibe cada pedido)', type: 'url', placeholder: 'https://mi-sistema.com/webhooks/pedidos',
          hint: 'Enviaremos un POST con el pedido en JSON cuando se cree o cambie de estado.' },
      ],
      extra: `
        <div class="field"><span class="label">API key</span>
          <div class="inline"><div class="code" style="flex:1" data-api-key>${esc(settings.api_key)}</div>
          <button type="button" class="btn btn-ghost btn-sm" data-copy-key>Copiar</button></div>
          <div class="hint">Envíala en el header <code>X-API-Key</code>. Base: <code>${esc(shopUrl)}/api/v1</code> · Documentación en <code>docs/API.md</code></div>
          <button type="button" class="btn btn-ghost btn-sm" style="margin-top:8px" data-regen-key>Generar nueva key</button>
        </div>
        <div class="field"><span class="label">Secreto del webhook (firma HMAC)</span>
          <div class="inline"><div class="code" style="flex:1">${esc(settings.webhook_secret)}</div>
          <button type="button" class="btn btn-ghost btn-sm" data-copy-secret>Copiar</button></div>
          <div class="hint">Cada envío incluye el header <code>X-Macai-Signature: sha256=…</code> para que verifiques que viene de aquí.</div>
          <button type="button" class="btn btn-ghost btn-sm" style="margin-top:8px" data-regen-secret>Generar nuevo secreto</button>
        </div>`,
    },
  ];

  view.innerHTML = `
    <div class="view-head"><h2>Ajustes</h2></div>
    <div class="panel">
      <h3>🔗 Link para tus clientes</h3>
      <p class="muted">Compártelo por WhatsApp, Instagram o imprímelo en un QR.</p>
      <div class="inline"><div class="code" style="flex:1">${esc(shopUrl)}/</div></div>
      <div style="display:flex;gap:8px;margin-top:10px;flex-wrap:wrap">
        <button class="btn btn-sm" data-copy-link>Copiar link</button>
        ${navigator.share ? '<button class="btn btn-light btn-sm" data-share-link>Compartir</button>' : ''}
        <a class="btn btn-ghost btn-sm" href="/" target="_blank" rel="noopener">Abrir menú</a>
      </div>
    </div>
    <div class="panel" id="push-panel"></div>
    ${defs.map(settingsPanel).join('')}
    <form class="panel" id="pw-form" novalidate>
      <h3>🔒 Seguridad</h3>
      <div class="form-grid two">
        ${fieldHtml({ name: 'current', label: 'Contraseña actual', type: 'password' })}
        ${fieldHtml({ name: 'next', label: 'Nueva contraseña (mín. 8 caracteres)', type: 'password' })}
      </div>
      <div style="display:flex;justify-content:flex-end;margin-top:16px"><button class="btn">Cambiar contraseña</button></div>
    </form>
    <form class="panel" id="waiter-form" novalidate>
      <h3>🧑‍🍳 Modo mesero</h3>
      <p class="muted">Tus meseros toman pedidos desde su celular en <a href="/mesero/" target="_blank" rel="noopener">${esc(shopUrl)}/mesero/</a>
        (comer aquí con número de mesa, para llevar o a domicilio). Los pedidos llegan a este panel como cualquier otro.
        Entran con esta contraseña, que <strong>no</strong> da acceso al panel de admin.</p>
      <p class="small">${settings.waiter_enabled === '1' ? '✅ Acceso de meseros activado.' : '⚪ Sin contraseña de meseros: por ahora solo entras tú con la contraseña del admin.'}</p>
      <div class="form-grid two">
        ${fieldHtml({ name: 'waiter_password', label: settings.waiter_enabled === '1' ? 'Nueva contraseña de meseros (mín. 6)' : 'Contraseña de meseros (mín. 6 caracteres)', type: 'password' })}
      </div>
      <div style="display:flex;gap:8px;justify-content:flex-end;flex-wrap:wrap;margin-top:16px">
        <button type="button" class="btn btn-ghost btn-sm" data-copy-mesero>Copiar link de meseros</button>
        ${settings.waiter_enabled === '1' ? '<button type="button" class="btn btn-light" data-waiter-off>Desactivar acceso</button>' : ''}
        <button class="btn">${settings.waiter_enabled === '1' ? 'Cambiar contraseña' : 'Activar modo mesero'}</button>
      </div>
      <p class="hint">Al cambiarla o desactivarla se cierra la sesión en todos los celulares de meseros.</p>
    </form>`;

  wireSettings(defs);
  renderPushPanel($('#push-panel', view));

  // Muestra solo la sección elegida en la barra de Ajustes
  const sec = sectionOf('settings');
  view.insertAdjacentHTML('beforeend', '<div class="panel" id="users-panel"></div>');
  renderUsersPanel($('#users-panel', view));
  const SEC_OF = { business: 'general', page: 'general', payments: 'general', notify: 'notify', 'push-panel': 'notify', integrations: 'api', 'pw-form': 'staff', 'waiter-form': 'staff', 'users-panel': 'staff', drivers: 'staff' };
  const SEC_TITLE = { general: 'Negocio y pagos', notify: 'Avisos al celular', staff: 'Meseros y acceso', api: 'Integraciones' };
  $('.view-head h2', view).textContent = SEC_TITLE[sec] || 'Ajustes';
  [...view.children].forEach((el) => {
    if (el.classList.contains('view-head')) return;
    el.hidden = (SEC_OF[el.dataset.settings || el.id] || 'general') !== sec;
  });

  $('[data-copy-link]', view).addEventListener('click', () => copy(`${shopUrl}/`, 'Link copiado'));
  $('[data-share-link]', view)?.addEventListener('click', () => navigator.share({ title: settings.business_name, text: `Haz tu pedido en ${settings.business_name}`, url: `${shopUrl}/` }).catch(() => {}));
  $('[data-copy-key]', view).addEventListener('click', () => copy(settings.api_key, 'API key copiada'));
  $('[data-copy-secret]', view).addEventListener('click', () => copy(settings.webhook_secret, 'Secreto copiado'));
  $('[data-regen-key]', view).addEventListener('click', async () => {
    if (!confirm('¿Generar una nueva API key? Las apps conectadas con la key actual dejarán de funcionar hasta que la actualices.')) return;
    settings = await A('/settings/regenerate-api-key', { method: 'POST' });
    renderSettings();
    toast('Nueva API key generada');
  });
  $('[data-regen-secret]', view).addEventListener('click', async () => {
    if (!confirm('¿Generar un nuevo secreto de webhook?')) return;
    settings = await A('/settings/regenerate-webhook-secret', { method: 'POST' });
    renderSettings();
  });
  $('[data-test-notify]', view).addEventListener('click', async (e) => {
    const box = $('[data-results]', view);
    e.target.disabled = true;
    box.innerHTML = '<div class="muted">Enviando… (guarda primero si cambiaste algo)</div>';
    try {
      const { results } = await A('/notify/test', { method: 'POST' });
      box.innerHTML = results.map((r) => r.ok ? `<div class="ok">✓ ${esc(r.channel)}: enviado</div>` : `<div class="bad">✗ ${esc(r.error)}</div>`).join('');
    } catch (ex) { box.innerHTML = `<div class="bad">${esc(ex.message)}</div>`; }
    e.target.disabled = false;
  });
  $('[data-copy-mesero]', view).addEventListener('click', () => copy(`${shopUrl}/mesero/`, 'Link de meseros copiado'));
  $('#waiter-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const pw = e.target.elements.waiter_password.value;
    if (pw.length < 6) return toast('La contraseña de meseros debe tener al menos 6 caracteres', 4000);
    try {
      settings = await A('/waiter-password', { method: 'POST', body: { password: pw } });
      renderSettings();
      toast('✓ Contraseña de meseros guardada');
    } catch (ex) { toast(ex.message, 4000); }
  });
  $('[data-waiter-off]', view)?.addEventListener('click', async () => {
    if (!confirm('¿Desactivar el acceso de meseros? Se cerrará su sesión en todos los celulares.')) return;
    try {
      settings = await A('/waiter-password', { method: 'POST', body: { password: '' } });
      renderSettings();
      toast('Acceso de meseros desactivado');
    } catch (ex) { toast(ex.message, 4000); }
  });
  $('#pw-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const f = e.target;
    try {
      await A('/password', { method: 'POST', body: { current: f.elements.current.value, next: f.elements.next.value } });
      f.reset();
      toast('✓ Contraseña actualizada');
    } catch (ex) { toast(ex.message, 4000); }
  });
}

/* ================================ Inventario ================================ */

const INV_STATUS = { ok: 'OK', bajo: 'Por acabarse', agotado: 'Agotado' };
const MOV_LABEL = { compra: '📥 Compra', venta: '🧾 Venta', merma: '🗑️ Merma', conteo: '🔢 Conteo', devolucion: '↩️ Cancelación', ajuste: '✏️ Ajuste' };
let invSearch = '';
let costDays = 30;
const INV_TITLES = { stock: 'Existencias', purchases: 'Compras', costs: 'Costos y ganancia' };
const invHead = () => `<div class="view-head"><h2>${INV_TITLES[sectionOf('inventory')]}</h2></div>`;
const bindInvHead = () => {};

const fmtNum = (n) => {
  const v = Number(n) || 0;
  return Math.abs(v) >= 100 ? Math.round(v).toLocaleString('es-MX') : Number(v.toFixed(2)).toLocaleString('es-MX');
};
const fmtQty = (n, unit) => `${fmtNum(n)} ${unit}`;
const UNIT_FACTOR = { g: 1, kg: 1000, ml: 1, L: 1000 };
const convertQty = (q, from, to) => (from === to || !UNIT_FACTOR[from] || !UNIT_FACTOR[to] ? q : (q * UNIT_FACTOR[from]) / UNIT_FACTOR[to]);
/** Cantidad de una línea de receta en la unidad en que se capturó (la receta guarda la del ingrediente). */
const lineQty = (l, item) => convertQty(l.qty, item.unit, l.unit || item.unit);
const urgency = (i) => (i.status === 'agotado' ? 0 : 1) * 1e6 + (i.days_left ?? 9999) * 10 + (i.min_stock ? i.stock / i.min_stock : 1);

/** Número de ingredientes por rellenar en la pestaña Inventario. */
function updateInvBadge(n) {
  const b = $('#inv-badge');
  b.textContent = n;
  b.classList.toggle('hidden', !n);
}
const refreshInvBadge = () => A('/inventory').then((d) => updateInvBadge(d.summary.low + d.summary.out)).catch(() => {});

async function renderInventory() {
  if (sectionOf('inventory') === 'costs') return renderCosts();
  if (sectionOf('inventory') === 'purchases') return renderPurchases();
  const data = await A('/inventory');
  const items = data.items;
  const byId = new Map(items.map((i) => [i.id, i]));
  const active = items.filter((i) => i.active !== false);
  const refill = active.filter((i) => i.status !== 'ok').sort((a, b) => urgency(a) - urgency(b));
  const s = data.summary;
  const [products, groups] = items.length ? await Promise.all([A('/products'), A('/topping-groups')]) : [[], []];
  updateInvBadge(refill.length);

  const recipeText = (key) => {
    const lines = data.recipes[key] || [];
    return lines.length
      ? lines.map((l) => { const it = byId.get(l.item_id); return it ? `${fmtQty(lineQty(l, it), l.unit || it.unit)} ${esc(it.name)}` : ''; }).filter(Boolean).join(' · ')
      : '<span class="muted">Sin receta</span>';
  };
  const recipeRow = (key, name, sub = '') => `
    <div class="list-row" data-find="${esc(`${name} ${sub} ${recipeText(key).replace(/<[^>]*>/g, ' ')}`)}">
      <div class="grow"><div class="name">${esc(name)}${sub ? ` <span class="muted small">${esc(sub)}</span>` : ''}</div><div class="sub">${recipeText(key)}</div></div>
      <button class="btn btn-ghost btn-sm" data-recipe="${key}" data-recipe-name="${esc(name)}">Editar receta</button>
    </div>`;

  const itemRow = (i) => {
    const pct = i.par > 0 ? Math.max(0, Math.min(100, (i.stock / i.par) * 100)) : i.stock > 0 ? 100 : 0;
    return `
    <div class="inv-row s-${i.status}${i.active === false ? ' inactive' : ''}" data-search="${esc(i.name.toLowerCase())} ${esc((i.supplier || '').toLowerCase())}${i.disposable ? ' desechable' : ''}">
      <div class="inv-main">
        <div class="inv-name"><strong>${esc(i.name)}</strong> <span class="inv-chip s-${i.status}">${INV_STATUS[i.status]}</span>${i.disposable ? ' <span class="inv-chip" title="No se descuenta en pedidos para comer aquí">🥡 Desechable</span>' : ''}</div>
        <div class="inv-bar" title="${fmtQty(i.stock, i.unit)} de ${fmtQty(i.par, i.unit)} ideales"><span style="width:${pct}%"></span>${i.par > 0 && i.min_stock > 0 ? `<i style="left:${Math.min(100, (i.min_stock / i.par) * 100)}%"></i>` : ''}</div>
        <div class="sub">
          <strong>${fmtQty(i.stock, i.unit)}</strong>${i.min_stock ? ` · avisa en ${fmtQty(i.min_stock, i.unit)}` : ''}
          ${i.avg_daily > 0 ? ` · usas ~${fmtQty(i.avg_daily, i.unit)}/día` : ''}
          ${i.days_left !== null ? ` · <strong>alcanza ~${i.days_left} ${i.days_left === 1 ? 'día' : 'días'}</strong>` : ''}
          ${i.supplier ? ` · ${esc(i.supplier)}` : ''}
          ${i.used_in.length ? `<br><span class="muted">En: ${esc(i.used_in.slice(0, 4).join(', '))}${i.used_in.length > 4 ? ` y ${i.used_in.length - 4} más` : ''}</span>` : '<br><span class="muted">Aún no está en ninguna receta</span>'}
        </div>
      </div>
      <div class="inv-actions">
        <button class="btn btn-sm" data-mov="compra" data-item="${i.id}">+ Entrada</button>
        <button class="btn btn-light btn-sm" data-mov="conteo" data-item="${i.id}">Conteo</button>
        <button class="btn btn-ghost btn-sm" data-mov="merma" data-item="${i.id}">Merma</button>
        <button class="btn btn-ghost btn-sm" data-edit-item="${i.id}">Editar</button>
      </div>
    </div>`;
  };

  view.innerHTML = `
    <div class="view-head"><h2>Existencias</h2><button class="btn" data-new-item>+ Ingrediente</button></div>
    ${items.length ? `<div class="inv-find">
      <input class="input" type="search" placeholder="🔍 Buscar ingrediente o receta…" value="${esc(invSearch)}" data-inv-search aria-label="Buscar ingrediente o receta">
      <span class="muted small" data-inv-found></span>
    </div>` : ''}
    <div class="stats" data-hide-on-search>
      <div class="stat ${refill.length ? 'warn' : ''}"><small>Por rellenar</small><strong>${refill.length}</strong></div>
      <div class="stat ${s.out ? 'bad' : ''}"><small>Agotados</small><strong>${s.out}</strong></div>
      <div class="stat"><small>Ingredientes</small><strong>${s.total}</strong></div>
      <div class="stat"><small>Valor en inventario</small><strong>${money(s.value)}</strong></div>
    </div>

    ${!items.length ? `
    <div class="panel inv-onboard">
      <h3>📦 Empieza tu inventario en 3 pasos</h3>
      <ol>
        <li><strong>Ingredientes:</strong> lo que compras (granola, fresa, vasos…), con cuánto tienes y desde cuánto quieres que te avise.</li>
        <li><strong>Recetas:</strong> cuánto usa cada producto u opción (ej. el topping Granola usa 20 g).</li>
        <li>Listo: <strong>cada pedido descuenta solo</strong> sus ingredientes, y al cancelarlo se regresan. Aquí verás qué está por acabarse y te llega un aviso al celular.</li>
      </ol>
      <div style="display:flex;gap:8px;flex-wrap:wrap">
        <button class="btn" data-seed>✨ Crear ingredientes desde mi menú</button>
        <button class="btn btn-ghost" data-new-item>+ Agregar a mano</button>
      </div>
      <p class="hint">"Crear desde mi menú" agrega un ingrediente por cada topping, spread y fruta, con una porción de 20–40 g y existencia en 0. Después ajusta cantidades y captura lo que tienes con <strong>Conteo</strong>. Las bases y los vasos agrégalos a mano (cambian según el tamaño).</p>
    </div>` : `
    <div class="panel inv-panel" data-hide-on-search>
      <div class="panel-head">
        <div><h3>🛒 Por rellenar</h3><span class="muted small">${refill.length ? 'Lo más urgente primero.' : ''}${s.days_of_data ? ` Consumo calculado con ${s.days_of_data} ${s.days_of_data === 1 ? 'día' : 'días'} de ventas.` : ''}</span></div>
        ${refill.length ? `<div class="row-actions">
          <button class="btn btn-light btn-sm" data-copy-list>📋 Copiar lista</button>
          <a class="btn btn-light btn-sm" target="_blank" rel="noopener" data-wa-list>📤 WhatsApp</a>
        </div>` : ''}
      </div>
      ${refill.length ? refill.map((i) => `
        <div class="list-row">
          <div class="grow">
            <div class="name">${esc(i.name)} <span class="inv-chip s-${i.status}">${INV_STATUS[i.status]}</span></div>
            <div class="sub">Quedan ${fmtQty(i.stock, i.unit)}${i.min_stock ? ` (mínimo ${fmtQty(i.min_stock, i.unit)})` : ''}${i.days_left !== null ? ` · alcanza ~${i.days_left} ${i.days_left === 1 ? 'día' : 'días'}` : ''}${i.to_buy ? ` · <strong>comprar ~${fmtQty(i.to_buy, i.unit)}</strong>` : ''}</div>
          </div>
          <button class="btn btn-sm" data-mov="compra" data-item="${i.id}">+ Entrada</button>
        </div>`).join('') : '<p class="muted" style="margin:0">✅ Todo en orden: ningún ingrediente está por debajo de su mínimo.</p>'}
    </div>

    <div class="panel inv-panel">
      <div class="panel-head"><h3>📦 Ingredientes</h3></div>
      <div data-inv-list>${items.map(itemRow).join('')}</div>
    </div>

    <div class="panel inv-panel">
      <h3>🍽️ Recetas</h3>
      <p class="muted small" style="margin-top:0">Cuánto se descuenta por cada <strong>producto</strong> (ej. vaso, base) y por cada <strong>opción o topping</strong> que elige el cliente. Se multiplica por la cantidad del pedido.</p>
      <details class="inv-recipes" open><summary>Productos</summary>
        ${products.map((p) => recipeRow(`p${p.id}`, p.name)).join('')}
      </details>
      ${groups.map((g) => `
        <details class="inv-recipes"><summary>${esc(g.name)} <span class="muted small">(${g.toppings.filter((t) => data.recipes[`t${t.id}`]?.length).length}/${g.toppings.length} con receta)</span></summary>
          ${g.toppings.map((t) => recipeRow(`t${t.id}`, t.name, g.name)).join('')}
        </details>`).join('')}
    </div>

    <div class="panel inv-panel" data-hide-on-search>
      <h3>⚙️ Opciones</h3>
      <label class="check-field"><input type="checkbox" data-inv-setting="inventory_alerts" ${settings.inventory_alerts === '1' ? 'checked' : ''}>
        <span>🔔 Avisarme al celular cuando un ingrediente baje de su mínimo <span class="muted small">(usa los canales de Ajustes → 🔔 Avisos)</span></span></label>
      <label class="check-field"><input type="checkbox" data-inv-setting="inventory_auto_disable" ${settings.inventory_auto_disable === '1' ? 'checked' : ''}>
        <span>🚫 Ocultar del menú lo que no alcance a prepararse <span class="muted small">(cuando un ingrediente se acaba, sus productos y toppings aparecen como agotados para clientes y meseros)</span></span></label>
      <p class="hint">Activa "ocultar" solo cuando ya hayas capturado tus existencias reales con <strong>Conteo</strong>; si no, lo que tenga existencia 0 dejaría de mostrarse.</p>
      ${items.length ? '<button class="btn btn-ghost btn-sm" data-seed style="margin-top:8px">✨ Agregar los toppings nuevos del menú</button>' : ''}
    </div>

    <div class="panel inv-panel" data-hide-on-search>
      <h3>🕑 Movimientos recientes</h3>
      ${data.movements.length ? `<div class="inv-moves">${data.movements.slice(0, 40).map((m) => {
        const it = byId.get(m.item_id);
        return `<div class="inv-move">
          <span class="muted small">${new Date(m.at).toLocaleString('es-MX', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })}</span>
          <span>${MOV_LABEL[m.type] || esc(m.type)}${m.order_id ? ` #${m.order_id}` : ''}</span>
          <span class="grow">${esc(it?.name || '(eliminado)')}${m.note ? ` <span class="muted small">· ${esc(m.note)}</span>` : ''}</span>
          <strong class="${m.qty < 0 ? 'neg' : 'pos'}">${m.qty > 0 ? '+' : ''}${fmtQty(m.qty, it?.unit || '')}</strong>
        </div>`;
      }).join('')}</div>` : '<p class="muted small">Aún no hay movimientos.</p>'}
    </div>`}`;

  /* ---------- acciones ---------- */
  const itemFields = (isNew, unit = 'g') => [
    { name: 'name', label: 'Nombre', placeholder: 'Ej. Granola, Fresa, Vaso grande' },
    { name: 'unit', label: 'Unidad en que lo manejas', type: 'select', options: data.units.map((u) => ({ value: u, label: data.unit_labels?.[u] || u })),
      hint: 'Líquidos (leche, miel, jarabes): ml o L. Sólidos: g o kg. Vasos, tapas, cucharas: piezas. En las recetas puedes usar ml aunque lo compres en L (o g y kg).' },
    ...(isNew ? [{ name: 'stock', label: 'Existencia actual', type: 'number', step: 'any', hint: 'Cuánto tienes hoy. Puedes dejarlo en 0 y capturarlo después con Conteo.' }] : []),
    { name: 'min_stock', label: 'Avisarme cuando baje de', type: 'number', step: 'any', hint: `Cantidad mínima (en ${unit}). 0 = no avisar.` },
    { name: 'par', label: 'Cantidad ideal al rellenar', type: 'number', step: 'any', hint: 'Lo que te gusta tener lleno. Se usa para sugerir cuánto comprar.' },
    { name: 'cost', label: 'Costo por unidad (opcional)', type: 'number', step: 'any', hint: `Cuánto te cuesta 1 ${unit}. Se calcula solo si capturas el costo total al registrar una compra.` },
    { name: 'supplier', label: 'Proveedor (opcional)', placeholder: 'Ej. Costco, Central de abastos' },
    { name: 'disposable', label: '🥡 Es desechable (vaso, tapa, bowl para llevar, cuchara, bolsa…)', type: 'checkbox',
      hint: 'En pedidos para comer aquí no se descuenta, porque se usan platos y vasos del local.' },
    ...(isNew ? [] : [{ name: 'active', label: 'Activo', type: 'checkbox' }]),
  ];
  const editItem = (i) => openForm({
    title: i ? `Editar ${i.name}` : 'Nuevo ingrediente',
    fields: itemFields(!i, i?.unit),
    values: i || { unit: 'g', stock: 0, min_stock: 0, par: 0, cost: 0 },
    onSubmit: async (v) => { await A(i ? `/inventory/items/${i.id}` : '/inventory/items', { method: i ? 'PUT' : 'POST', body: v }); renderInventory(); },
    onDelete: i ? async () => { await A(`/inventory/items/${i.id}`, { method: 'DELETE' }); renderInventory(); } : null,
    deleteConfirm: '¿Eliminar este ingrediente? También se quita de las recetas.',
  });
  const movement = (type, i) => {
    if (type === 'compra') return purchaseForm({ ...i, units: data.unit_families?.[i.unit] || [i.unit] }, items, renderInventory);
    const titles = { compra: `📥 Entrada de ${i.name}`, merma: `🗑️ Merma de ${i.name}`, conteo: `🔢 Conteo de ${i.name}` };
    const fields = type === 'compra' ? [
      { name: 'qty', label: `¿Cuánto llegó? (${i.unit})`, type: 'number', step: 'any', hint: `Ahora tienes ${fmtQty(i.stock, i.unit)}.${i.to_buy ? ` Sugerido: ${fmtQty(i.to_buy, i.unit)}.` : ''}` },
      { name: 'total_cost', label: 'Costo total de la compra (opcional)', type: 'number', step: '0.01', hint: 'Si lo pones, se calcula el costo por unidad.' },
      { name: 'note', label: 'Nota (opcional)', placeholder: 'Ej. Costco, factura 123' },
    ] : type === 'merma' ? [
      { name: 'qty', label: `¿Cuánto se tiró? (${i.unit})`, type: 'number', step: 'any', hint: `Ahora tienes ${fmtQty(i.stock, i.unit)}.` },
      { name: 'note', label: 'Motivo', placeholder: 'Ej. se echó a perder, se cayó' },
    ] : [
      { name: 'qty', label: `¿Cuánto hay en realidad? (${i.unit})`, type: 'number', step: 'any', hint: `El sistema dice ${fmtQty(i.stock, i.unit)}. La diferencia se registra como ajuste.` },
      { name: 'note', label: 'Nota (opcional)', placeholder: 'Ej. conteo de cierre' },
    ];
    openForm({
      title: titles[type], fields, values: type === 'compra' && i.to_buy ? { qty: i.to_buy } : {},
      submitLabel: type === 'compra' ? 'Registrar entrada' : type === 'merma' ? 'Registrar merma' : 'Guardar conteo',
      onSubmit: async (v) => {
        await A(`/inventory/items/${i.id}/movements`, { method: 'POST', body: { type, ...v } });
        toast(type === 'compra' ? `✓ Entrada registrada: ${i.name}` : type === 'merma' ? '✓ Merma registrada' : '✓ Conteo guardado');
        renderInventory();
      },
    });
  };

  const shoppingText = () => {
    const bySupplier = new Map();
    for (const i of refill) {
      const k = i.supplier || '';
      if (!bySupplier.has(k)) bySupplier.set(k, []);
      bySupplier.get(k).push(i);
    }
    const L = [`🛒 Lista de compras · ${settings.business_name || ''} · ${new Date().toLocaleDateString('es-MX', { day: 'numeric', month: 'long' })}`];
    for (const [sup, list] of bySupplier) {
      L.push('');
      if (sup) L.push(`*${sup}*`);
      for (const i of list) L.push(`• ${i.name}: ${i.to_buy ? fmtQty(i.to_buy, i.unit) : 'rellenar'} (quedan ${fmtQty(i.stock, i.unit)})`);
    }
    return L.join('\n');
  };

  bindInvHead();
  $$('[data-new-item]', view).forEach((b) => b.addEventListener('click', () => editItem(null)));
  $$('[data-edit-item]', view).forEach((b) => b.addEventListener('click', () => editItem(byId.get(Number(b.dataset.editItem)))));
  $$('[data-mov]', view).forEach((b) => b.addEventListener('click', () => movement(b.dataset.mov, byId.get(Number(b.dataset.item)))));
  $$('[data-recipe]', view).forEach((b) => b.addEventListener('click', () => editRecipe(b.dataset.recipe, b.dataset.recipeName, data, items, renderInventory)));
  $$('[data-seed]', view).forEach((b) => b.addEventListener('click', async () => {
    b.disabled = true;
    try {
      const r = await A('/inventory/seed', { method: 'POST' });
      toast(r.created ? `✓ Se crearon ${r.created} ingredientes con su receta` : 'No había toppings nuevos que agregar', 3500);
      renderInventory();
    } catch (e) { b.disabled = false; toast(e.message, 4000); }
  }));
  $('[data-copy-list]', view)?.addEventListener('click', () => copy(shoppingText(), '📋 Lista de compras copiada'));
  const wa = $('[data-wa-list]', view);
  if (wa) wa.href = `https://wa.me/?text=${encodeURIComponent(shoppingText())}`;
  const search = $('[data-inv-search]', view);
  const applySearch = () => {
    invSearch = search.value.trim().toLowerCase();
    const q = fold(invSearch);
    const hit = (t) => !q || fold(t).includes(q);
    $$('[data-hide-on-search]', view).forEach((el) => { el.hidden = !!q; });
    let nItems = 0;
    $$('[data-inv-list] .inv-row', view).forEach((r) => { const ok = hit(r.dataset.search); r.classList.toggle('hidden', !ok); nItems += ok; });
    // Recetas: por nombre del producto/opción o por ingrediente que usan
    let nRecipes = 0;
    $$('.inv-recipes', view).forEach((d) => {
      let any = 0;
      $$('[data-find]', d).forEach((r) => { const ok = hit(r.dataset.find); r.classList.toggle('hidden', !ok); any += ok; });
      nRecipes += any;
      d.hidden = !!q && !any;
      if (q && any) d.open = true;
    });
    $('[data-inv-found]', view).textContent = q ? `${nItems} ${nItems === 1 ? 'ingrediente' : 'ingredientes'} · ${nRecipes} ${nRecipes === 1 ? 'receta' : 'recetas'}` : '';
  };
  // El buscador se queda pegado justo debajo de la barra de arriba
  view.style.setProperty('--sticky-top', `${$('.topbar')?.offsetHeight || 0}px`);
  search?.addEventListener('input', applySearch);
  if (search && invSearch) applySearch();
  $$('[data-inv-setting]', view).forEach((input) => input.addEventListener('change', async () => {
    try {
      settings = await A('/settings', { method: 'PUT', body: { [input.dataset.invSetting]: input.checked ? '1' : '0' } });
      toast('✓ Guardado');
    } catch (e) { input.checked = !input.checked; toast(e.message, 4000); }
  }));
}

/* -------------------------------- Compras -------------------------------- */

const MONTHS_ES = ['ene', 'feb', 'mar', 'abr', 'may', 'jun', 'jul', 'ago', 'sep', 'oct', 'nov', 'dic'];
const MONTHS_LONG = ['enero', 'febrero', 'marzo', 'abril', 'mayo', 'junio', 'julio', 'agosto', 'septiembre', 'octubre', 'noviembre', 'diciembre'];
const monthLabel = (ym, long = false) => { const [y, m] = ym.split('-').map(Number); return `${(long ? MONTHS_LONG : MONTHS_ES)[m - 1]} ${long ? y : String(y).slice(2)}`; };
const dayLabel = (d) => { const [, m, dd] = d.split('-').map(Number); return `${dd} ${MONTHS_ES[m - 1]}`; };
const PER = { kg: 'kg', L: 'litro', pz: 'pieza', porción: 'porción' };
const localToday = () => { const d = new Date(); d.setMinutes(d.getMinutes() - d.getTimezoneOffset()); return d.toISOString().slice(0, 10); };
let purMonth = null;
let purItem = null;
let purRange = 12;

/** Precio promedio ponderado (por kg / L / pieza) de un grupo de compras. */
function avgPrice(list) {
  const priced = list.filter((p) => p.price_base > 0 && p.total_cost > 0);
  if (!priced.length) return null;
  const total = priced.reduce((a, p) => a + p.total_cost, 0);
  const qty = priced.reduce((a, p) => a + p.total_cost / p.price_base, 0);
  return qty ? total / qty : null;
}
const pct = (a, b) => (a && b ? Math.round(((b - a) / a) * 1000) / 10 : null);
const changeChip = (c) => (c === null ? '<span class="muted small">—</span>'
  : c > 0 ? `<span class="m-chip m-low">▲ ${c}%</span>` : c < 0 ? `<span class="m-chip m-good">▼ ${Math.abs(c)}%</span>` : '<span class="m-chip">= 0%</span>');

/**
 * Formulario de compra. item = ingrediente fijo (desde "+ Entrada") o null para elegirlo.
 * items: [{ id, name, unit, units, supplier, to_buy?, stock? }]
 */
function purchaseForm(item, items, onDone) {
  const pick = !item;
  const first = item || items[0];
  if (!first) return toast('Primero crea ingredientes en 📦 Existencias', 4000);
  const unitsOf = (it) => it.units || [it.unit];
  const fields = [
    ...(pick ? [{ name: 'item_id', label: 'Producto', type: 'select', options: items.map((i) => ({ value: i.id, label: i.name })) }] : []),
    { name: 'date', label: 'Fecha de compra', type: 'date' },
    { name: 'qty', label: '¿Cuánto compraste?', type: 'number', step: 'any', hint: item?.stock !== undefined ? `Ahora tienes ${fmtQty(item.stock, item.unit)}.${item.to_buy ? ` Sugerido: ${fmtQty(item.to_buy, item.unit)}.` : ''}` : '' },
    { name: 'unit', label: 'Unidad', type: 'select', options: unitsOf(first).map((u) => ({ value: u, label: u })) },
    { name: 'total_cost', label: 'Costo total que pagaste', type: 'number', step: '0.01', hint: '<span data-price-preview>Escribe cantidad y costo para ver el precio por kilo / litro / pieza.</span>' },
    { name: 'supplier', label: 'Proveedor (opcional)', placeholder: 'Ej. Costco, Central de abastos' },
    { name: 'note', label: 'Nota (opcional)', placeholder: 'Ej. marca, factura 123' },
    { name: 'add_stock', label: 'Sumar a la existencia del inventario', type: 'checkbox', hint: 'Desmárcalo si solo estás capturando una compra pasada para el historial de precios.' },
  ];
  openForm({
    title: item ? `📥 Compra de ${item.name}` : '📥 Registrar compra',
    fields,
    values: { item_id: first.id, date: localToday(), unit: first.unit, supplier: first.supplier || '', add_stock: true, ...(item?.to_buy ? { qty: item.to_buy } : {}) },
    submitLabel: 'Registrar compra',
    onSubmit: async (v) => {
      const id = pick ? Number(v.item_id) : item.id;
      await A(`/inventory/items/${id}/movements`, { method: 'POST', body: { type: 'compra', ...v } });
      toast(`✓ Compra registrada: ${(items.find((i) => i.id === id) || item).name}`);
      onDone?.();
    },
  });
  const form = document.querySelector('.sheet form');
  if (!form) return;
  if (pick) ingredientPicker(form.elements.item_id);
  const cur = () => (pick ? items.find((i) => i.id === Number(form.elements.item_id.value)) : item) || first;
  const preview = () => {
    const it = cur();
    const qty = Number(form.elements.qty.value);
    const cost = Number(form.elements.total_cost.value);
    const box = $('[data-price-preview]', form);
    if (!(qty > 0 && cost > 0)) { box.textContent = 'Escribe cantidad y costo para ver el precio por kilo / litro / pieza.'; return; }
    const u = form.elements.unit.value;
    const base = { g: 'kg', kg: 'kg', ml: 'L', L: 'L' }[it.unit] || it.unit;
    const qBase = base === 'kg' || base === 'L' ? convertQty(qty, u, base) : qty;
    box.innerHTML = `= <strong>${money(cost / qBase)} por ${PER[base] || base}</strong>`;
  };
  form.addEventListener('input', preview);
  if (pick) form.elements.item_id.addEventListener('change', () => {
    const it = cur();
    form.elements.unit.innerHTML = unitsOf(it).map((u) => `<option ${u === it.unit ? 'selected' : ''}>${u}</option>`).join('');
    if (!form.elements.supplier.value && it.supplier) form.elements.supplier.value = it.supplier;
    preview();
  });
}

async function renderPurchases() {
  const data = await A('/inventory/purchases?months=13');
  const all = data.purchases;
  const months = [...data.months].reverse(); // más reciente primero
  if (!purMonth || !data.months.includes(purMonth)) purMonth = months[0];
  const prevMonth = data.months[data.months.indexOf(purMonth) - 1] || null;
  const inMonth = all.filter((p) => p.date.startsWith(purMonth));
  const inPrev = prevMonth ? all.filter((p) => p.date.startsWith(prevMonth)) : [];
  const spent = inMonth.reduce((a, p) => a + (p.total_cost || 0), 0);
  const spentPrev = inPrev.reduce((a, p) => a + (p.total_cost || 0), 0);

  // Variación por producto: promedio del mes contra el mes anterior (o la última compra antes del mes)
  const ids = [...new Set(inMonth.map((p) => p.item_id))];
  const variation = ids.map((id) => {
    const mine = inMonth.filter((p) => p.item_id === id).sort((a, b) => a.date.localeCompare(b.date));
    const now = avgPrice(mine);
    const prevList = inPrev.filter((p) => p.item_id === id);
    let before = avgPrice(prevList);
    let beforeLabel = prevMonth ? monthLabel(prevMonth) : '';
    if (before === null) {
      const older = all.filter((p) => p.item_id === id && p.date < `${purMonth}-01` && p.price_base > 0)[0];
      if (older) { before = older.price_base; beforeLabel = dayLabel(older.date); }
    }
    const pricedMine = mine.filter((p) => p.price_base > 0);
    return {
      id, name: mine.at(-1).item_name, base: mine.at(-1).base_unit, n: mine.length,
      now, before, beforeLabel, change: pct(before, now),
      firstLast: pricedMine.length > 1 ? pct(pricedMine[0].price_base, pricedMine.at(-1).price_base) : null,
      spent: mine.reduce((a, p) => a + (p.total_cost || 0), 0),
    };
  }).sort((a, b) => Math.abs(b.change ?? 0) - Math.abs(a.change ?? 0));
  const up = variation.filter((v) => v.change > 0).length;
  const down = variation.filter((v) => v.change < 0).length;

  // Productos con precio para la gráfica
  const chartItems = [...new Map(all.filter((p) => p.price_base > 0).map((p) => [p.item_id, p.item_name])).entries()]
    .sort((a, b) => a[1].localeCompare(b[1]));
  if (!chartItems.some(([id]) => id === purItem)) purItem = chartItems[0]?.[0] ?? null;

  view.innerHTML = `
    <div class="view-head"><h2>Compras</h2><button class="btn" data-new-purchase>+ Registrar compra</button></div>
    <div class="filters cost-range"><select class="input pur-month" data-pur-month>
      ${months.map((m) => `<option value="${m}" ${m === purMonth ? 'selected' : ''}>${monthLabel(m, true)}</option>`).join('')}
    </select></div>
    <div class="stats">
      <div class="stat"><small>Gastado en ${monthLabel(purMonth)}</small><strong>${money(spent)}</strong></div>
      <div class="stat"><small>Contra ${prevMonth ? monthLabel(prevMonth) : 'mes anterior'}</small><strong>${spentPrev ? `${pct(spentPrev, spent) > 0 ? '+' : ''}${pct(spentPrev, spent)}%` : '—'}</strong></div>
      <div class="stat"><small>Compras</small><strong>${inMonth.length}</strong></div>
      <div class="stat"><small>Subieron / bajaron</small><strong>▲${up} · ▼${down}</strong></div>
    </div>
    ${!all.length ? `<div class="panel inv-onboard"><h3>🧾 Historial de compras</h3><ol>
      <li>Cada vez que compres, registra la compra con <strong>+ Registrar compra</strong> (o con <strong>+ Entrada</strong> en Existencias): fecha, cantidad, unidad y lo que pagaste.</li>
      <li>Se calcula solo el <strong>precio por kilo, litro o pieza</strong>, se suma a tu inventario y se actualiza el costo de tus productos.</li>
      <li>Al final del mes verás qué subió o bajó de precio, y las gráficas de 3, 6 y 12 meses.</li></ol>
      <p class="hint">¿Tienes tickets de meses pasados? Captúralos con su fecha y desmarca "Sumar a la existencia" para que solo cuenten en el historial.</p></div>` : ''}

    ${variation.length ? `<div class="panel inv-panel"><h3>📊 Variación de precios · ${monthLabel(purMonth, true)}</h3>
      <p class="muted small" style="margin-top:0">Precio promedio del mes contra el mes anterior (o tu última compra antes de este mes).</p>
      <div class="cost-table pur-var">
        <div class="cost-tr th"><span>Producto</span><span>Antes</span><span>Ahora</span><span>Cambio</span></div>
        ${variation.map((v) => `<div class="cost-tr"><span>${esc(v.name)} <span class="muted small">${v.n} ${v.n === 1 ? 'compra' : 'compras'}${v.firstLast ? ` · en el mes ${v.firstLast > 0 ? '+' : ''}${v.firstLast}%` : ''}</span></span>
          <span>${v.before ? `${money(v.before)}<br><span class="muted small">${esc(v.beforeLabel)}</span>` : '<span class="muted small">primera vez</span>'}</span>
          <span>${v.now ? `${money(v.now)}<br><span class="muted small">por ${PER[v.base] || v.base}</span>` : '—'}</span>
          <span>${changeChip(v.change)}</span></div>`).join('')}
      </div></div>` : ''}

    ${chartItems.length ? `<div class="panel inv-panel"><div class="panel-head"><h3>📈 Precio en el tiempo</h3>
        <div class="filters">${[[3, 'Trimestral'], [6, 'Semestral'], [12, 'Anual']].map(([n, l]) => `<button class="chip${purRange === n ? ' active' : ''}" data-pur-range="${n}">${l}</button>`).join('')}</div></div>
      <select class="input pur-item" data-pur-item>${chartItems.map(([id, n]) => `<option value="${id}" ${id === purItem ? 'selected' : ''}>${esc(n)}</option>`).join('')}</select>
      <div class="pur-summary" data-pur-summary></div>
      <div class="pur-chart" data-pur-chart></div>
    </div>` : ''}

    <div class="panel inv-panel"><h3>🧾 Compras de ${monthLabel(purMonth, true)}</h3>
      ${inMonth.length ? `<div class="pur-list">${inMonth.map((p) => `<div class="pur-row">
        <div class="pur-date">${dayLabel(p.date)}</div>
        <div class="grow"><strong>${esc(p.item_name)}</strong> <span class="muted">· ${fmtQty(p.qty, p.unit)}</span>
          <div class="muted small">${p.supplier ? esc(p.supplier) : ''}${p.note ? `${p.supplier ? ' · ' : ''}${esc(p.note)}` : ''}</div></div>
        <div class="pur-money">${p.total_cost !== null ? `<strong>${money(p.total_cost)}</strong>` : '<span class="muted">sin costo</span>'}
          ${p.price_base ? `<div class="muted small">${money(p.price_base)}/${p.base_unit}</div>` : ''}</div>
        <button class="icon-btn" data-del-purchase="${p.id}" aria-label="Borrar compra">×</button>
      </div>`).join('')}</div>` : '<p class="muted small">No hay compras registradas en este mes.</p>'}
    </div>`;

  bindInvHead();
  const reload = () => renderPurchases();
  $('[data-new-purchase]', view).addEventListener('click', () => purchaseForm(null, data.items, reload));
  $('[data-pur-month]', view).addEventListener('change', (e) => { purMonth = e.target.value; reload(); });
  $$('[data-pur-range]', view).forEach((b) => b.addEventListener('click', () => {
    purRange = Number(b.dataset.purRange);
    $$('[data-pur-range]', view).forEach((x) => x.classList.toggle('active', x === b));
    drawPriceChart(all, data.months);
  }));
  $('[data-pur-item]', view)?.addEventListener('change', (e) => { purItem = Number(e.target.value); drawPriceChart(all, data.months); });
  ingredientPicker($('[data-pur-item]', view));
  $$('[data-del-purchase]', view).forEach((b) => b.addEventListener('click', async () => {
    if (!confirm('¿Borrar esta compra del historial? La existencia del inventario no cambia (si hace falta, corrígela con Conteo).')) return;
    try { await A(`/inventory/purchases/${b.dataset.delPurchase}`, { method: 'DELETE' }); toast('✓ Compra borrada'); reload(); } catch (e) { toast(e.message, 4000); }
  }));
  if (chartItems.length) drawPriceChart(all, data.months);
}

/** Gráfica de línea: precio promedio por mes del producto elegido (trimestral, semestral o anual). */
function drawPriceChart(all, monthsAll) {
  const box = $('[data-pur-chart]', view);
  const sum = $('[data-pur-summary]', view);
  if (!box) return;
  const months = monthsAll.slice(-purRange);
  const mine = all.filter((p) => p.item_id === purItem && p.price_base > 0);
  const base = mine[0]?.base_unit || '';
  const pts = months.map((m, i) => {
    const list = mine.filter((p) => p.date.startsWith(m));
    const avg = avgPrice(list);
    return { m, i, avg, n: list.length, min: list.length ? Math.min(...list.map((p) => p.price_base)) : null, max: list.length ? Math.max(...list.map((p) => p.price_base)) : null };
  });
  const have = pts.filter((p) => p.avg !== null);
  if (!have.length) {
    sum.innerHTML = '';
    box.innerHTML = `<p class="muted small">Sin compras de este producto en los últimos ${purRange} meses.</p>`;
    return;
  }
  const firstP = have[0], lastP = have.at(-1);
  const ch = have.length > 1 ? pct(firstP.avg, lastP.avg) : null;
  const vals = have.flatMap((p) => [p.min, p.max, p.avg]);
  sum.innerHTML = have.length > 1
    ? `De <strong>${money(firstP.avg)}</strong> (${monthLabel(firstP.m)}) a <strong>${money(lastP.avg)}</strong> (${monthLabel(lastP.m)}) por ${PER[base] || base} ${changeChip(ch)}
       <span class="muted small">· mínimo ${money(Math.min(...vals))} · máximo ${money(Math.max(...vals))}</span>`
    : `<strong>${money(lastP.avg)}</strong> por ${PER[base] || base} en ${monthLabel(lastP.m)} <span class="muted small">· registra más compras para ver la tendencia</span>`;

  const W = Math.max(280, box.clientWidth), H = 220, L = 52, R = 14, T = 14, B = 28;
  let lo = Math.min(...vals), hi = Math.max(...vals);
  const pad = (hi - lo) * 0.15 || hi * 0.1 || 1;
  lo = Math.max(0, lo - pad); hi += pad;
  const step = (() => { const raw = (hi - lo) / 4; const p = 10 ** Math.floor(Math.log10(raw)); return [1, 2, 2.5, 5, 10].map((k) => k * p).find((s) => s >= raw); })();
  lo = Math.floor(lo / step) * step; hi = Math.ceil(hi / step) * step;
  const x = (i) => L + (months.length === 1 ? (W - L - R) / 2 : (i * (W - L - R)) / (months.length - 1));
  const y = (v) => T + (1 - (v - lo) / (hi - lo || 1)) * (H - T - B);
  const ticks = []; for (let v = lo; v <= hi + step / 2; v += step) ticks.push(v);
  const path = have.map((p, k) => `${k ? 'L' : 'M'}${x(p.i).toFixed(1)},${y(p.avg).toFixed(1)}`).join(' ');
  const colW = (W - L - R) / Math.max(1, months.length - 1);
  const showLabel = (i) => months.length <= 6 || i % 2 === (months.length - 1) % 2;

  box.innerHTML = `
    <svg width="${W}" height="${H}" role="img" aria-label="Precio por ${PER[base] || base} de ${esc(mine[0]?.item_name || '')}, últimos ${purRange} meses">
      ${ticks.map((v) => `<line x1="${L}" x2="${W - R}" y1="${y(v)}" y2="${y(v)}" class="pc-grid"/><text x="${L - 8}" y="${y(v) + 4}" class="pc-ax" text-anchor="end">${money(v).replace(/\.00$/, '')}</text>`).join('')}
      ${months.map((m, i) => (showLabel(i) ? `<text x="${i === months.length - 1 && months.length > 1 ? W - 2 : x(i)}" y="${H - 8}" class="pc-ax" text-anchor="${i === months.length - 1 && months.length > 1 ? 'end' : 'middle'}">${monthLabel(m)}</text>` : '')).join('')}
      ${have.filter((p) => p.n > 1 && p.max > p.min).map((p) => `<line x1="${x(p.i)}" x2="${x(p.i)}" y1="${y(p.max)}" y2="${y(p.min)}" class="pc-range"/>`).join('')}
      <path d="${path}" class="pc-line"/>
      <line class="pc-cross" y1="${T}" y2="${H - B}" x1="0" x2="0" style="display:none"/>
      ${have.map((p) => `<circle cx="${x(p.i)}" cy="${y(p.avg)}" r="5" class="pc-dot"/>`).join('')}
      ${months.map((m, i) => `<rect x="${x(i) - colW / 2}" y="${T}" width="${colW}" height="${H - T - B}" fill="transparent" data-i="${i}"/>`).join('')}
    </svg>
    <div class="pc-tip" hidden></div>`;
  const tip = $('.pc-tip', box);
  const cross = $('.pc-cross', box);
  const show = (i) => {
    const p = pts[i];
    cross.style.display = '';
    cross.setAttribute('x1', x(i)); cross.setAttribute('x2', x(i));
    tip.hidden = false;
    tip.innerHTML = `<strong>${monthLabel(p.m, true)}</strong><br>${p.avg !== null
      ? `${money(p.avg)} por ${PER[base] || base}<br><span class="muted">${p.n} ${p.n === 1 ? 'compra' : 'compras'}${p.n > 1 && p.max > p.min ? ` · ${money(p.min)} – ${money(p.max)}` : ''}</span>`
      : '<span class="muted">Sin compras</span>'}`;
    const left = Math.min(W - tip.offsetWidth - 4, Math.max(4, x(i) - tip.offsetWidth / 2));
    tip.style.left = `${left}px`;
  };
  $$('rect[data-i]', box).forEach((r) => {
    r.addEventListener('mouseenter', () => show(Number(r.dataset.i)));
    r.addEventListener('click', () => show(Number(r.dataset.i)));
  });
  $('svg', box).addEventListener('mouseleave', () => { tip.hidden = true; cross.style.display = 'none'; });
}

/* --------------------------- Costos y ganancia --------------------------- */

const marginClass = (m) => (m === null ? '' : m >= 65 ? 'm-good' : m >= 50 ? 'm-ok' : 'm-low');
const marginChip = (m) => (m === null ? '<span class="muted small">—</span>' : `<span class="m-chip ${marginClass(m)}">${m}%</span>`);

async function renderCosts() {
  const data = await A(`/inventory/costs?days=${costDays}`);
  const sales = data.sales;
  const withData = data.products.filter((p) => p.has_any);
  const best = [...withData].sort((a, b) => (b.margin ?? -1) - (a.margin ?? -1));

  const lineList = (lines) => lines.map((l) => `<div class="cost-line"><span>${esc(l.name)} <span class="muted">${fmtQty(convertQty(l.qty, l.unit, l.display_unit), l.display_unit)}</span></span><span>${money(l.cost)}</span></div>`).join('');
  const productCard = (p) => `
    <details class="cost-card ${p.active ? '' : 'inactive'}">
      <summary>
        <div class="cost-head">
          <div class="grow"><div class="name">${esc(p.name)}${p.active ? '' : ' <span class="muted small">(oculto)</span>'}</div>
            <div class="sub">${p.has_any ? `${p.cost.min !== p.cost.max ? `Entre ${money(p.cost.min)} y ${money(p.cost.max)} según lo que elijan` : 'Costo fijo'}` : 'Sin recetas todavía'}</div></div>
          <div class="cost-nums">
            <span><small>Precio</small>${money(p.price)}</span>
            <span><small>Costo</small>${p.has_any ? money(p.cost.typical) : '—'}</span>
            <span><small>Ganancia</small><strong>${p.has_any ? money(p.profit) : '—'}</strong></span>
            ${p.has_any ? marginChip(p.margin) : '<span></span>'}
          </div>
        </div>
        ${p.warnings.length ? `<div class="cost-warn">⚠️ ${p.warnings.map(esc).join(' · ')}</div>` : ''}
      </summary>
      <div class="cost-body">
        <div class="cost-sec"><div class="cost-sec-head"><strong>Producto</strong> <span class="muted small">vaso, tapa, cuchara, base fija…</span>
          <button class="btn btn-ghost btn-sm" data-cost-recipe="p${p.id}" data-name="${esc(p.name)}">🧾 Receta</button></div>
          ${p.own.lines.length ? lineList(p.own.lines) : '<p class="muted small">Sin receta propia.</p>'}
          <div class="cost-line total"><span>Subtotal</span><span>${money(p.own.cost)}</span></div>
        </div>
        ${p.groups.filter((g) => g.required).map((g) => `
        <div class="cost-sec"><div class="cost-sec-head"><strong>${esc(g.name)}</strong> <span class="muted small">elige ${g.min_select} · promedio ${money(g.avg)}</span></div>
          ${g.options.map((o) => `<div class="cost-line">
            <span>${esc(o.name)} ${o.has_recipe ? `<span class="muted small">${o.specific ? '· receta de este producto' : '· receta general'}</span>` : '<span class="m-chip m-low">sin receta</span>'}</span>
            <span>${o.has_recipe ? money(o.cost) : ''} <button class="btn btn-ghost btn-sm" data-cost-recipe="p${p.id}t${o.id}" data-fallback="t${o.id}" data-name="${esc(`${o.name} en ${p.name}`)}">🧾</button></span>
          </div>`).join('')}
          <p class="hint">Usa 🧾 para poner el gramaje de cada sabor <strong>en este producto</strong> (ej. la base del bowl chico usa menos que la del grande).</p>
        </div>`).join('')}
        ${p.included_count ? `
        <div class="cost-sec"><div class="cost-sec-head"><strong>${p.included_count} opciones incluidas</strong> <span class="muted small">toppings, spreads y frutas</span></div>
          <div class="cost-line"><span>Promedio (${p.included_count} × ${money(p.included_cost / p.included_count)})</span><span>${money(p.included_cost)}</span></div>
          <p class="hint">Lo que se cobra de más por extras va aparte (ver "Extras").</p>
        </div>` : ''}
        <div class="cost-sec cost-sum">
          <div class="cost-line"><span>Precio de venta</span><span>${money(p.price)}</span></div>
          <div class="cost-line"><span>Costo típico</span><span>− ${money(p.cost.typical)}</span></div>
          <div class="cost-line total"><span>Ganancia por pieza</span><span>${money(p.profit)} ${marginChip(p.margin)}</span></div>
          ${p.cost.max !== p.cost.typical ? `<div class="cost-line muted small"><span>Si eligen lo más caro</span><span>${money(p.profit_worst)} (${p.margin_worst}%)</span></div>` : ''}
        </div>
      </div>
    </details>`;

  view.innerHTML = `
    ${invHead()}
    <div class="filters cost-range">${[[7, '7 días'], [30, '30 días'], [90, '90 días']].map(([d, l]) =>
      `<button class="chip${costDays === d ? ' active' : ''}" data-cost-days="${d}">${l}</button>`).join('')}</div>
    <div class="stats">
      <div class="stat"><small>Vendido (${sales.days} días)</small><strong>${money(sales.revenue)}</strong></div>
      <div class="stat"><small>Costo de ingredientes</small><strong>${money(sales.cost)}</strong></div>
      <div class="stat"><small>Ganancia bruta</small><strong>${money(sales.profit)}</strong></div>
      <div class="stat"><small>Margen</small><strong>${sales.margin === null ? '—' : `${sales.margin}%`}</strong></div>
    </div>
    ${!withData.length ? `<div class="panel inv-onboard"><h3>💰 Para ver tu ganancia</h3><ol>
      <li>En <strong>📦 Existencias</strong>, ponle a cada ingrediente su <strong>costo</strong> (Editar → Costo por unidad, o registra una <strong>+ Entrada</strong> con el costo total y se calcula solo).</li>
      <li>Captura las <strong>recetas</strong> (gramaje) de cada producto y opción.</li>
      <li>Aquí verás cuánto te cuesta hacer cada producto contra su precio y cuánto le ganas.</li></ol></div>` : ''}
    ${sales.uncosted_units ? `<p class="hint">⚠️ ${sales.uncosted_units} de ${sales.units} piezas vendidas no tienen receta: su costo cuenta como $0 y la ganancia real es menor.</p>` : ''}

    <div class="panel inv-panel">
      <div class="panel-head"><div><h3>🥗 Costo y ganancia por producto</h3>
        <span class="muted small">Con el costo actual de tus ingredientes. Toca un producto para ver el desglose.</span></div>
        <span class="muted small">${marginChip(70)} bien · ${marginChip(55)} regular · ${marginChip(40)} bajo</span></div>
      ${data.products.map(productCard).join('')}
    </div>

    ${best.length > 1 ? `<div class="panel inv-panel"><h3>🏆 De más a menos ganancia (%)</h3>
      ${best.map((p) => `<div class="cost-rank"><span class="grow">${esc(p.name)}</span>
        <span class="cost-bar"><span class="${marginClass(p.margin)}" style="width:${Math.max(0, Math.min(100, p.margin ?? 0))}%"></span></span>
        <span class="cost-rank-n">${money(p.profit)} · ${p.margin ?? '—'}%</span></div>`).join('')}</div>` : ''}

    ${data.extras.length ? `<div class="panel inv-panel"><h3>➕ Extras</h3>
      <p class="muted small" style="margin-top:0">Cuando el cliente pide una opción además de las incluidas: lo que cobras contra lo que te cuesta la porción.</p>
      <div class="cost-table">
        <div class="cost-tr th"><span>Opción</span><span>Cobras</span><span>Cuesta</span><span>Ganas</span></div>
        ${data.extras.map((e) => `<div class="cost-tr"><span>${esc(e.name)} <span class="muted small">${esc(e.group)}</span></span>
          <span>${money(e.price)}</span><span>${e.has_recipe ? money(e.cost) : '<span class="muted">sin receta</span>'}</span>
          <span>${e.has_recipe ? `${money(e.profit)} ${marginChip(e.margin)}` : ''}</span></div>`).join('')}
      </div></div>` : ''}

    <div class="panel inv-panel"><h3>📈 Lo que ya vendiste · últimos ${sales.days} días</h3>
      <p class="muted small" style="margin-top:0">${sales.orders} pedidos · ${sales.units} piezas. Calculado con los costos de hoy (incluye lo que cobraste por extras; no incluye envío).</p>
      ${sales.products.length ? `<div class="cost-table sales">
        <div class="cost-tr th"><span>Producto</span><span>Piezas</span><span>Vendido</span><span>Costo</span><span>Ganancia</span></div>
        ${sales.products.map((x) => `<div class="cost-tr"><span>${esc(x.name)}</span><span>${x.units}</span><span>${money(x.revenue)}</span><span>${money(x.cost)}</span>
          <span><strong>${money(x.profit)}</strong> ${marginChip(x.margin)}</span></div>`).join('')}
      </div>` : '<p class="muted small">Aún no hay ventas en este periodo.</p>'}
    </div>`;

  bindInvHead();
  $$('[data-cost-days]', view).forEach((b) => b.addEventListener('click', () => { costDays = Number(b.dataset.costDays); renderCosts(); }));
  $$('[data-cost-recipe]', view).forEach((b) => b.addEventListener('click', (e) => {
    e.preventDefault();
    openRecipe(b.dataset.costRecipe, b.dataset.name, renderCosts, b.dataset.fallback);
  }));
}

/** Abre la receta de un producto (p12) u opción (t34) desde cualquier pestaña. */
async function openRecipe(key, name, onSaved, fallback) {
  try {
    const data = await A('/inventory');
    editRecipe(key, name, data, data.items, onSaved, fallback);
  } catch (e) { toast(e.message, 4000); }
}

/** Texto sin acentos ni mayúsculas para buscar ("platano" encuentra "Plátano"). */
const fold = (t) => String(t || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().trim();

/**
 * Convierte un <select> de ingredientes en un buscador: escribes y se filtra la lista.
 * El <select> original se queda (oculto) con el valor, así los formularios siguen igual.
 */
function ingredientPicker(select) {
  if (!select || select.dataset.picker) return;
  select.dataset.picker = '1';
  const opts = () => [...select.options].filter((o) => o.value !== '');
  const wrap = document.createElement('div');
  wrap.className = 'picker';
  wrap.innerHTML = `<input class="input picker-input" type="search" autocomplete="off" placeholder="🔍 Buscar ingrediente…" aria-label="Buscar ingrediente"><div class="picker-list" role="listbox" hidden></div>`;
  select.after(wrap);
  select.hidden = true;
  const input = $('input', wrap);
  const list = $('.picker-list', wrap);
  let active = 0;
  const label = () => select.selectedOptions[0]?.value ? select.selectedOptions[0].textContent : '';
  input.value = label();
  const show = () => {
    const q = fold(input.value === label() ? '' : input.value);
    const found = opts().filter((o) => !q || fold(o.textContent).includes(q));
    active = Math.min(active, Math.max(found.length - 1, 0));
    list.innerHTML = found.length
      ? found.map((o, i) => `<button type="button" role="option" class="picker-opt${i === active ? ' on' : ''}${o.value === select.value ? ' sel' : ''}" data-v="${esc(o.value)}">${esc(o.textContent)}</button>`).join('')
      : '<div class="picker-empty">Sin resultados</div>';
    list.hidden = false;
  };
  const choose = (v) => {
    select.value = v;
    input.value = label();
    list.hidden = true;
    select.dispatchEvent(new Event('input', { bubbles: true }));
    select.dispatchEvent(new Event('change', { bubbles: true }));
  };
  input.addEventListener('focus', () => { active = 0; input.select(); show(); });
  input.addEventListener('input', () => { active = 0; show(); });
  input.addEventListener('keydown', (e) => {
    const btns = $$('.picker-opt', list);
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      if (list.hidden) return show();
      active = (active + (e.key === 'ArrowDown' ? 1 : -1) + btns.length) % Math.max(btns.length, 1);
      btns.forEach((b, i) => b.classList.toggle('on', i === active));
      btns[active]?.scrollIntoView({ block: 'nearest' });
    } else if (e.key === 'Enter') {
      e.preventDefault();
      if (btns[active]) choose(btns[active].dataset.v);
    } else if (e.key === 'Escape') {
      input.value = label(); list.hidden = true;
    }
  });
  // mousedown para que el clic llegue antes de que el input pierda el foco
  list.addEventListener('mousedown', (e) => {
    const b = e.target.closest('[data-v]');
    if (b) { e.preventDefault(); choose(b.dataset.v); }
  });
  input.addEventListener('blur', () => setTimeout(() => { list.hidden = true; input.value = label(); }, 120));
}

function editRecipe(key, name, data, items, onSaved, fallback) {
  const byIdR = new Map(items.map((i) => [i.id, i]));
  const own = data.recipes[key] || [];
  const usingFallback = !own.length && fallback && data.recipes[fallback]?.length;
  let lines = (usingFallback ? data.recipes[fallback] : own).map((l) => {
    const it = byIdR.get(l.item_id);
    return it ? { item_id: l.item_id, unit: l.unit || it.unit, qty: Number(lineQty(l, it).toFixed(4)) } : { ...l };
  });
  const options = items.filter((i) => i.active !== false || lines.some((l) => l.item_id === i.id));
  const unitOf = (id) => items.find((i) => i.id === Number(id))?.unit || '';
  const unitSelect = (l) => {
    const base = unitOf(l.item_id);
    const opts = base ? data.unit_families?.[base] || [base] : [];
    if (!opts.includes(l.unit)) l.unit = base;
    return opts.length > 1
      ? `<select class="input recipe-unit" data-f="unit">${opts.map((u) => `<option ${u === l.unit ? 'selected' : ''}>${u}</option>`).join('')}</select>`
      : `<span class="muted small recipe-unit">${esc(base)}</span>`;
  };
  const sheet = openSheet(`
    <div class="sheet-title"><h2>Receta: ${esc(name)}</h2><button class="icon-btn" data-close aria-label="Cerrar">×</button></div>
    <div class="sheet-body">
      <p class="muted small" style="margin-top:0">Lo que se descuenta del inventario cada vez que se vende 1 ${/^p\d+$/.test(key) ? 'producto' : 'vez esta opción'}.</p>
      ${fallback ? `<p class="hint" style="margin-top:0">Receta solo para este producto. ${usingFallback ? 'Abajo está la receta general como punto de partida: ajústala y guarda.' : ''} Si la dejas vacía se usa la receta general de la opción.</p>` : ''}
      <div data-lines></div>
      <button class="btn btn-ghost btn-sm" data-add-line ${options.length ? '' : 'disabled'}>+ Agregar ingrediente</button>
      ${options.length ? '' : '<p class="muted small">Primero crea ingredientes en Inventario → 📦 Existencias.</p>'}
      <div class="error-msg hidden" data-error role="alert"></div>
    </div>
    <div class="sheet-foot"><button class="btn btn-lg btn-block" data-save>Guardar receta</button></div>`);
  const box = $('[data-lines]', sheet);
  const draw = () => {
    box.innerHTML = lines.length ? lines.map((l, idx) => `
      <div class="recipe-line" data-idx="${idx}">
        <select class="input" data-f="item_id">
          <option value="">Ingrediente…</option>
          ${options.map((i) => `<option value="${i.id}" ${i.id === Number(l.item_id) ? 'selected' : ''}>${esc(i.name)}</option>`).join('')}
        </select>
        <input class="input" data-f="qty" type="number" inputmode="decimal" step="any" min="0" placeholder="Cant." value="${l.qty ?? ''}">
        ${unitSelect(l)}
        <button class="icon-btn" data-remove aria-label="Quitar">×</button>
      </div>`).join('') : '<p class="muted small">Sin ingredientes: este producto no descuenta nada.</p>';
    $$('select[data-f="item_id"]', box).forEach(ingredientPicker);
  };
  draw();
  box.addEventListener('input', (e) => {
    const row = e.target.closest('.recipe-line');
    if (!row || !e.target.dataset.f) return;
    const l = lines[Number(row.dataset.idx)];
    l[e.target.dataset.f] = e.target.value;
    if (e.target.dataset.f === 'item_id') { l.unit = unitOf(e.target.value); $('.recipe-unit', row).outerHTML = unitSelect(l); }
  });
  box.addEventListener('click', (e) => {
    const b = e.target.closest('[data-remove]');
    if (!b) return;
    lines.splice(Number(b.closest('.recipe-line').dataset.idx), 1);
    draw();
  });
  $('[data-add-line]', sheet).addEventListener('click', () => { lines.push({ item_id: '', qty: '' }); draw(); $$('.recipe-line .picker-input', box).at(-1)?.focus(); });
  $('[data-save]', sheet).addEventListener('click', async (e) => {
    e.target.disabled = true;
    try {
      await A(`/inventory/recipes/${key}`, { method: 'PUT', body: { lines: lines.filter((l) => l.item_id || l.qty) } });
      closeSheet();
      toast('✓ Receta guardada');
      onSaved?.();
    } catch (ex) {
      e.target.disabled = false;
      const err = $('[data-error]', sheet);
      err.textContent = ex.message;
      err.classList.remove('hidden');
    }
  });
}

/* ========================= Notificaciones push ========================= */

const pushSupported = () => 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;

async function currentPushSub() {
  if (!pushSupported()) return null;
  const reg = await navigator.serviceWorker.getRegistration('/admin/');
  return reg ? reg.pushManager.getSubscription() : null;
}

const b64ToBytes = (b64) => Uint8Array.from(atob((b64 + '='.repeat((4 - (b64.length % 4)) % 4)).replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0));
const bytesToB64 = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

const deviceLabel = () => {
  const ua = navigator.userAgent;
  const os = /iphone|ipad/i.test(ua) ? 'iPhone' : /android/i.test(ua) ? 'Android' : /mac/i.test(ua) ? 'Mac' : /windows/i.test(ua) ? 'Windows' : 'Navegador';
  return `${os} · ${new Date().toLocaleDateString('es-MX', { day: 'numeric', month: 'short' })}`;
};

/** Pide permiso y registra este celular para recibir avisos de pedidos nuevos. */
async function enablePush() {
  if (Notification.permission === 'denied') throw new Error('Las notificaciones están bloqueadas para esta app. Actívalas en los ajustes del celular → Notificaciones.');
  const perm = await Notification.requestPermission();
  if (perm !== 'granted') throw new Error('No diste permiso para notificaciones.');
  await navigator.serviceWorker.register('/admin/sw.js', { scope: '/admin/' });
  const reg = await navigator.serviceWorker.ready;
  const { public_key: key } = await A('/push');
  let sub = await reg.pushManager.getSubscription();
  // Si cambió la llave del servidor, se vuelve a suscribir
  if (sub?.options?.applicationServerKey && bytesToB64(sub.options.applicationServerKey) !== key) { await sub.unsubscribe(); sub = null; }
  sub ||= await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: b64ToBytes(key) });
  return A('/push/subscribe', { method: 'POST', body: { subscription: sub.toJSON(), label: deviceLabel() } });
}

async function disablePush() {
  const sub = await currentPushSub();
  if (!sub) return;
  await A('/push/unsubscribe', { method: 'POST', body: { endpoint: sub.endpoint } }).catch(() => {});
  await sub.unsubscribe().catch(() => {});
}

/** Panel en Ajustes → Avisos al celular. */
async function renderPushPanel(el) {
  if (!el) return;
  const head = '<h3>📲 Avisos en este celular</h3>';
  if (!pushSupported()) {
    el.innerHTML = `${head}<p class="muted">${isIos && !isStandalone()
      ? 'En iPhone primero instala el panel: en Safari toca <strong>Compartir → Agregar a pantalla de inicio</strong>, ábrelo desde ese ícono y vuelve aquí.'
      : 'Este navegador no permite notificaciones. Usa Chrome en Android o el panel instalado en tu iPhone.'}</p>`;
    return;
  }
  let sub = null;
  let devices = 0;
  try { [sub, { devices }] = await Promise.all([currentPushSub(), A('/push')]); } catch { /* sin conexión */ }
  const on = !!sub && Notification.permission === 'granted';
  el.innerHTML = `${head}
    <p class="muted" style="margin-top:0">Te suena el celular con cada pedido nuevo (número, total y qué pidieron), aunque tengas la app cerrada. Gratis y sin configurar nada más.</p>
    <p class="small">${on ? '✅ Activados en este celular.' : Notification.permission === 'denied' ? '🚫 Bloqueados: actívalos en los ajustes del celular → Notificaciones → Macaí Admin.' : '⚪ Aún no activados en este celular.'}${devices ? ` <span class="muted">· ${devices} ${devices === 1 ? 'celular recibe' : 'celulares reciben'} avisos.</span>` : ''}</p>
    ${isIos && !isStandalone() ? '<p class="hint">En iPhone solo funcionan con el panel instalado en la pantalla de inicio (Compartir → Agregar a pantalla de inicio).</p>' : ''}
    <div style="display:flex;gap:8px;flex-wrap:wrap;margin-top:10px">
      ${on ? '<button class="btn btn-light" data-push-test>Enviar prueba</button><button class="btn btn-ghost" data-push-off>Desactivar aquí</button>'
        : '<button class="btn" data-push-on>🔔 Activar avisos aquí</button>'}
    </div>`;
  const wire = (sel, fn) => {
    const b = $(sel, el);
    b?.addEventListener('click', async () => {
      b.disabled = true;
      try { await fn(); } catch (e) { toast(e.message, 5000); } finally { renderPushPanel(el); }
    });
  };
  wire('[data-push-on]', async () => { await enablePush(); toast('✓ Avisos activados en este celular'); });
  wire('[data-push-off]', async () => { await disablePush(); toast('Avisos desactivados en este celular'); });
  wire('[data-push-test]', async () => {
    const { results } = await A('/notify/test', { method: 'POST' });
    const push = results.find((r) => r.ok && /push/i.test(r.channel));
    toast(push ? '✓ Prueba enviada: te llega en unos segundos' : (results.find((r) => !r.ok)?.error || 'No se pudo enviar'), 5000);
  });
}

/** Recordatorio en Pedidos para activar los avisos (si este celular aún no los tiene). */
async function pushNudge(el) {
  if (!el || !pushSupported() || Notification.permission === 'denied' || store.get('push_nudge_off', false)) return;
  if (await currentPushSub()) return;
  el.innerHTML = `<div class="push-nudge">
    <span>🔔 <strong>Activa los avisos</strong> para que te suene el celular con cada pedido nuevo.</span>
    <span class="push-nudge-actions"><button class="btn btn-sm" data-nudge-on>Activar</button><button class="icon-btn" data-nudge-x aria-label="Ocultar">×</button></span>
  </div>`;
  $('[data-nudge-x]', el).addEventListener('click', () => { store.set('push_nudge_off', true); el.innerHTML = ''; });
  $('[data-nudge-on]', el).addEventListener('click', async (e) => {
    e.target.disabled = true;
    try { await enablePush(); el.innerHTML = ''; toast('✓ Avisos activados en este celular'); } catch (ex) { e.target.disabled = false; toast(ex.message, 5000); }
  });
}

/* ================================= Inicio ================================= */

(async () => {
  try {
    await api('/api/admin/me');
    showApp();
  } catch {
    showLogin();
  }
})();

/* ============================ App instalable ============================ */

// "Macaí Admin" se puede instalar en el celular o la compu (manifest + service worker en /admin/)
if ('serviceWorker' in navigator) {
  window.addEventListener('load', () => navigator.serviceWorker.register('/admin/sw.js', { scope: '/admin/' }).catch(() => {}));
}

const INSTALL_SNOOZE = 'macai_admin_install_snooze';
const isStandalone = () => matchMedia('(display-mode: standalone)').matches || navigator.standalone === true;
const snoozed = () => Date.now() < Number(localStorage.getItem(INSTALL_SNOOZE) || 0);
const snooze = () => localStorage.setItem(INSTALL_SNOOZE, String(Date.now() + 14 * 86400e3)); // vuelve a ofrecerse en 14 días
let installEvent = null;

// Chrome / Android / Edge: avisan con beforeinstallprompt
window.addEventListener('beforeinstallprompt', (e) => {
  e.preventDefault();
  installEvent = e;
  if (!isStandalone() && !snoozed()) setTimeout(() => showInstallBanner(), 4000);
});
window.addEventListener('appinstalled', () => {
  installEvent = null;
  document.querySelector('.install-banner')?.remove();
  toast('¡Macaí Admin quedó instalada!');
});

// iPhone / iPad (Safari): no hay aviso automático; se explica cómo agregarla a la pantalla de inicio
const isIos = /iphone|ipad|ipod/i.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
if (isIos && !isStandalone() && !snoozed()) setTimeout(() => showInstallBanner(true), 4000);

function showInstallBanner(ios = false) {
  if (document.querySelector('.install-banner') || (!ios && !installEvent)) return;
  const el = document.createElement('div');
  el.className = 'install-banner';
  el.setAttribute('role', 'dialog');
  el.setAttribute('aria-label', 'Instalar la app');
  el.innerHTML = `<img src="/admin/icons/icon-192.png" alt="" width="44" height="44">
    <div><b>Instala Macaí Admin</b><span>${ios
      ? 'Toca <strong>Compartir</strong> ⬆️ y luego <strong>Agregar a inicio</strong>.'
      : 'Ábrela desde tu pantalla de inicio, como una app.'}</span></div>
    ${ios ? '' : '<button type="button" class="btn btn-sm" data-install>Instalar</button>'}
    <button type="button" class="install-close" data-later aria-label="Ahora no">✕</button>`;
  el.querySelector('[data-install]')?.addEventListener('click', async () => {
    el.remove();
    installEvent.prompt();
    const { outcome } = await installEvent.userChoice.catch(() => ({}));
    if (outcome !== 'accepted') snooze();
    installEvent = null;
  });
  el.querySelector('[data-later]').addEventListener('click', () => { snooze(); el.remove(); });
  document.body.appendChild(el);
}
