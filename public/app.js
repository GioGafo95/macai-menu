import { $, $$, esc, money, setCurrency, api, toast, store, emojiFor, toppingsText } from './common.js';
import { createMap, searchAddress, reverseAddress, currentPosition, newPlacesSession, placesSuggest, placeLocation } from './map.js';
import { productArt, palette } from './art.js';
import { activeSeason, applySeason, seasonHero, decorateHero } from './season.js';
import { initInstall, offerInstall } from './install.js';

// Modo mesero (/mesero/): la misma página, pero el personal captura el pedido del cliente.
const STAFF = document.body.dataset.mode === 'mesero';
const API = STAFF ? '/api/mesero' : '/api/public';
const CART_KEY = STAFF ? 'macai_mesero_cart' : 'macai_cart';
const CUSTOMER_KEY = STAFF ? 'macai_mesero_prefs' : 'macai_customer';
const LAST_ORDER_KEY = 'macai_last_order';
const WAITER_KEY = 'macai_mesero_nombre';
const LAST_CART_KEY = 'macai_last_cart';
let coupon = null;        // cupón aplicado en el checkout { code, type, value, label }

let staffAdmin = false;   // modo mesero abierto con la contraseña del admin: puede capturar pedidos pasados
let menu = null;          // respuesta de /api/public/menu (o /api/mesero/menu)
let S = {};               // ajustes públicos
let SEASON = '';          // tema de temporada activo ('navidad' o '')
let cart = store.get(CART_KEY, []);
const BLANK = { customer_name: '', customer_phone: '', address: '', address_ref: '', zone_id: '', location: null, fulfillment: '', payment_method: '', cash_amount: '', notes: '', table: '', paid: false, order_date: '', when: '', scheduled_for: '' };
const checkout = Object.assign(
  { ...BLANK },
  store.get(CUSTOMER_KEY, {}),
  { cash_amount: '', notes: '' },
);

/* ============================ Carga inicial ============================ */

async function init() {
  try {
    menu = await api(`${API}/menu`);
  } catch (e) {
    if (STAFF && e.status === 401) return staffLogin();
    $('#menu').innerHTML = `<div class="empty"><div class="big">😕</div><p>No pudimos cargar el menú.<br>${esc(e.message)}</p>
      <button class="btn" onclick="location.reload()">Reintentar</button></div>`;
    return;
  }
  S = menu.settings;
  setCurrency(S.locale, S.currency);
  if (STAFF) {
    staffReady();
    sanitizeCart();
    renderMenu();
    renderCartBar();
    return;
  }
  SEASON = activeSeason(S);
  applySeason(SEASON);
  document.title = `${S.business_name} · Haz tu pedido`;
  $('#biz-name').textContent = S.business_name;
  const open = S.store_open === '1';
  $('#status').innerHTML = open ? '<i></i> Abierto' : '<i></i> Cerrado';
  $('#status').classList.toggle('off', !open);
  const last = store.get(LAST_ORDER_KEY);
  if (last?.token) {
    $('#last-order').href = `/pedido.html?t=${encodeURIComponent(last.token)}`;
    $('#last-order').classList.remove('hidden');
  }

  // Formas de recibir el pedido
  const ways = [];
  if (S.delivery_enabled === '1') ways.push(['🛵', 'A domicilio', S.estimated_time || '']);
  if (S.pickup_enabled === '1') ways.push(['🥡', 'Para llevar', pickupTime()]);
  if (S.dine_in_enabled === '1') ways.push(['🍽️', 'Comer aquí', 'En el local']);
  $('#ways').innerHTML = ways.length ? `<div class="ways-inner">${ways.map(([i, t, s]) =>
    `<span class="way"><span aria-hidden="true">${i}</span> <b>${esc(t)}</b>${s ? ` <span class="muted">${esc(s)}</span>` : ''}</span>`).join('<span class="way-dot" aria-hidden="true">·</span>')}</div>` : '';

  // Sorteo activo: aviso que lleva a la ruleta y los ganadores (/sorteo/)
  const gw = menu.giveaway;
  const gwEl = $('#giveaway-banner');
  if (gw && gwEl) {
    const done = gw.winners >= gw.prizes;
    gwEl.innerHTML = `<span class="gb-ico" aria-hidden="true">🎡</span>
      <span class="gb-txt"><b>${esc(gw.title)}</b><small>${done ? 'Ya tenemos ganadores: ¡ve quién ganó!' : gw.winners ? `En vivo: ${gw.winners} de ${gw.prizes} premios sorteados` : `${gw.prizes} premios · ve la ruleta y los ganadores`}</small></span>
      <span class="gb-go" aria-hidden="true">›</span>`;
    gwEl.classList.remove('hidden');
  }

  if (!open) {
    $('#closed').textContent = (S.store_switch === '1' && S.next_open ? `Ahorita estamos cerrados; abrimos ${S.next_open}.` : S.closed_message || 'Por ahora estamos cerrados.')
      + (canOrder() ? ' Puedes hacer tu pedido y programarlo para cuando abramos ⏰' : '');
    $('#closed').classList.remove('hidden');
  }

  sanitizeCart();
  renderHero();
  renderPromos();
  renderMenu();
  renderCartBar();
}

/* ================================ Menú ================================ */

const productById = (id) => menu.products.find((p) => p.id === id);
const pickupTime = () => S.pickup_estimated_time || S.estimated_time || '';

const catName = (p) => menu.categories.find((c) => c.id === p.category_id)?.name || '';
const tint = (p) => `${palette(`${p.name} ${p.description || ''}`, { base: '#6b2d5c' }).base}1c`;
const shortMoney = (n) => money(n).replace(/[.,]00$/, '');
/** Con opciones que se pueden cobrar aparte, el precio es "desde". */
const shortPrice = (p) => `${(p.groups || []).length ? '<small>desde</small> ' : ''}${shortMoney(p.price)}`;

/** Foto del producto o, si no tiene, su ilustración (bowl, smoothie o waffle con los colores del sabor). */
function productThumb(p, cls = 'thumb') {
  return p.image
    ? `<img class="${cls}" src="${esc(p.image)}" alt="" loading="lazy">`
    : `<div class="${cls} thumb-art" style="--tint:${tint(p)}" aria-hidden="true">${productArt(p, catName(p))}</div>`;
}

/** Portada: saludo, frase del negocio y los sabores de base con su color. */
function renderHero() {
  const box = $('#hero');
  if (!box) return;
  // Sabores: el primer grupo obligatorio (ej. "Sabor de tu base") del producto destacado
  const star = menu.products.find((x) => x.featured) || menu.products.find((x) => (x.groups || []).length);
  const flavorGroup = (star?.groups || []).map((id) => menu.groups[id]).find((g) => g && g.min_select > 0);
  const flavors = flavorGroup?.options || [];
  const sh = seasonHero(SEASON);
  box.innerHTML = `
    <div class="hero3">
      <div class="hero3-in">
        <p class="hello">${sh ? sh.hello : '¡Hola! 👋'}</p>
        <h2>${sh ? sh.title : '¿Qué se te antoja <span class="hl">hoy</span>?'}</h2>
        <p class="hero3-sub">${sh ? sh.icon : '🌱'} ${esc(S.tagline || 'Hecho al momento')}</p>
        ${flavors.length && star ? `
        <div class="flavors">
          <span class="flavors-label">Nuestros sabores</span>
          <div class="flavor-row">
            ${flavors.map((o) => `<button class="flavor" data-flavor="${star.id}" data-opt="${o.id}" title="${esc(o.description || o.name)}">
              <i style="--c:${palette(`${o.name} ${o.description || ''}`, { base: '#6b2d5c' }).base}"></i>${esc(o.name)}</button>`).join('')}
          </div>
        </div>` : ''}
      </div>
      <svg class="hero3-wave" viewBox="0 0 400 40" preserveAspectRatio="none" aria-hidden="true"><path d="M0 22C60 4 120 4 200 20s140 18 200 0v20H0z"/></svg>
    </div>`;
  decorateHero(SEASON, box);
  $$('[data-flavor]', box).forEach((b) => b.addEventListener('click', () => {
    const o = flavors.find((x) => x.id === Number(b.dataset.opt));
    if (o) openFlavor(o, star);
  }));
}

/* ---------- Promociones (se configuran en el panel → Menú → Promos) ---------- */
const WD = ['domingos', 'lunes', 'martes', 'miércoles', 'jueves', 'viernes', 'sábados'];
function promoWhen(p) {
  if (p.ends) {
    const d = new Date(`${p.ends}T12:00:00`);
    const today = new Date(); today.setHours(12, 0, 0, 0);
    const left = Math.round((d - today) / 86400000);
    if (left <= 0) return 'Solo hoy';
    if (left === 1) return 'Termina mañana';
    return `Hasta el ${d.toLocaleDateString('es-MX', { day: 'numeric', month: 'short' })}`;
  }
  if (p.days?.length === 1) return `Todos los ${WD[p.days[0]]}`;
  return '';
}

function renderPromos() {
  const box = $('#promos');
  if (!box) return;
  const all = STAFF ? [] : menu.promos || [];
  if (!all.length) { box.innerHTML = ''; return; }
  const posters = all.filter((p) => p.layout === 'poster');
  const list = all.filter((p) => p.layout !== 'poster');
  box.innerHTML = `
    ${posters.map((p) => `
      <div class="promo-poster" data-promo-id="${p.id}">
        <img src="${esc(p.image)}" alt="${esc(p.title)}${p.description ? `. ${esc(p.description)}` : ''}" loading="eager">
        ${p.counter ? `<div class="promo-counter" data-counter="${p.id}">${counterHtml(p.counter)}</div>` : ''}
      </div>`).join('')}
    ${list.length ? `
    <div class="promo-row${list.length === 1 ? ' single' : ''}">
      ${list.map((p) => {
        const prod = p.product_id ? productById(p.product_id) : null;
        const when = promoWhen(p);
        const Tag = prod ? 'button' : 'div';
        return `<${Tag} class="promo t-${esc(p.theme || 'naranja')}"${prod ? ` data-promo="${prod.id}" aria-label="${esc(p.title)}, pedir"` : ''}>
          <div class="promo-text">
            <span class="promo-badge">${esc(p.badge || 'Promo')}</span>
            <strong class="promo-title">${esc(p.title)}</strong>
            ${p.description ? `<span class="promo-desc">${esc(p.description)}</span>` : ''}
            <span class="promo-foot">
              ${p.price != null ? `<span class="promo-price">${shortMoney(p.price)}</span>` : ''}
              ${p.old_price != null && p.price != null && p.old_price > p.price ? `<s class="promo-old">${shortMoney(p.old_price)}</s>` : ''}
              ${prod ? '<span class="promo-cta">Pedir →</span>' : ''}
            </span>
            ${when ? `<span class="promo-when">⏰ ${esc(when)}</span>` : ''}
            ${p.counter ? `<span class="promo-counter mini" data-counter="${p.id}">${counterHtml(p.counter)}</span>` : ''}
          </div>
          <div class="promo-art">${p.image ? `<img src="${esc(p.image)}" alt="" loading="lazy">` : prod ? productThumbArt(prod) : '<span class="promo-emoji">🎉</span>'}</div>
        </${Tag}>`;
      }).join('')}
    </div>` : ''}`;
  $$('[data-promo]', box).forEach((b) => b.addEventListener('click', () => openProduct(productById(Number(b.dataset.promo)))));
  watchPromoCounters(all);
}

/** "Quedan 23 de 30 lates" con barra; cuando llega a 0, mensaje de agradecimiento. */
function counterHtml(c) {
  if (c.left <= 0) return `<div class="pc-top done">🎉 ¡Se acabaron los ${c.total} ${esc(c.label)}! Gracias por celebrar con nosotros 💙</div>`;
  const pct = Math.round((c.left / c.total) * 100);
  return `<div class="pc-top"><span class="pc-txt">${c.left <= Math.max(3, c.total * 0.15) ? '🔥 ¡Últimos! Quedan' : 'Quedan'}</span>
      <b class="pc-num">${c.left}</b><span class="pc-txt">de ${c.total} ${esc(c.label)}</span></div>
    <div class="pc-bar" role="progressbar" aria-valuemin="0" aria-valuemax="${c.total}" aria-valuenow="${c.left}" aria-label="Quedan ${c.left} de ${c.total} ${esc(c.label)}"><i style="width:${pct}%"></i></div>`;
}

// El contador se actualiza solo (cada 30 s mientras la página está a la vista)
let promoTimer = null;
function watchPromoCounters(list) {
  clearInterval(promoTimer);
  if (!list.some((p) => p.counter)) return;
  const last = new Map(list.filter((p) => p.counter).map((p) => [p.id, p.counter.left]));
  promoTimer = setInterval(async () => {
    if (document.hidden) return;
    try {
      const { promos } = await api(`${API}/promos`);
      for (const p of promos) {
        if (!p.counter || !last.has(p.id)) continue;
        if (p.counter.left === last.get(p.id)) continue;
        last.set(p.id, p.counter.left);
        $$(`[data-counter="${p.id}"]`).forEach((el) => {
          el.innerHTML = counterHtml(p.counter);
          el.classList.remove('bump'); void el.offsetWidth; el.classList.add('bump');
        });
      }
    } catch { /* sin conexión: se intenta en la siguiente vuelta */ }
  }, 30_000);
}
const productThumbArt = (p) => (p.image ? `<img src="${esc(p.image)}" alt="" loading="lazy">` : productArt(p, catName(p)));

/* ---------- Ficha de un sabor: ilustración e ingredientes (sin mandar a comprar) ---------- */
const INGREDIENT_EMOJI = [
  [/a[çc]a[ií]/, '🫐'], [/frutos rojos|frambuesa|zarzamora|berr|ar[aá]ndano/, '🍇'], [/pl[aá]tano|banana/, '🍌'],
  [/fresa/, '🍓'], [/mango/, '🥭'], [/pi[ñn]a/, '🍍'], [/papaya/, '🧡'], [/pitahaya|kimbi/, '🐉'], [/kiwi/, '🥝'],
  [/espinaca/, '🥬'], [/matcha/, '🍵'], [/cacao|cocoa|choco/, '🍫'], [/cacahuate|almendra|nuez|avellana/, '🥜'],
  [/yogur|leche|crema/, '🥛'], [/miel|agave/, '🍯'], [/vainilla/, '🌼'], [/canela/, '🪵'], [/coco/, '🥥'],
  [/aguacate/, '🥑'], [/d[aá]til/, '🌴'], [/avena|granola|amaranto|linaza|ch[ií]a|quinoa/, '🌾'],
];
const ingredientEmoji = (name) => INGREDIENT_EMOJI.find(([re]) => re.test(name.toLowerCase()))?.[1] || '🌱';
const ingredientsOf = (text = '') => text.split(/,|\by\b/).map((t) => t.trim()).filter(Boolean).map((t) => t[0].toUpperCase() + t.slice(1));

/** Ilustración de un producto pintada con los colores de un sabor. */
const flavorArt = (p, o) => productArt({ ...p, name: `${o.name} ${p?.name || ''}`, description: o.description || '' }, p ? catName(p) : '');

function openFlavor(o, product) {
  const list = ingredientsOf(o.description);
  const c = palette(`${o.name} ${o.description || ''}`, { base: '#6b2d5c' }).base;
  openSheet(`
    <div class="flavor-sheet" style="--c:${c}">
      <button class="icon-btn sheet-close" data-close aria-label="Cerrar">×</button>
      <div class="flavor-art">${flavorArt(product, o)}</div>
      <div class="sheet-body">
        <span class="flavor-kicker">Sabor de la casa</span>
        <h2>${esc(o.name)}</h2>
        ${list.length ? `<h4>Lo que lleva</h4>
        <div class="ingredients">${list.map((t) => `<span class="ingredient"><b aria-hidden="true">${ingredientEmoji(t)}</b>${esc(t)}</span>`).join('')}</div>` : ''}
        <p class="muted small">Lo preparamos al momento con fruta natural. Lo puedes pedir de base en los bowls${menu.products.some((p) => p.groups.some((g) => menu.groups[g]?.options.some((x) => x.name === o.name)) && /waffle/i.test(p.name)) ? ' o como nieve en el waffle' : ''}.</p>
        ${product ? `<button class="btn btn-ghost btn-block" data-try>Probar en un ${esc(product.name)}</button>` : ''}
      </div>
    </div>`);
  $('[data-try]')?.addEventListener('click', () => { closeSheet(); openProduct(product, null, o.id); });
}

/* ---------- Lo más pedido (o recomendaciones mientras no hay pedidos) ---------- */
function suggestions() {
  const opt = (p, id) => p && menu.groups && p.groups.map((g) => menu.groups[g]).flatMap((g) => g?.options || []).find((x) => x.id === id);
  let rows = (menu.popular || []).map((r) => ({ p: productById(r.product_id), o: opt(productById(r.product_id), r.option_id) })).filter((r) => r.p);
  const real = rows.length >= 3;
  if (!real) {
    // Recomendaciones: el destacado con sus primeros sabores y lo primero de cada otra categoría
    const star = menu.products.find((x) => x.featured) || menu.products[0];
    const fg = star && star.groups.map((g) => menu.groups[g]).find((g) => g && g.min_select > 0 && g.max_select === 1);
    rows = [
      ...(fg ? fg.options.slice(0, 3).map((o) => ({ p: star, o })) : star ? [{ p: star }] : []),
      ...menu.categories.filter((c) => c.id !== star?.category_id).map((c) => ({ p: menu.products.find((p) => p.category_id === c.id) })).filter((r) => r.p),
    ];
  }
  return { real, rows: rows.slice(0, 6) };
}

function popularHtml() {
  const { real, rows } = suggestions();
  if (rows.length < 2) return '';
  return `
    <section class="popular">
      <h2 class="section-title plain">${real ? 'Lo más pedido' : 'Te recomendamos'}</h2>
      <div class="pop-row">
        ${rows.map((r, i) => `
          <button class="pop" data-pop="${r.p.id}" data-pop-opt="${r.o?.id || ''}" aria-label="${esc(r.p.name)}${r.o ? ` ${esc(r.o.name)}` : ''}">
            <div class="pop-art" style="--tint:${palette(`${r.o?.name || r.p.name} ${r.o?.description || r.p.description || ''}`).base}22">
              ${r.p.image && !r.o ? `<img src="${esc(r.p.image)}" alt="" loading="lazy">` : r.o ? flavorArt(r.p, r.o) : productArt(r.p, catName(r.p))}
              ${real ? `<span class="pop-rank">#${i + 1}</span>` : ''}
            </div>
            <strong>${esc(r.o ? r.o.name : r.p.name)}</strong>
            <span class="muted small">${r.o ? esc(r.p.name) : esc(catName(r.p))}</span>
            <span class="price">${shortPrice(r.p)}</span>
          </button>`).join('')}
      </div>
    </section>`;
}

/* ---------- Actividades en el local y datos de contacto ---------- */
const socialUrl = (v, base) => {
  const t = (v || '').trim();
  if (!t) return '';
  if (/^https?:\/\//i.test(t)) return t;
  return base + t.replace(/^@/, '').replace(/^.*\.com\//, '');
};
const ICONS = {
  instagram: '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="3" y="3" width="18" height="18" rx="5" fill="none" stroke="currentColor" stroke-width="2"/><circle cx="12" cy="12" r="4" fill="none" stroke="currentColor" stroke-width="2"/><circle cx="17.5" cy="6.5" r="1.3" fill="currentColor"/></svg>',
  facebook: '<svg viewBox="0 0 24 24" aria-hidden="true"><path fill="currentColor" d="M14 8h3V4h-3c-2.8 0-4.5 1.8-4.5 4.6V11H7v4h2.5v7h4v-7h3l.5-4h-3.5V8.8c0-.5.3-.8.5-.8z"/></svg>',
  tiktok: '<svg viewBox="0 0 24 24" aria-hidden="true"><path fill="currentColor" d="M16.5 3c.4 2.3 1.9 3.8 4.2 4v3.4c-1.6 0-3-.5-4.2-1.3v6.4A5.6 5.6 0 1 1 11 9.9v3.5a2.2 2.2 0 1 0 2 2.2V3z"/></svg>',
  whatsapp: '<svg viewBox="0 0 24 24" aria-hidden="true"><path fill="currentColor" d="M12 2a10 10 0 0 0-8.6 15.1L2 22l5-1.3A10 10 0 1 0 12 2zm0 18.2c-1.5 0-3-.4-4.3-1.2l-.3-.2-3 .8.8-2.9-.2-.3A8.2 8.2 0 1 1 12 20.2zm4.5-6.1c-.2-.1-1.5-.7-1.7-.8-.2-.1-.4-.1-.6.1l-.8 1c-.1.2-.3.2-.5.1a6.7 6.7 0 0 1-3.3-2.9c-.2-.4.2-.4.7-1.3.1-.2 0-.3 0-.4l-.8-1.8c-.2-.5-.4-.4-.6-.4h-.5c-.2 0-.4.1-.6.3-.2.2-.8.8-.8 2s.8 2.3 1 2.5c.1.2 1.7 2.6 4.1 3.6 1.5.7 2.1.7 2.9.6.5-.1 1.5-.6 1.7-1.2.2-.6.2-1.1.1-1.2l-.4-.2z"/></svg>',
};

function aboutHtml() {
  const acts = (S.activities || '').split('\n').map((l) => l.trim()).filter(Boolean).map((l) => {
    const m = l.match(/^(\p{Extended_Pictographic}[\u{FE0F}\u{200D}\p{Extended_Pictographic}]*)\s*(.*)$/u);
    return m ? [m[1], m[2]] : ['✨', l];
  });
  const socials = [
    ['instagram', 'Instagram', socialUrl(S.social_instagram, 'https://instagram.com/')],
    ['facebook', 'Facebook', socialUrl(S.social_facebook, 'https://facebook.com/')],
    ['tiktok', 'TikTok', socialUrl(S.social_tiktok, 'https://www.tiktok.com/@')],
    ['whatsapp', 'WhatsApp', S.whatsapp_number ? `https://wa.me/${S.whatsapp_number.replace(/\D/g, '')}` : ''],
  ].filter((x) => x[2]);
  const map = S.store_lat && S.store_lng
    ? `https://www.google.com/maps/search/?api=1&query=${S.store_lat},${S.store_lng}`
    : S.pickup_address ? `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(S.pickup_address)}` : '';
  return `
    ${acts.length ? `<section class="hangout">
      <h2 class="section-title plain">Quédate un rato</h2>
      <p class="muted" style="margin:-4px 0 12px">Además de comer rico, en ${esc(S.business_name)} puedes:</p>
      <div class="acts">${acts.map(([e, t]) => `<div class="act"><span aria-hidden="true">${e}</span>${esc(t)}</div>`).join('')}</div>
    </section>` : ''}
    <footer class="visit">
      <h2>Visítanos</h2>
      ${S.pickup_address ? `<p class="visit-line">📍 ${esc(S.pickup_address)}</p>` : ''}
      ${S.business_hours ? `<p class="visit-line">🕑 ${esc(S.business_hours).replace(/\n/g, '<br>')}</p>` : ''}
      ${map ? `<a class="btn btn-light visit-map" href="${map}" target="_blank" rel="noopener">🗺️ Cómo llegar</a>` : ''}
      ${socials.length ? `<div class="socials">${socials.map(([k, label, url]) =>
        `<a class="social s-${k}" href="${esc(url)}" target="_blank" rel="noopener" aria-label="${label}">${ICONS[k]}<span>${label}</span></a>`).join('')}</div>` : ''}
      <p class="visit-copy">© ${new Date().getFullYear()} ${esc(S.business_name)}</p>
    </footer>`;
}

/* ---------- Repetir mi último pedido ---------- */
function lastCart() {
  const prev = store.get(LAST_CART_KEY, []);
  return Array.isArray(prev) ? prev.filter((i) => { const info = itemInfo(i); return info && info.opts.length === i.toppings.length; }) : [];
}
function repeatHtml() {
  const prev = lastCart();
  if (!prev.length || cart.length) return '';
  const names = prev.map((i) => `${i.quantity > 1 ? `${i.quantity}× ` : ''}${productById(i.product_id).name}`).join(', ');
  return `<section class="repeat-card">
    <div><strong>🔁 ¿Lo mismo de la vez pasada?</strong><span class="muted small">${esc(names)}</span></div>
    <button class="btn btn-sm" data-repeat>Repetir pedido</button>
  </section>`;
}

const TAGS = { vegano: '🌱 Vegano', sin_gluten: '🌾 Sin gluten', sin_azucar: '🍯 Sin azúcar añadida', proteina: '💪 Alto en proteína', nuevo: '✨ Nuevo' };
const tagsHtml = (p) => [
  ...(p.bonus_included ? [`<span class="tag tag-gift">🎁 ${p.bonus_included > 1 ? `${p.bonus_included} toppings extra` : 'Topping extra'} gratis</span>`] : []),
  ...(p.tags || []).filter((k) => TAGS[k]).map((k) => `<span class="tag tag-${k}">${TAGS[k]}</span>`),
].join('');

function renderMenu() {
  const cats = menu.categories.filter((c) => menu.products.some((p) => p.category_id === c.id));
  if (!cats.length) {
    $('#menu').innerHTML = '<div class="empty"><div class="big">🥗</div><p>Pronto tendremos productos disponibles.</p></div>';
    return;
  }
  const inCat = (c) => menu.products.filter((p) => p.category_id === c.id);

  $('#cats').innerHTML = cats.map((c, i) =>
    `<button class="chip${i === 0 ? ' active' : ''}" data-cat="${c.id}">${esc(c.name)}</button>`).join('');

  $('#menu').innerHTML = (STAFF ? '' : repeatHtml() + popularHtml()) + cats.map((c) => `
    <section>
      <h2 class="section-title" id="cat-${c.id}">${esc(c.name)}</h2>
      <div class="grid">
        ${inCat(c).map((p) => `
          <button class="product" data-product="${p.id}" aria-label="${esc(p.name)}, ${money(p.price)}">
            ${productThumb(p)}
            <div class="product-body">
              ${p.featured ? '<span class="tag">⭐ Favorito de la casa</span>' : ''}${tagsHtml(p)}
              <h3>${esc(p.name)}</h3>
              <p>${esc(p.description)}</p>
              <div class="product-foot">
                <span class="price">${shortPrice(p)}</span>
                <span class="add-badge" aria-hidden="true">+</span>
              </div>
            </div>
          </button>`).join('')}
      </div>
    </section>`).join('') + (STAFF ? '' : aboutHtml());

  $$('#menu [data-pop]').forEach((el) => el.addEventListener('click', () =>
    openProduct(productById(Number(el.dataset.pop)), null, Number(el.dataset.popOpt) || undefined)));
  $$('#menu [data-product]').forEach((el) => el.addEventListener('click', () => openProduct(productById(Number(el.dataset.product)))));
  $('#menu [data-repeat]')?.addEventListener('click', () => {
    cart = lastCart().map((i) => ({ ...i, key: `${i.key}-r${Date.now()}` }));
    saveCart();
    renderMenu();
    openCart();
  });

  $$('.chip').forEach((chip) => chip.addEventListener('click', () => {
    $(`#cat-${chip.dataset.cat}`).scrollIntoView({ behavior: 'smooth', block: 'start' });
  }));

  // Resalta la categoría visible
  const obs = new IntersectionObserver((entries) => {
    for (const e of entries) {
      if (!e.isIntersecting) continue;
      const id = e.target.id.replace('cat-', '');
      $$('.chip').forEach((c) => c.classList.toggle('active', c.dataset.cat === id));
      $(`.chip[data-cat="${id}"]`)?.scrollIntoView({ block: 'nearest', inline: 'center' });
    }
  }, { rootMargin: '-80px 0px -70% 0px' });
  $$('.section-title[id]').forEach((h) => obs.observe(h));
}

/* ============================ Hoja / modal ============================ */

let sheetOnClose = null;
function openSheet(html, onClose) {
  closeSheet();
  sheetOnClose = onClose || null;
  const root = $('#sheet-root');
  root.innerHTML = `<div class="sheet-backdrop" role="dialog" aria-modal="true"><div class="sheet">${html}</div></div>`;
  document.body.style.overflow = 'hidden';
  const bd = root.firstElementChild;
  bd.addEventListener('click', (e) => { if (e.target === bd) closeSheet(); });
  $$('[data-close]', root).forEach((b) => b.addEventListener('click', closeSheet));
  return bd.firstElementChild;
}
function closeSheet() {
  const root = $('#sheet-root');
  if (!root.firstElementChild) return;
  root.innerHTML = '';
  document.body.style.overflow = '';
  const cb = sheetOnClose;
  sheetOnClose = null;
  cb?.();
}
document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeSheet(); });

/* ======================= Producto: opciones y toppings ======================= */

function groupRule(g) {
  if (g.min_select > 0 && g.max_select === g.min_select) return g.min_select === 1 ? 'Elige 1' : `Elige ${g.min_select}`;
  if (g.min_select > 0 && g.max_select > 0) return `Elige de ${g.min_select} a ${g.max_select}`;
  if (g.min_select > 0) return `Elige al menos ${g.min_select}`;
  if (g.max_select > 0) return `Opcional · hasta ${g.max_select}`;
  return 'Opcional';
}

/** Tope de seguridad de veces que se puede pedir la misma opción (solo evita errores de dedo). Igual que MAX_REPEAT en server/orders.js. */
const MAX_REPEAT = 20;
/** Solo se repiten opciones de grupos de varias (toppings, frutas…), no los de "elige 1". */
const repeatable = (g) => g.max_select !== 1;

function openProduct(p, editKey, preselect) {
  if (!p) return;
  if (comboCount(p)) return openCombo(p, editKey, preselect);
  const editing = editKey ? cart.find((i) => i.key === editKey) : null;
  let qty = editing?.quantity || 1;
  const groups = p.groups.map((id) => menu.groups[id]).filter(Boolean);
  // Veces que se eligió cada opción (las de grupos de varias opciones se pueden repetir: doble granola)
  const counts = new Map();
  for (const id of editing?.toppings || []) counts.set(id, (counts.get(id) || 0) + 1);
  // Abierto desde un sabor de la portada: ese sabor ya viene elegido
  if (!editing && preselect && groups.some((g) => g.options.some((o) => o.id === preselect))) counts.set(preselect, 1);
  const closed = !canOrder();

  const sheet = openSheet(`
    <div class="sheet-head">
      ${productThumb(p, 'sheet-img')}
      <button class="icon-btn sheet-close" data-close aria-label="Cerrar">×</button>
    </div>
    <div class="sheet-body">
      <div class="sheet-title" style="padding:18px 0 4px"><h2>${esc(p.name)}</h2><span class="price">${money(p.price)}</span></div>
      <p class="muted" style="margin:0">${esc(p.description)}</p>
      ${p.included_count > 0 ? `<div class="included-box" data-included></div>` : ''}
      ${groups.map((g) => {
        const single = g.max_select === 1;
        const type = single && g.min_select === 1 ? 'radio' : 'checkbox';
        const compact = g.options.length > 5 && !g.options.some((o) => o.description);
        return `
        <div class="group" data-group="${g.id}">
          <div class="group-head"><h4>${esc(g.name)}</h4><span class="req" data-req>${groupRule(g)}</span></div>
          <div class="${compact ? 'opts-grid' : ''}">
          ${g.options.map((o) => `
            <label class="option">
              <input type="${type}" name="g${g.id}" value="${o.id}" ${counts.has(o.id) ? 'checked' : ''}>
              <span class="opt-name">${esc(o.name)}${o.description ? `<small>${esc(o.description)}</small>` : ''}</span>
              <span class="opt-price" data-price="${o.id}">${o.price > 0 ? '+' + money(o.price) : ''}</span>
              ${repeatable(g) ? `<span class="opt-qty" data-oqty="${o.id}" hidden>
                <button type="button" data-ominus="${o.id}" aria-label="Quitar uno de ${esc(o.name)}">−</button><b data-oq="${o.id}">1</b><button type="button" data-oplus="${o.id}" aria-label="Uno más de ${esc(o.name)}">+</button>
              </span>` : ''}
            </label>`).join('')}
          </div>
        </div>`;
      }).join('')}
      ${p.allow_notes ? `
        <div class="field">
          <label for="p-note">Notas para la cocina <span class="muted small">(opcional)</span></label>
          <textarea class="input" id="p-note" maxlength="200" placeholder="Ej. sin plátano, granola aparte…">${esc(editing?.note || '')}</textarea>
        </div>` : ''}
    </div>
    <div class="sheet-foot">
      <div class="stepper"><button type="button" data-dec aria-label="Menos">−</button><span data-qty>${qty}</span><button type="button" data-inc aria-label="Más">+</button></div>
      <button class="btn btn-lg" style="flex:1" data-add ${closed ? 'disabled' : ''}></button>
    </div>`);

  const addBtn = $('[data-add]', sheet);
  const timesOf = (i) => (i.checked ? counts.get(Number(i.value)) || 1 : 0);
  const groupCount = (g) => $$(`[data-group="${g.id}"] input`, sheet).reduce((a, i) => a + timesOf(i), 0);
  const selectedIds = () => $$('input:checked', sheet).flatMap((i) => Array(timesOf(i)).fill(Number(i.value)));

  function update() {
    let ok = true;
    const pricing = priceFor(p, selectedIds());
    for (const g of groups) {
      const box = $(`[data-group="${g.id}"]`, sheet);
      const inputs = $$('input', box);
      const count = groupCount(g);
      const full = g.max_select > 0 && count >= g.max_select;
      inputs.forEach((i) => {
        i.disabled = !i.checked && full && i.type === 'checkbox' && g.max_select !== 1;
        i.closest('.option').classList.toggle('disabled', i.disabled);
        // Selector de cantidad (doble topping)
        const q = $(`[data-oqty="${i.value}"]`, box);
        if (q) {
          const n = timesOf(i);
          q.hidden = !i.checked;
          $(`[data-oq="${i.value}"]`, q).textContent = n;
          $('[data-oplus]', q).disabled = full || n >= MAX_REPEAT;
          i.closest('.option').classList.toggle('has-qty', i.checked);
        }
        // Etiqueta de precio: "Incluido" si entra en el paquete
        const o = g.options.find((x) => x.id === Number(i.value));
        const label = $(`[data-price="${o.id}"]`, box);
        if (!(o.price > 0)) return;
        const mine = pricing.opts.filter((x) => x.id === o.id);
        const sel = mine.length ? { included: mine.some((x) => x.included), charged: mine.reduce((a, x) => a + x.charged, 0) } : null;
        let text = `+${money(o.price)}`;
        let inc = false;
        if (sel && !sel.included) text = `+${money(sel.charged)}`;
        if (sel?.included) { inc = true; text = sel.charged > 0 ? `Incluido +${money(sel.charged)}` : 'Incluido'; }
        else if (!sel && pricing.left > 0 && !g.extra) { inc = true; text = o.price > p.included_value ? `Incluido +${money(o.price - p.included_value)}` : 'Incluido'; }
        label.textContent = text;
        label.classList.toggle('inc', inc);
      });
      const req = $('[data-req]', box);
      const met = count >= g.min_select;
      if (!met) ok = false;
      req.classList.toggle('need', !met);
      req.classList.toggle('ok', g.min_select > 0 && met);
    }
    const incBox = $('[data-included]', sheet);
    if (incBox) {
      const n = p.included_count;
      incBox.innerHTML = pricing.left > 0
        ? `🎁 Incluye <strong>${n} ${n === 1 ? 'opción' : 'opciones'}</strong> sin costo. Te ${pricing.left === 1 ? 'queda' : 'quedan'} <strong>${pricing.left}</strong>.`
        : `✅ Ya elegiste tus ${n} incluidas. Las siguientes tienen costo extra.`;
      incBox.classList.toggle('done', pricing.left === 0);
    }
    $('[data-qty]', sheet).textContent = qty;
    const label = closed ? 'Cerrado por ahora' : editing ? 'Actualizar' : 'Agregar';
    addBtn.innerHTML = `${label} · ${money(pricing.unit * qty)}`;
    addBtn.dataset.ok = ok ? '1' : '';
  }

  sheet.addEventListener('click', (e) => {
    const plus = e.target.closest('[data-oplus]');
    const minus = e.target.closest('[data-ominus]');
    if (!plus && !minus) return;
    e.preventDefault();
    const id = Number((plus || minus).dataset.oplus || (plus || minus).dataset.ominus);
    const n = counts.get(id) || 1;
    if (plus) counts.set(id, Math.min(MAX_REPEAT, n + 1));
    else if (n > 1) counts.set(id, n - 1);
    else { counts.delete(id); $(`input[value="${id}"]`, (plus || minus).closest('.group')).checked = false; }
    update();
  });
  sheet.addEventListener('change', (e) => {
    const i = e.target;
    if (i.type === 'checkbox') {
      if (i.checked) counts.set(Number(i.value), 1);
      else counts.delete(Number(i.value));
    }
    if (i.type === 'checkbox' && i.checked) {
      // Grupos de máximo 1 con checkbox: se comportan como selección única pero se pueden desmarcar
      const g = groups.find((x) => `g${x.id}` === i.name);
      if (g?.max_select === 1) $$(`input[name="${i.name}"]`, sheet).forEach((o) => { if (o !== i) o.checked = false; });
    }
    update();
  });
  $('[data-dec]', sheet).addEventListener('click', () => { qty = Math.max(1, qty - 1); update(); });
  $('[data-inc]', sheet).addEventListener('click', () => { qty = Math.min(50, qty + 1); update(); });

  addBtn.addEventListener('click', () => {
    if (!addBtn.dataset.ok) {
      const missing = groups.find((g) => groupCount(g) < g.min_select);
      if (missing) {
        toast(`Elige una opción en "${missing.name}"`);
        $(`[data-group="${missing.id}"]`, sheet).scrollIntoView({ behavior: 'smooth', block: 'center' });
      }
      return;
    }
    const toppings = selectedIds();
    const note = $('#p-note', sheet)?.value.trim() || '';
    const sig = `${p.id}|${[...toppings].sort((a, b) => a - b).join(',')}|${note}`;
    if (editing) {
      Object.assign(editing, { quantity: qty, toppings, note, key: sig });
      mergeDuplicates();
    } else {
      const same = cart.find((i) => i.key === sig);
      if (same) same.quantity = Math.min(50, same.quantity + qty);
      else cart.push({ key: sig, product_id: p.id, quantity: qty, toppings, note });
    }
    saveCart();
    closeSheet();
    if (editing) openCart();
    else toast(`✓ ${p.name} agregado`);
  });

  update();
}

/* ========================== Combos (ej. 2 mini bowls) ========================== */

/** Número de piezas del combo (0 = producto normal). */
const comboCount = (p) => (Number(p?.combo_count) >= 2 ? Number(p.combo_count) : 0);
const comboLabel = (p) => (p?.combo_label || 'Bowl').trim();

/** Precio de un combo: precio del combo + lo que se cobra aparte en cada pieza (las incluidas cuentan por pieza). */
function priceForCombo(p, parts) {
  const opts = [];
  let extra = 0;
  parts.forEach((ids, k) => {
    const r = priceFor({ ...p, price: 0 }, ids);
    const label = `${comboLabel(p)} ${k + 1}`;
    opts.push(...r.opts.map((o) => ({ ...o, part: k + 1, part_label: label })));
    extra += r.unit;
  });
  return { opts, unit: p.price + extra };
}

/**
 * Ficha de un combo: una sección por pieza ("Mini bowl 1", "Mini bowl 2"), cada una con todas
 * las opciones del producto (sabor, toppings…), con sus propias opciones incluidas.
 */
function openCombo(p, editKey, preselect) {
  const n = comboCount(p);
  const label = comboLabel(p);
  const editing = editKey ? cart.find((i) => i.key === editKey) : null;
  let qty = editing?.quantity || 1;
  const groups = p.groups.map((id) => menu.groups[id]).filter(Boolean);
  // counts[k]: veces que se eligió cada opción en la pieza k
  const counts = Array.from({ length: n }, (_, k) => {
    const m = new Map();
    for (const id of editing?.parts?.[k] || []) m.set(id, (m.get(id) || 0) + 1);
    return m;
  });
  if (!editing && preselect && groups.some((g) => g.options.some((o) => o.id === preselect))) counts[0].set(preselect, 1);
  const closed = !canOrder();

  const partHtml = (k) => `
    <section class="combo-part" data-part="${k}">
      <h3 class="combo-part-title"><span>${k + 1}</span>${esc(label)} ${k + 1} <small data-part-state></small></h3>
      ${p.included_count > 0 ? '<div class="included-box" data-included></div>' : ''}
      ${groups.map((g) => {
        const type = g.max_select === 1 && g.min_select === 1 ? 'radio' : 'checkbox';
        const compact = g.options.length > 5 && !g.options.some((o) => o.description);
        return `
        <div class="group" data-group="${g.id}">
          <div class="group-head"><h4>${esc(g.name)}</h4><span class="req" data-req>${groupRule(g)}</span></div>
          <div class="${compact ? 'opts-grid' : ''}">
          ${g.options.map((o) => `
            <label class="option">
              <input type="${type}" name="g${g.id}p${k}" value="${o.id}" ${counts[k].has(o.id) ? 'checked' : ''}>
              <span class="opt-name">${esc(o.name)}${o.description ? `<small>${esc(o.description)}</small>` : ''}</span>
              <span class="opt-price" data-price="${o.id}">${o.price > 0 ? '+' + money(o.price) : ''}</span>
              ${repeatable(g) ? `<span class="opt-qty" data-oqty="${o.id}" hidden>
                <button type="button" data-ominus="${o.id}" aria-label="Quitar uno de ${esc(o.name)}">−</button><b data-oq="${o.id}">1</b><button type="button" data-oplus="${o.id}" aria-label="Uno más de ${esc(o.name)}">+</button>
              </span>` : ''}
            </label>`).join('')}
          </div>
        </div>`;
      }).join('')}
    </section>`;

  const sheet = openSheet(`
    <div class="sheet-head">
      ${productThumb(p, 'sheet-img')}
      <button class="icon-btn sheet-close" data-close aria-label="Cerrar">×</button>
    </div>
    <div class="sheet-body">
      <div class="sheet-title" style="padding:18px 0 4px"><h2>${esc(p.name)}</h2><span class="price">${money(p.price)}</span></div>
      <p class="muted" style="margin:0">${esc(p.description)}</p>
      <div class="combo-steps" role="tablist">${Array.from({ length: n }, (_, k) => `<button type="button" class="combo-step" data-goto="${k}">${esc(label)} ${k + 1}</button>`).join('')}</div>
      ${Array.from({ length: n }, (_, k) => partHtml(k)).join('')}
      ${p.allow_notes ? `
        <div class="field">
          <label for="p-note">Notas para la cocina <span class="muted small">(opcional)</span></label>
          <textarea class="input" id="p-note" maxlength="200" placeholder="Ej. el ${esc(label.toLowerCase())} 2 sin plátano">${esc(editing?.note || '')}</textarea>
        </div>` : ''}
    </div>
    <div class="sheet-foot">
      <div class="stepper"><button type="button" data-dec aria-label="Menos">−</button><span data-qty>${qty}</span><button type="button" data-inc aria-label="Más">+</button></div>
      <button class="btn btn-lg" style="flex:1" data-add ${closed ? 'disabled' : ''}></button>
    </div>`);

  const addBtn = $('[data-add]', sheet);
  const partBox = (k) => $(`[data-part="${k}"]`, sheet);
  const timesOf = (k, i) => (i.checked ? counts[k].get(Number(i.value)) || 1 : 0);
  const groupCount = (k, g) => $$(`[data-group="${g.id}"] input`, partBox(k)).reduce((a, i) => a + timesOf(k, i), 0);
  const idsOf = (k) => $$('input:checked', partBox(k)).flatMap((i) => Array(timesOf(k, i)).fill(Number(i.value)));
  const partOk = (k) => groups.every((g) => groupCount(k, g) >= g.min_select);

  function update() {
    let ok = true;
    const parts = Array.from({ length: n }, (_, k) => idsOf(k));
    for (let k = 0; k < n; k++) {
      const box = partBox(k);
      const pricing = priceFor({ ...p, price: 0 }, parts[k]);
      for (const g of groups) {
        const gbox = $(`[data-group="${g.id}"]`, box);
        const count = groupCount(k, g);
        const full = g.max_select > 0 && count >= g.max_select;
        $$('input', gbox).forEach((i) => {
          i.disabled = !i.checked && full && i.type === 'checkbox' && g.max_select !== 1;
          i.closest('.option').classList.toggle('disabled', i.disabled);
          const q = $(`[data-oqty="${i.value}"]`, gbox);
          if (q) {
            const t = timesOf(k, i);
            q.hidden = !i.checked;
            $(`[data-oq="${i.value}"]`, q).textContent = t;
            $('[data-oplus]', q).disabled = full || t >= MAX_REPEAT;
            i.closest('.option').classList.toggle('has-qty', i.checked);
          }
          const o = g.options.find((x) => x.id === Number(i.value));
          const tag = $(`[data-price="${o.id}"]`, gbox);
          if (!(o.price > 0)) return;
          const mine = pricing.opts.filter((x) => x.id === o.id);
          const sel = mine.length ? { included: mine.some((x) => x.included), charged: mine.reduce((a, x) => a + x.charged, 0) } : null;
          let text = `+${money(o.price)}`;
          let inc = false;
          if (sel && !sel.included) text = `+${money(sel.charged)}`;
          if (sel?.included) { inc = true; text = sel.charged > 0 ? `Incluido +${money(sel.charged)}` : 'Incluido'; }
          else if (!sel && pricing.left > 0 && !g.extra) { inc = true; text = o.price > p.included_value ? `Incluido +${money(o.price - p.included_value)}` : 'Incluido'; }
          tag.textContent = text;
          tag.classList.toggle('inc', inc);
        });
        const req = $('[data-req]', gbox);
        const met = count >= g.min_select;
        if (!met) ok = false;
        req.classList.toggle('need', !met);
        req.classList.toggle('ok', g.min_select > 0 && met);
      }
      const inc = $('[data-included]', box);
      if (inc) {
        const c = p.included_count;
        inc.innerHTML = pricing.left > 0
          ? `🎁 Incluye <strong>${c} ${c === 1 ? 'opción' : 'opciones'}</strong> sin costo. Te ${pricing.left === 1 ? 'queda' : 'quedan'} <strong>${pricing.left}</strong>.`
          : `✅ Ya elegiste tus ${c} incluidas. Las siguientes tienen costo extra.`;
        inc.classList.toggle('done', pricing.left === 0);
      }
      const done = partOk(k);
      $('[data-part-state]', box).textContent = done ? '✓ Listo' : '';
      box.classList.toggle('done', done);
      $(`[data-goto="${k}"]`, sheet).classList.toggle('active', done);
    }
    const total = priceForCombo(p, parts).unit;
    $('[data-qty]', sheet).textContent = qty;
    addBtn.innerHTML = `${closed ? 'Cerrado por ahora' : editing ? 'Actualizar' : 'Agregar'} · ${money(total * qty)}`;
    addBtn.dataset.ok = ok ? '1' : '';
  }

  sheet.addEventListener('click', (e) => {
    const go = e.target.closest('[data-goto]');
    if (go) { partBox(Number(go.dataset.goto)).scrollIntoView({ behavior: 'smooth', block: 'start' }); return; }
    const plus = e.target.closest('[data-oplus]');
    const minus = e.target.closest('[data-ominus]');
    if (!plus && !minus) return;
    e.preventDefault();
    const k = Number((plus || minus).closest('[data-part]').dataset.part);
    const id = Number((plus || minus).dataset.oplus || (plus || minus).dataset.ominus);
    const t = counts[k].get(id) || 1;
    if (plus) counts[k].set(id, Math.min(MAX_REPEAT, t + 1));
    else if (t > 1) counts[k].set(id, t - 1);
    else { counts[k].delete(id); $(`input[value="${id}"]`, (plus || minus).closest('.group')).checked = false; }
    update();
  });
  sheet.addEventListener('change', (e) => {
    const i = e.target;
    const part = i.closest('[data-part]');
    if (!part) { update(); return; }
    const k = Number(part.dataset.part);
    if (i.type === 'checkbox') {
      if (i.checked) counts[k].set(Number(i.value), 1);
      else counts[k].delete(Number(i.value));
      const gid = Number(i.closest('[data-group]').dataset.group);
      if (i.checked && menu.groups[gid]?.max_select === 1) $$(`input[name="${i.name}"]`, part).forEach((o) => { if (o !== i) { o.checked = false; counts[k].delete(Number(o.value)); } });
    }
    update();
    // Al completar el sabor de una pieza, baja a la siguiente
    const gid = Number(i.closest('[data-group]')?.dataset.group);
    const g = menu.groups[gid];
    if (i.type === 'radio' && g?.min_select === 1 && g.max_select === 1 && k < n - 1 && partOk(k) && !partOk(k + 1)) {
      setTimeout(() => partBox(k + 1).scrollIntoView({ behavior: 'smooth', block: 'start' }), 250);
    }
  });
  $('[data-dec]', sheet).addEventListener('click', () => { qty = Math.max(1, qty - 1); update(); });
  $('[data-inc]', sheet).addEventListener('click', () => { qty = Math.min(50, qty + 1); update(); });

  addBtn.addEventListener('click', () => {
    if (!addBtn.dataset.ok) {
      for (let k = 0; k < n; k++) {
        const g = groups.find((x) => groupCount(k, x) < x.min_select);
        if (g) {
          toast(`${label} ${k + 1}: elige una opción en "${g.name}"`);
          $(`[data-group="${g.id}"]`, partBox(k)).scrollIntoView({ behavior: 'smooth', block: 'center' });
          return;
        }
      }
      return;
    }
    const parts = Array.from({ length: n }, (_, k) => idsOf(k));
    const toppings = parts.flat();
    const note = $('#p-note', sheet)?.value.trim() || '';
    const sig = `${p.id}|${parts.map((l) => [...l].sort((a, b) => a - b).join(',')).join('/')}|${note}`;
    if (editing) {
      Object.assign(editing, { quantity: qty, parts, toppings, note, key: sig });
      mergeDuplicates();
    } else {
      const same = cart.find((i) => i.key === sig);
      if (same) same.quantity = Math.min(50, same.quantity + qty);
      else cart.push({ key: sig, product_id: p.id, quantity: qty, parts, toppings, note });
    }
    saveCart();
    closeSheet();
    if (editing) openCart();
    else toast(`✓ ${p.name} agregado`);
  });

  update();
}

/* ================================ Carrito ================================ */

function mergeDuplicates() {
  const out = [];
  for (const i of cart) {
    const same = out.find((o) => o.key === i.key);
    if (same) same.quantity = Math.min(50, same.quantity + i.quantity);
    else out.push(i);
  }
  cart = out;
}

/**
 * Precio de un producto con sus opciones. Misma regla que el servidor (server/orders.js → applyIncluded):
 * "incluye N opciones de hasta $X": se descuenta hasta X a las N opciones con costo más caras.
 */
function priceFor(p, selectedIds) {
  const times = new Map();
  for (const id of selectedIds.map(Number)) times.set(id, (times.get(id) || 0) + 1);
  const opts = [];
  for (const gid of p.groups) {
    const extra = !!menu.groups[gid]?.extra; // ej. proteína: siempre se cobra aparte
    for (const o of menu.groups[gid]?.options || []) {
      for (let k = 0; k < (times.get(o.id) || 0); k++) opts.push({ ...o, extra, charged: o.price, included: false });
    }
  }
  const count = p.included_count || 0;
  const value = p.included_value || 0;
  let used = 0;
  if (count > 0 && value > 0) {
    const order = opts.map((o, i) => i).filter((i) => opts[i].price > 0 && !opts[i].extra).sort((a, b) => opts[b].price - opts[a].price || a - b);
    for (const i of order.slice(0, count)) {
      opts[i].charged = Math.max(0, opts[i].price - value);
      opts[i].included = true;
      used++;
    }
  }
  return { opts, used, left: Math.max(0, count - used), unit: p.price + opts.reduce((a, o) => a + o.charged, 0) };
}

function itemInfo(item) {
  const p = productById(item.product_id);
  if (!p) return null;
  // Un combo guardado sin sus piezas (o con otro número de piezas) ya no es válido
  if (comboCount(p) && item.parts?.length !== comboCount(p)) return null;
  const { opts, unit } = comboCount(p) ? priceForCombo(p, item.parts) : priceFor(p, item.toppings);
  return { p, opts, unit, total: unit * item.quantity };
}

/** Quita del carrito productos u opciones que ya no existen. */
function sanitizeCart() {
  const before = cart.length;
  cart = cart.filter((i) => {
    const info = itemInfo(i);
    return info && info.opts.length === i.toppings.length;
  });
  if (cart.length !== before) {
    saveCart();
    toast('Actualizamos tu carrito: algunos productos ya no están disponibles');
  }
}

function saveCart() {
  store.set(CART_KEY, cart);
  renderCartBar();
}

const subtotal = () => cart.reduce((a, i) => a + (itemInfo(i)?.total || 0), 0);
const cartCount = () => cart.reduce((a, i) => a + i.quantity, 0);

function renderCartBar() {
  const n = cartCount();
  $('#cart-bar').classList.toggle('hidden', n === 0);
  $('#cart-count').textContent = n;
  $('#cart-total').textContent = money(subtotal());
}
$('#open-cart').addEventListener('click', () => openCart());

const byDistance = () => S.delivery_mode === 'distance';
/** Se puede pedir: abierto ahorita o, si está cerrado, se puede programar para cuando abramos. */
const canOrder = () => STAFF || S.store_open === '1' || (S.schedule_enabled === '1' && (S.schedule_slots || []).length > 0);
const scheduleOnly = () => !STAFF && S.store_open !== '1';
const storePoint = () => ({ lat: Number(S.store_lat), lng: Number(S.store_lng) });
let quote = null; // cotización del envío por distancia (la última que dio el servidor)

/** Descuento del cupón con el subtotal/envío actuales (el servidor lo vuelve a calcular al crear el pedido). */
function couponDiscount(sub, fee) {
  if (!coupon || couponWhyNot(sub)) return 0;
  if (coupon.type === 'percent') return Math.round(sub * Math.min(100, coupon.value)) / 100;
  if (coupon.type === 'amount') return Math.min(coupon.value, sub);
  return checkout.fulfillment === 'delivery' ? fee || 0 : 0;
}
function couponWhyNot(sub) {
  if (!coupon) return '';
  if (coupon.min_subtotal && sub < coupon.min_subtotal) return `desde ${money(coupon.min_subtotal)}`;
  if (coupon.type === 'free_delivery' && checkout.fulfillment !== 'delivery') return 'solo a domicilio';
  return '';
}

function deliveryFee(sub) {
  if (checkout.fulfillment !== 'delivery') return 0;
  const freeOver = Number(S.free_delivery_over) || 0;
  if (freeOver > 0 && sub >= freeOver) return 0;
  if (byDistance()) return quote?.available ? quote.fee : null; // null = falta marcar ubicación
  if (menu.zones.length) {
    const z = menu.zones.find((x) => x.id === Number(checkout.zone_id));
    return z ? z.fee : null; // null = falta elegir zona
  }
  return Number(S.delivery_flat_fee) || 0;
}

/** "¿Le agregas…?": lo primero (o lo más pedido) de las categorías que aún no están en el carrito. */
function upsellHtml() {
  const inCart = new Set(cart.map((i) => productById(i.product_id)?.category_id));
  const popular = (menu.popular || []).map((r) => r.product_id);
  const rank = (p) => { const i = popular.indexOf(p.id); return i < 0 ? 99 : i; };
  const picks = [];
  for (const c of menu.categories) {
    if (inCart.has(c.id)) continue;
    const p = menu.products.filter((x) => x.category_id === c.id && !comboCount(x)).sort((a, b) => rank(a) - rank(b))[0];
    if (p) picks.push(p);
  }
  if (!picks.length) return '';
  return `<div class="upsell"><h4>¿Le agregas algo más?</h4><div class="upsell-row">${picks.slice(0, 4).map((p) => `
    <button class="upsell-item" data-upsell="${p.id}">${productThumb(p, 'upsell-thumb')}<strong>${esc(p.name)}</strong><span class="price">${shortPrice(p)}</span></button>`).join('')}</div></div>`;
}

function openCart() {
  if (!cart.length) { closeSheet(); return; }
  const sheet = openSheet(`
    <div class="sheet-title"><h2>${STAFF ? 'Pedido' : 'Tu pedido'}</h2><button class="icon-btn" data-close aria-label="Cerrar">×</button></div>
    <div class="sheet-body">
      ${cart.map((i) => {
        const { p, opts, total } = itemInfo(i);
        return `
        <div class="cart-item">
          <div class="cart-item-body">
            <h4>${esc(p.name)}</h4>
            ${opts.length ? `<div class="extra">${toppingsText(opts.map((o) => ({ ...o, price: 0 })))}</div>` : ''}
            ${i.note ? `<div class="extra">📝 ${esc(i.note)}</div>` : ''}
            <div style="display:flex;gap:14px;margin-top:6px">
              ${p.groups.length || p.allow_notes ? `<button class="link-btn" style="color:var(--cyan-ink)" data-edit="${esc(i.key)}">Editar</button>` : ''}
              <button class="link-btn" data-remove="${esc(i.key)}">Quitar</button>
            </div>
          </div>
          <div class="cart-item-side">
            <strong>${money(total)}</strong>
            <div class="stepper sm"><button data-q="-1" data-key="${esc(i.key)}" aria-label="Menos">−</button><span>${i.quantity}</span><button data-q="1" data-key="${esc(i.key)}" aria-label="Más">+</button></div>
          </div>
        </div>`;
      }).join('')}
      ${STAFF ? '' : upsellHtml()}
      <button class="btn btn-ghost btn-block" style="margin-top:14px" data-close>+ Agregar más productos</button>
      <div class="totals"><div class="row total"><span>Subtotal</span><span>${money(subtotal())}</span></div></div>
      ${!STAFF && Number(S.min_order) > 0 && subtotal() < Number(S.min_order)
        ? `<div class="box warn">El pedido mínimo es de ${money(S.min_order)}. Te faltan ${money(Number(S.min_order) - subtotal())}.</div>` : ''}
    </div>
    <div class="sheet-foot">
      ${STAFF ? '<button class="btn btn-lg btn-block" data-next>Continuar</button>' : `
      <button class="btn btn-lg btn-block" data-next ${!canOrder() || (Number(S.min_order) > 0 && subtotal() < Number(S.min_order)) ? 'disabled' : ''}>
        ${!canOrder() ? 'Estamos cerrados' : S.store_open !== '1' ? '⏰ Programar pedido' : 'Continuar'}
      </button>`}
    </div>`);

  sheet.addEventListener('click', (e) => {
    const t = e.target.closest('button');
    if (!t) return;
    if (t.dataset.q) {
      const item = cart.find((i) => i.key === t.dataset.key);
      item.quantity += Number(t.dataset.q);
      if (item.quantity < 1) cart = cart.filter((i) => i !== item);
      item.quantity = Math.min(50, item.quantity);
      saveCart();
      openCart();
    } else if (t.dataset.remove) {
      cart = cart.filter((i) => i.key !== t.dataset.remove);
      saveCart();
      openCart();
    } else if (t.dataset.edit) {
      const item = cart.find((i) => i.key === t.dataset.edit);
      openProduct(productById(item.product_id), item.key);
    } else if (t.dataset.upsell) {
      openProduct(productById(Number(t.dataset.upsell)));
    } else if ('next' in t.dataset) {
      openCheckout();
    }
  });
}

/* ================================ Checkout ================================ */

function openCheckout() {
  const canDeliver = S.delivery_enabled === '1';
  const canPickup = STAFF || S.pickup_enabled === '1';
  const canDineIn = STAFF || S.dine_in_enabled === '1';
  if (!checkout.fulfillment || (checkout.fulfillment === 'delivery' && !canDeliver) || (checkout.fulfillment === 'pickup' && !canPickup)
    || (checkout.fulfillment === 'dine_in' && !canDineIn)) {
    checkout.fulfillment = STAFF ? 'dine_in' : canDeliver ? 'delivery' : canPickup ? 'pickup' : 'dine_in';
  }
  const canCash = STAFF || S.cash_enabled === '1';
  const canTransfer = STAFF || S.transfer_enabled === '1';
  const canCard = STAFF || S.card_enabled === '1'; // tarjeta en sucursal: solo si no es a domicilio

  const whoHtml = `
      <div class="field">
        <label for="c-name">${STAFF ? 'Nombre del cliente' : 'Tu nombre'} <span class="muted small" data-opt-name>(opcional)</span></label>
        <input class="input" id="c-name" name="customer_name" autocomplete="${STAFF ? 'off' : 'name'}" maxlength="80" required value="${esc(checkout.customer_name)}">
      </div>
      <div class="field" data-phone>
        <label for="c-phone">${STAFF ? 'Teléfono del cliente' : 'Teléfono / WhatsApp'} <span class="muted small" data-opt-phone>(opcional)</span></label>
        <input class="input" id="c-phone" name="customer_phone" type="tel" inputmode="tel" autocomplete="${STAFF ? 'off' : 'tel'}" maxlength="20" required value="${esc(checkout.customer_phone)}" placeholder="10 dígitos">
        ${!STAFF && S.loyalty_enabled === '1' ? '<div class="loyalty-box hidden" data-loyalty></div>' : ''}
      </div>`;
  const fulHtml = `
      <div class="field">
        <span class="label">${STAFF ? 'Tipo de pedido' : '¿Cómo lo quieres?'}</span>
        <div class="choice-row">
          ${STAFF ? '<button type="button" class="choice" data-ful="dine_in"><span class="ico">🍽️</span><strong>Comer aquí</strong><small>En el local</small></button>' : ''}
          ${canPickup ? `<button type="button" class="choice" data-ful="pickup"><span class="ico">🥡</span><strong>${STAFF ? 'Para llevar' : 'Recoger'}</strong><small>${STAFF ? 'Se lo lleva' : pickupTime() ? `Para llevar · ${esc(pickupTime())}` : 'Para llevar'}</small></button>` : ''}
          ${!STAFF && canDineIn ? `<button type="button" class="choice" data-ful="dine_in"><span class="ico">🍽️</span><strong>Comer aquí</strong><small>En ${esc(S.business_name || 'el local')}</small></button>` : ''}
          ${canDeliver ? `<button type="button" class="choice" data-ful="delivery"><span class="ico">🛵</span><strong>A domicilio</strong><small data-fee-label></small></button>` : ''}
        </div>
      </div>
      ${canDineIn ? `<div class="field" data-dinein>
        <label for="c-table">Número de mesa${STAFF ? '' : ' <span class="muted small">(opcional, si ya tienes mesa)</span>'}</label>
        <input class="input" id="c-table" name="table" inputmode="numeric" maxlength="20" autocomplete="off" placeholder="Ej. 4" value="${esc(checkout.table)}">
      </div>` : ''}`;
  if ((checkout.payment_method === 'cash' && !canCash) || (checkout.payment_method === 'transfer' && !canTransfer)
    || (checkout.payment_method === 'card' && !canCard)) checkout.payment_method = '';
  if (!checkout.payment_method && canCash !== canTransfer) checkout.payment_method = canCash ? 'cash' : 'transfer';

  const sheet = openSheet(`
    <div class="sheet-title">
      <div class="steps-title"><button class="icon-btn" data-back aria-label="Regresar">‹</button><h2>${STAFF ? 'Datos del pedido' : 'Datos de entrega'}</h2></div>
      <button class="icon-btn" data-close aria-label="Cerrar">×</button>
    </div>
    <form class="sheet-body" id="checkout-form" novalidate>
      ${STAFF ? fulHtml + whoHtml : whoHtml + fulHtml}

      <div data-delivery>
        ${byDistance() ? `
          <div class="field">
            <span class="label">📍 ¿A dónde te lo llevamos?</span>
            <div class="search-row">
              <input class="input" id="c-search" type="search" enterkeyhint="search" autocomplete="off" placeholder="${S.address_search === 'google' ? 'Escribe tu calle y número, colonia o un lugar' : 'Busca tu calle y colonia'}">
              <button type="button" class="btn btn-light" data-search>Buscar</button>
            </div>
            <div class="search-results hidden" data-results></div>
            <div class="map-box" data-map><div class="map-loading">Cargando mapa…</div></div>
            <div class="map-actions">
              ${STAFF ? '' : '<button type="button" class="link-btn" data-locate>🎯 Usar mi ubicación actual</button>'}
              <span class="muted small">${STAFF ? 'Toca el mapa o arrastra el pin 🏠 hasta la casa del cliente' : 'o toca el mapa / arrastra el pin 🏠'}</span>
            </div>
            <div class="quote-box hidden" data-quote role="status"></div>
          </div>` : ''}
        ${!byDistance() && menu.zones.length ? `
          <div class="field">
            <label for="c-zone">Zona / colonia</label>
            <select class="input" id="c-zone" name="zone_id">
              <option value="">Elige tu zona…</option>
              ${menu.zones.map((z) => `<option value="${z.id}" ${Number(checkout.zone_id) === z.id ? 'selected' : ''}>${esc(z.name)} — ${z.fee > 0 ? money(z.fee) : 'Gratis'}</option>`).join('')}
            </select>
          </div>` : ''}
        <div class="field">
          <label for="c-address">Dirección</label>
          <textarea class="input" id="c-address" name="address" rows="2" maxlength="300" autocomplete="street-address" placeholder="Calle, número, colonia">${esc(checkout.address)}</textarea>
        </div>
        <div class="field">
          <label for="c-ref">Referencias <span class="muted small">(opcional)</span></label>
          <input class="input" id="c-ref" name="address_ref" maxlength="200" placeholder="Ej. casa azul, portón negro" value="${esc(checkout.address_ref)}">
        </div>
      </div>
      <div data-pickup>
        ${!STAFF && (S.pickup_address || pickupTime()) ? `<div class="box">${[
          S.pickup_address ? `📍 <span data-pickup-where>Recoges en</span>: ${esc(S.pickup_address)}` : '',
          pickupTime() ? `⏱ Tu pedido estará listo en aprox. ${esc(pickupTime())}` : '',
        ].filter(Boolean).join('\n')}</div>` : ''}
      </div>

      ${!STAFF && S.schedule_enabled === '1' && (S.schedule_slots || []).length ? `<div class="field">
        <span class="label">¿Para cuándo?</span>
        <div class="choice-row">
          <button type="button" class="choice" data-when="now" ${scheduleOnly() ? 'disabled' : ''}><span class="ico">⚡</span><strong>Lo antes posible</strong><small>${scheduleOnly() ? 'Ahorita estamos cerrados' : 'Empezamos ya'}</small></button>
          <button type="button" class="choice" data-when="later"><span class="ico">⏰</span><strong>Programar</strong><small>Elige día y hora</small></button>
        </div>
        <select class="input" name="scheduled_for" data-when-select style="margin-top:8px">
          <option value="">Elige la hora…</option>
          ${[...new Set(S.schedule_slots.map((x) => x.day))].map((d) => `<optgroup label="${esc(d)}">${S.schedule_slots.filter((x) => x.day === d)
            .map((x) => `<option value="${esc(x.at)}" ${checkout.scheduled_for === x.at ? 'selected' : ''}>${esc(d)} · ${esc(x.time)}</option>`).join('')}</optgroup>`).join('')}
        </select>
      </div>` : ''}
      <div class="field">
        <span class="label">Método de pago</span>
        <div class="choice-row">
          ${canCash ? `<button type="button" class="choice" data-pay="cash"><span class="ico">💵</span><strong>Efectivo</strong><small>${STAFF ? 'En caja o al entregar' : 'Pagas al recibir'}</small></button>` : ''}
          ${canTransfer ? `<button type="button" class="choice" data-pay="transfer"><span class="ico">🏦</span><strong>Transferencia</strong><small>${STAFF ? 'A la cuenta del negocio' : 'Te damos los datos'}</small></button>` : ''}
          ${canCard ? `<button type="button" class="choice" data-pay="card"><span class="ico">💳</span><strong>Tarjeta</strong><small>${STAFF ? 'Terminal en caja' : 'Pagas en sucursal'}</small></button>` : ''}
        </div>
      </div>
      ${STAFF ? `<label class="option paid-option"><input type="checkbox" name="paid" ${checkout.paid ? 'checked' : ''}>
        <span class="opt-name">✅ Ya pagó<small>Márcalo si el cliente ya pagó en caja</small></span></label>` : ''}
      ${STAFF && staffAdmin ? `<div class="field">
        <label for="c-date">Fecha del pedido <span class="muted small">(solo si es un pedido pasado; vacío = ahora)</span></label>
        <input class="input" id="c-date" name="order_date" type="datetime-local" max="${localNow()}" value="${esc(checkout.order_date || '')}">
      </div>` : ''}
      <div data-cash class="field">
        <label for="c-cash">¿Con cuánto pagas? <span class="muted small">(opcional, para llevar cambio)</span></label>
        <input class="input" id="c-cash" name="cash_amount" type="number" inputmode="decimal" min="0" step="1" placeholder="Ej. 500" value="${esc(checkout.cash_amount)}">
      </div>
      <div data-transfer>
        ${!STAFF && S.bank_info ? `<div class="box"><strong>Datos para transferir</strong>\n${esc(S.bank_info)}</div>
        <p class="muted small" style="margin:6px 2px 0">Envíanos tu comprobante por WhatsApp después de confirmar.</p>` : ''}
      </div>

      <div class="field">
        <label for="c-notes">Comentarios del pedido <span class="muted small">(opcional)</span></label>
        <textarea class="input" id="c-notes" name="notes" rows="2" maxlength="500" placeholder="Ej. traer cubiertos, tocar el timbre…">${esc(checkout.notes)}</textarea>
      </div>

      ${STAFF ? '' : `<div class="field coupon-field">
        <label for="c-coupon">¿Tienes un cupón? <span class="muted small">(opcional)</span></label>
        <div class="coupon-row">
          <input class="input" id="c-coupon" data-coupon-input maxlength="30" autocomplete="off" autocapitalize="characters" placeholder="Ej. MACAI10" value="${esc(coupon?.code || '')}">
          <button type="button" class="btn btn-light" data-coupon-apply>${coupon ? 'Quitar' : 'Aplicar'}</button>
        </div>
        <div class="small" data-coupon-msg>${coupon ? `✅ ${esc(coupon.label)}` : ''}</div>
      </div>`}
      <div class="totals" data-totals></div>
      <div class="error-msg hidden" data-error role="alert"></div>
    </form>
    <div class="sheet-foot">
      <button class="btn btn-lg btn-block" data-submit>${STAFF ? 'Enviar a cocina' : 'Confirmar pedido'}</button>
    </div>`);

  const form = $('#checkout-form', sheet);

  function sync() {
    for (const el of form.elements) if (el.name) checkout[el.name] = el.type === 'checkbox' ? el.checked : el.value;
    if (STAFF) { store.set(CUSTOMER_KEY, { fulfillment: checkout.fulfillment }); return; } // cada pedido es otro cliente
    store.set(CUSTOMER_KEY, {
      customer_name: checkout.customer_name, customer_phone: checkout.customer_phone,
      address: checkout.address, address_ref: checkout.address_ref, zone_id: checkout.zone_id,
      location: checkout.location, fulfillment: checkout.fulfillment, payment_method: checkout.payment_method,
    });
  }

  function update() {
    $$('[data-ful]', sheet).forEach((b) => b.classList.toggle('active', b.dataset.ful === checkout.fulfillment));
    if (scheduleOnly()) checkout.when = 'later';
    $$('[data-when]', sheet).forEach((b) => b.classList.toggle('active', b.dataset.when === (checkout.when || 'now')));
    $('[data-when-select]', sheet)?.classList.toggle('hidden', checkout.when !== 'later');
    if (checkout.payment_method === 'card' && checkout.fulfillment === 'delivery') checkout.payment_method = '';
    $$('[data-pay]', sheet).forEach((b) => b.classList.toggle('active', b.dataset.pay === checkout.payment_method));
    $('[data-pay="card"]', sheet)?.classList.toggle('hidden', checkout.fulfillment === 'delivery');
    $('[data-delivery]', sheet).classList.toggle('hidden', checkout.fulfillment !== 'delivery');
    $('[data-pickup]', sheet).classList.toggle('hidden', checkout.fulfillment === 'delivery');
    const where = $('[data-pickup-where]', sheet);
    if (where) where.textContent = checkout.fulfillment === 'dine_in' ? 'Te esperamos en' : 'Recoges en';
    $('[data-dinein]', sheet)?.classList.toggle('hidden', checkout.fulfillment !== 'dine_in');
    $('[data-opt-name]', sheet).classList.toggle('hidden', !(STAFF && checkout.fulfillment === 'dine_in'));
    $('[data-opt-phone]', sheet).classList.toggle('hidden', !(STAFF && checkout.fulfillment !== 'delivery'));
    $('[data-cash]', sheet).classList.toggle('hidden', checkout.payment_method !== 'cash');
    $('[data-transfer]', sheet).classList.toggle('hidden', checkout.payment_method !== 'transfer');

    const feeLabel = $('[data-fee-label]', sheet);
    if (feeLabel) {
      const freeOver = Number(S.free_delivery_over) || 0;
      feeLabel.textContent = freeOver > 0 && subtotal() >= freeOver ? '¡Envío gratis!'
        : byDistance() ? 'Según distancia' : menu.zones.length ? 'Costo según zona' : `Envío ${money(S.delivery_flat_fee)}`;
    }

    const sub = subtotal();
    const fee = deliveryFee(sub);
    const disc = couponDiscount(sub, fee);
    const total = Math.max(0, sub + (fee || 0) - disc);
    $('[data-totals]', sheet).innerHTML = `
      <div class="row"><span>Subtotal</span><span>${money(sub)}</span></div>
      ${checkout.fulfillment === 'delivery' ? `<div class="row"><span>Envío</span><span>${fee === null ? `<span class="muted">${byDistance() ? 'Marca tu ubicación' : 'Elige tu zona'}</span>` : fee > 0 ? money(fee) : 'Gratis'}</span></div>` : ''}
      ${coupon ? `<div class="row discount"><span>Cupón ${esc(coupon.code)}</span><span>${disc ? `−${money(disc)}` : `<span class="muted small">${couponWhyNot(sub)}</span>`}</span></div>` : ''}
      <div class="row total"><span>Total</span><span>${money(total)}</span></div>
      ${Number(S.free_delivery_over) > 0 && checkout.fulfillment === 'delivery' && sub < Number(S.free_delivery_over)
        ? `<p class="muted small">Agrega ${money(Number(S.free_delivery_over) - sub)} más y tu envío es gratis.</p>` : ''}`;
    $('[data-submit]', sheet).textContent = `${STAFF ? 'Enviar a cocina' : 'Confirmar pedido'} · ${money(total)}`;
    if (byDistance() && checkout.fulfillment === 'delivery') ensureMap();
  }

  /* ---------- Mapa (envío por distancia) ---------- */
  let picker = null, mapStarting = false, quoteSeq = 0, autoAddress = '';

  async function ensureMap() {
    if (picker) { picker.refresh(); return; }
    if (mapStarting) return;
    mapStarting = true;
    try {
      picker = await createMap($('[data-map]', sheet), {
        store: storePoint(), pin: checkout.location, onPick: pick, storeLabel: S.business_name,
      });
      $('.map-loading', sheet)?.remove();
      if (checkout.location) requestQuote(checkout.location);
    } catch (e) {
      $('[data-map]', sheet).innerHTML = `<div class="map-loading">${esc(e.message)}</div>`;
    } finally { mapStarting = false; }
  }

  let chosenLabel = ''; // dirección que dio el buscador para el punto que se acaba de elegir
  function pick(point) {
    checkout.location = point;
    sync();
    requestQuote(point);
    const label = chosenLabel;
    chosenLabel = '';
    if (label) useAddress(label); else fillAddress(point);
  }

  function useAddress(text) {
    const ta = $('#c-address', sheet);
    if (ta.value.trim() && ta.value !== autoAddress) return; // ya la escribió el cliente
    autoAddress = ta.value = text;
    sync();
  }

  async function fillAddress(point) {
    const ta = $('#c-address', sheet);
    if (ta.value.trim() && ta.value !== autoAddress) return; // ya la escribió el cliente
    const text = await reverseAddress(point);
    if (!text || (ta.value.trim() && ta.value !== autoAddress)) return;
    autoAddress = ta.value = text;
    sync();
  }

  async function requestQuote(point) {
    const seq = ++quoteSeq;
    const box = $('[data-quote]', sheet);
    box.className = 'quote-box';
    box.textContent = 'Calculando envío…';
    quote = null;
    update();
    try {
      const q = await api(`${API}/delivery-quote`, { method: 'POST', body: point });
      if (seq !== quoteSeq) return;
      quote = q;
      box.className = `quote-box ${q.available ? 'ok' : 'warn'}`;
      box.innerHTML = q.available
        ? `🛵 ${STAFF ? 'Está' : 'Estás'} a <strong>${q.distance_km} km</strong> · Envío <strong>${money(q.fee)}</strong>`
        : esc(q.message);
    } catch (e) {
      if (seq !== quoteSeq) return;
      box.className = 'quote-box warn';
      box.textContent = e.message;
    }
    update();
  }

  // Buscador: con Google sugiere mientras escriben; si no hay Google (o falla), OpenStreetMap con el botón.
  let useGoogle = S.address_search === 'google';
  let placesSession = newPlacesSession(), suggestSeq = 0, suggestTimer = null;

  async function suggest(now = false) {
    clearTimeout(suggestTimer);
    const input = $('#c-search', sheet);
    const q = input.value.trim();
    const list = $('[data-results]', sheet);
    if (q.length < 3) { list.classList.add('hidden'); if (now) input.focus(); return; }
    if (!now) { suggestTimer = setTimeout(() => suggest(true), 300); return; }
    const seq = ++suggestSeq;
    list.classList.remove('hidden');
    if (!list.children.length || list._osm) list.innerHTML = '<div class="muted small">Buscando…</div>';
    try {
      const results = await placesSuggest(q, placesSession);
      if (seq !== suggestSeq) return;
      list._osm = false;
      list._results = results;
      list.innerHTML = results.length
        ? results.map((r, i) => `<button type="button" data-result="${i}"><span class="sr-pin">📍</span><span><strong>${esc(r.main)}</strong>${r.secondary ? `<small>${esc(r.secondary)}</small>` : ''}</span></button>`).join('')
        : '<div class="muted small">No encontramos esa dirección. Prueba con calle y número, colonia o un lugar cercano, o toca el mapa.</div>';
    } catch (e) {
      if (seq !== suggestSeq) return;
      if (e.status === 404 || e.status === 502) { useGoogle = false; return doSearch(); } // sin Google: OpenStreetMap
      list.innerHTML = `<div class="muted small">${esc(e.message)}</div>`;
    }
  }

  async function choosePlace(r) {
    const list = $('[data-results]', sheet);
    list.innerHTML = '<div class="muted small">Ubicando…</div>';
    try {
      const p = await placeLocation(r.id, placesSession);
      placesSession = newPlacesSession(); // la siguiente búsqueda es otra sesión
      list.classList.add('hidden');
      chosenLabel = p.label || [r.main, r.secondary].filter(Boolean).join(', ');
      picker?.set(p);
    } catch (e) {
      list.innerHTML = `<div class="muted small">${esc(e.message)}</div>`;
    }
  }

  async function doSearch() {
    if (useGoogle) return suggest(true);
    const input = $('#c-search', sheet);
    const q = input.value.trim();
    const list = $('[data-results]', sheet);
    if (q.length < 3) { input.focus(); return; }
    list.classList.remove('hidden');
    list._osm = true;
    list.innerHTML = '<div class="muted small">Buscando…</div>';
    try {
      const results = await searchAddress(q, storePoint());
      list.innerHTML = results.length
        ? results.map((r, i) => `<button type="button" data-result="${i}">📍 ${esc(r.label)}</button>`).join('')
        : '<div class="muted small">No encontramos esa dirección. Prueba con calle y colonia, o toca el mapa.</div>';
      list._results = results;
    } catch (e) {
      list.innerHTML = `<div class="muted small">${esc(e.message)}</div>`;
    }
  }

  form.addEventListener('input', (e) => { if (e.target.matches('[data-coupon-input]')) return; sync(); update(); });
  form.addEventListener('submit', (e) => { e.preventDefault(); submit(); });
  $('[data-coupon-input]', sheet)?.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); applyCouponCode(); } });

  async function applyCouponCode() {
    const msg = $('[data-coupon-msg]', sheet);
    const btn = $('[data-coupon-apply]', sheet);
    if (coupon) { coupon = null; $('[data-coupon-input]', sheet).value = ''; msg.textContent = ''; btn.textContent = 'Aplicar'; update(); return; }
    const code = $('[data-coupon-input]', sheet).value.trim();
    if (!code) return;
    btn.disabled = true;
    try {
      const sub = subtotal();
      coupon = await api(`${API}/coupon`, { method: 'POST', body: { code, subtotal: sub, delivery_fee: deliveryFee(sub) || 0, fulfillment: checkout.fulfillment, phone: checkout.customer_phone } });
      msg.innerHTML = `✅ ${esc(coupon.label)}`;
      msg.className = 'small good';
      btn.textContent = 'Quitar';
    } catch (err) {
      coupon = null;
      msg.textContent = err.message;
      msg.className = 'small warn';
    } finally { btn.disabled = false; update(); }
  }

  let loyaltyFor = '';
  async function checkLoyalty() {
    const box = $('[data-loyalty]', sheet);
    const digits = checkout.customer_phone.replace(/\D/g, '');
    if (!box || digits.length < 10 || digits === loyaltyFor) return;
    loyaltyFor = digits;
    try {
      const c = await api(`${API}/loyalty`, { method: 'POST', body: { phone: digits } });
      box.innerHTML = c.rewards
        ? `🎁 <strong>¡Tu tarjeta está completa!</strong> Te ganaste: ${esc(c.reward)}. Lo verás en tu pedido; pídelo al recibirlo.`
        : `<div class="stamps">${Array.from({ length: c.goal }, (_, i) => `<i class="${i < c.stamps ? 'on' : ''}"></i>`).join('')}</div>
           <span>Llevas <strong>${c.stamps} de ${c.goal}</strong> sellos · te faltan ${c.goal - c.stamps} para: ${esc(c.reward)}</span>`;
      box.classList.remove('hidden');
    } catch { box.classList.add('hidden'); }
  }
  $('#c-phone', sheet)?.addEventListener('blur', checkLoyalty);
  checkLoyalty();
  $('#c-search', sheet)?.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); doSearch(); }
  });
  $('#c-search', sheet)?.addEventListener('input', () => { if (useGoogle) suggest(); });
  sheet.addEventListener('click', (e) => {
    const t = e.target.closest('button');
    if (!t) return;
    if (t.dataset.ful) { checkout.fulfillment = t.dataset.ful; sync(); update(); }
    if (t.dataset.pay) { checkout.payment_method = t.dataset.pay; sync(); update(); }
    if ('couponApply' in t.dataset) applyCouponCode();
    if (t.dataset.when) { checkout.when = t.dataset.when; update(); if (t.dataset.when === 'later') $('[data-when-select]', sheet)?.focus(); }
    if ('search' in t.dataset) doSearch();
    if (t.dataset.result) {
      const list = $('[data-results]', sheet);
      const r = list._results?.[Number(t.dataset.result)];
      if (r?.id) { choosePlace(r); return; }
      list.classList.add('hidden');
      if (r) { chosenLabel = r.label || ''; picker?.set(r); }
    }
    if ('locate' in t.dataset) {
      t.disabled = true;
      t.textContent = '🎯 Buscando tu ubicación…';
      currentPosition().then((p) => picker?.set(p)).catch((err) => toast(err.message, 4000))
        .finally(() => { t.disabled = false; t.textContent = '🎯 Usar mi ubicación actual'; });
    }
    if ('back' in t.dataset) openCart();
    if ('submit' in t.dataset) submit();
  });

  function fail(msg, field) {
    const box = $('[data-error]', sheet);
    box.textContent = msg;
    box.classList.remove('hidden');
    const el = field ? $(`[name="${field}"]`, form) : box;
    el?.scrollIntoView({ behavior: 'smooth', block: 'center' });
    if (field) el?.focus({ preventScroll: true });
  }

  let sending = false;
  async function submit() {
    if (sending) return;
    sync();
    $('[data-error]', sheet).classList.add('hidden');
    const dineIn = STAFF && checkout.fulfillment === 'dine_in';
    if (dineIn && !String(checkout.table).trim()) return fail('Escribe el número de mesa', 'table');
    if (!STAFF && checkout.fulfillment !== 'dine_in') checkout.table = '';
    if (!dineIn && checkout.customer_name.trim().length < 2) return fail(STAFF ? 'Escribe el nombre del cliente' : 'Escribe tu nombre', 'customer_name');
    if (dineIn && checkout.customer_name.trim().length === 1) return fail('Escribe el nombre completo o déjalo vacío', 'customer_name');
    const phoneDigits = checkout.customer_phone.replace(/\D/g, '').length;
    const phoneNeeded = !STAFF || checkout.fulfillment === 'delivery' || phoneDigits > 0;
    if (phoneNeeded && phoneDigits < 8) return fail('Escribe un teléfono válido', 'customer_phone');
    if (checkout.fulfillment === 'delivery') {
      if (byDistance()) {
        if (!checkout.location) return fail('Marca en el mapa a dónde te lo llevamos');
        if (!quote) return fail('Espera a que calculemos el costo del envío');
        if (!quote.available) return fail(quote.message);
      } else if (menu.zones.length && !checkout.zone_id) return fail('Elige tu zona de entrega', 'zone_id');
      if (checkout.address.trim().length < 5) return fail('Escribe tu dirección completa', 'address');
    }
    const scheduled = !STAFF && checkout.when === 'later';
    if (scheduled && !checkout.scheduled_for) return fail('Elige para qué hora quieres tu pedido', 'scheduled_for');
    if (!checkout.payment_method) return fail('Elige un método de pago');

    const btn = $('[data-submit]', sheet);
    sending = true;
    btn.disabled = true;
    btn.textContent = 'Enviando pedido…';
    try {
      const res = await api(`${API}/orders`, {
        method: 'POST',
        body: {
          items: cart.map((i) => ({ product_id: i.product_id, quantity: i.quantity, toppings: i.toppings, ...(i.parts ? { parts: i.parts } : {}), note: i.note })),
          customer_name: checkout.customer_name,
          customer_phone: checkout.customer_phone,
          fulfillment: checkout.fulfillment,
          zone_id: checkout.zone_id ? Number(checkout.zone_id) : null,
          location: byDistance() ? checkout.location : null,
          address: checkout.address,
          address_ref: checkout.address_ref,
          payment_method: checkout.payment_method,
          cash_amount: checkout.payment_method === 'cash' && checkout.cash_amount ? Number(checkout.cash_amount) : null,
          notes: checkout.notes,
          ...(coupon ? { coupon_code: coupon.code } : {}),
          ...(scheduled ? { scheduled_for: checkout.scheduled_for } : {}),
          ...(checkout.fulfillment === 'dine_in' ? { table: checkout.table } : {}),
          ...(STAFF ? { paid: !!checkout.paid, taken_by: store.get(WAITER_KEY, '') } : {}),
          ...(STAFF && staffAdmin && checkout.order_date ? { created_at: new Date(checkout.order_date).toISOString() } : {}),
        },
      });
      if (STAFF) return staffSent(res);
      store.set(LAST_CART_KEY, cart);
      coupon = null;
      cart = [];
      store.del(CART_KEY);
      store.set(LAST_ORDER_KEY, { token: res.token, id: res.id });
      location.href = `/pedido.html?t=${encodeURIComponent(res.token)}&nuevo=1`;
    } catch (e) {
      sending = false;
      btn.disabled = false;
      update();
      if (STAFF && e.status === 401) { closeSheet(); return staffLogin(); }
      fail(e.message);
      if (/cup[oó]n/i.test(e.message)) { coupon = null; update(); }
      if (/hora ya no|cerrados/i.test(e.message)) {
        menu = await api(`${API}/menu`).catch(() => menu);
        S = menu.settings;
      }
      if (/disponible|carrito/i.test(e.message)) {
        // El menú cambió: recargar datos
        menu = await api(`${API}/menu`).catch(() => menu);
        S = menu.settings;
        sanitizeCart();
      }
    }
  }

  update();
}

/* ============================== Modo mesero ============================== */

/** Ahora en hora local, formato de <input type="datetime-local">. */
function localNow() {
  const d = new Date();
  d.setMinutes(d.getMinutes() - d.getTimezoneOffset());
  return d.toISOString().slice(0, 16);
}

function staffLogin() {
  $('#staff-bar')?.classList.add('hidden');
  $('#cats').innerHTML = '';
  $('#cart-bar').classList.add('hidden');
  $('#menu').innerHTML = `
    <form class="staff-login" id="staff-login" novalidate>
      <img src="/logo.png" alt="Macaí Bowls" class="staff-login-logo">
      <h2>Modo mesero</h2>
      <p class="muted">Entra con la contraseña de meseros que te dio el encargado.</p>
      <input class="input" name="user" autocomplete="username" placeholder="Tu usuario (opcional)">
      <input class="input" type="password" name="password" autocomplete="current-password" placeholder="Contraseña" required>
      <div class="error-msg hidden" data-error role="alert"></div>
      <button class="btn btn-lg btn-block">Entrar</button>
    </form>`;
  const form = $('#staff-login');
  form.elements.user.focus();
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const btn = $('button', form);
    btn.disabled = true;
    try {
      const res = await api(`${API}/login`, { method: 'POST', body: { user: form.elements.user.value.trim(), password: form.elements.password.value } });
      if (res.name) store.set(WAITER_KEY, res.name);
      init();
    } catch (ex) {
      btn.disabled = false;
      const box = $('[data-error]', form);
      box.textContent = ex.message;
      box.classList.remove('hidden');
    }
  });
}

function staffReady() {
  api(`${API}/me`).then((r) => { staffAdmin = r.role === 'admin'; }).catch(() => {});
  document.title = `Mesero · ${S.business_name}`;
  $('#staff-bar').classList.remove('hidden');
  renderWaiterName();
  if (!store.get(WAITER_KEY, '')) askWaiterName();
}

function renderWaiterName() {
  $('#waiter-name').textContent = store.get(WAITER_KEY, '') || 'Tu nombre';
}

function askWaiterName() {
  const sheet = openSheet(`
    <div class="sheet-title"><h2>¿Quién toma los pedidos?</h2><button class="icon-btn" data-close aria-label="Cerrar">×</button></div>
    <form class="sheet-body" id="waiter-form" novalidate>
      <p class="muted" style="margin-top:0">Tu nombre aparece en cada pedido que envíes a cocina.</p>
      <input class="input" name="name" maxlength="40" autocomplete="given-name" placeholder="Ej. Ana" value="${esc(store.get(WAITER_KEY, ''))}">
    </form>
    <div class="sheet-foot"><button class="btn btn-lg btn-block" data-save>Guardar</button></div>`);
  const form = $('#waiter-form', sheet);
  const save = () => {
    const name = form.elements.name.value.trim();
    if (name.length < 2) { form.elements.name.focus(); return; }
    store.set(WAITER_KEY, name);
    renderWaiterName();
    closeSheet();
  };
  form.addEventListener('submit', (e) => { e.preventDefault(); save(); });
  $('[data-save]', sheet).addEventListener('click', save);
  setTimeout(() => form.elements.name.focus(), 50);
}

function staffSent(res) {
  cart = [];
  store.del(CART_KEY);
  Object.assign(checkout, { ...BLANK, fulfillment: checkout.fulfillment });
  saveCart();
  const sheet = openSheet(`
    <div class="sheet-body staff-sent">
      <div class="big">✅</div>
      <h2>Pedido #${res.id} enviado a cocina</h2>
      <p class="muted">${esc(res.fulfillment === 'dine_in' ? `Mesa ${res.table}` : res.customer_name)} · ${money(res.total)}${res.paid ? ' · pagado' : ''}</p>
    </div>
    <div class="sheet-foot">
      <button class="btn btn-light btn-lg" data-orders>Ver pedidos</button>
      <button class="btn btn-lg" style="flex:1" data-close>Nuevo pedido</button>
    </div>`);
  $('[data-orders]', sheet).addEventListener('click', openStaffOrders);
}

let ordersTimer = null;
let staffView = store.get('staff_order_view', 'active');
const STAFF_VIEWS = [['active', 'En curso'], ['today', 'Hoy'], ['all', 'Todos']];
const orderTime = (iso) => {
  const d = new Date(iso);
  const today = d.toDateString() === new Date().toDateString();
  return today ? d.toLocaleTimeString('es-MX', { hour: '2-digit', minute: '2-digit' })
    : d.toLocaleString('es-MX', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
};
async function openStaffOrders() {
  clearTimeout(ordersTimer);
  let list;
  try {
    const start = new Date(); start.setHours(0, 0, 0, 0);
    const q = staffView === 'today' ? `?view=today&from=${encodeURIComponent(start.toISOString())}` : staffView === 'all' ? '?view=all' : '';
    list = await api(`${API}/orders${q}`);
  } catch (e) {
    if (e.status === 401) { closeSheet(); return staffLogin(); }
    return toast(e.message, 4000);
  }
  const sheet = openSheet(`
    <div class="sheet-title"><h2>Pedidos</h2><button class="icon-btn" data-close aria-label="Cerrar">×</button></div>
    <div class="sheet-body">
      <div class="staff-views">${STAFF_VIEWS.map(([k, l]) => `<button class="chip${staffView === k ? ' active' : ''}" data-sview="${k}">${l}</button>`).join('')}</div>
      ${staffView !== 'active' && list.length ? `<p class="muted small staff-sum">${list.filter((o) => o.status !== 'cancelado').length} pedidos · ${money(list.filter((o) => o.status !== 'cancelado').reduce((a, o) => a + o.total, 0))}</p>` : ''}
      ${list.length ? list.map((o) => `
        <div class="staff-order s-${o.status}">
          <div class="staff-order-head">
            <strong>#${o.id}</strong>
            <span class="muted small">${orderTime(o.created_at)}</span>
            <span>${o.fulfillment === 'dine_in' ? `🍽️ Mesa ${esc(o.table)}` : o.fulfillment === 'pickup' ? '🥡 Para llevar' : '🛵 Domicilio'}</span>
            <span class="status-pill s-${o.status}">${esc(o.status_label)}</span>
          </div>
          <div class="muted small">${esc(o.customer_name)}${o.taken_by ? ` · tomó ${esc(o.taken_by)}` : ''} · ${money(o.total)} ${o.paid ? '· ✅ pagado' : '· sin pagar'}</div>
          <div class="small">${o.items.map((i) => `${i.quantity}× ${esc(i.name)}`).join(', ')}</div>
          ${o.status === 'listo' && o.fulfillment !== 'delivery' ? `<button class="btn btn-sm" data-delivered="${o.id}">📦 Ya lo entregué</button>` : ''}
        </div>`).join('') : `<div class="empty"><div class="big">${staffView === 'active' ? '😌' : '📭'}</div><p>${staffView === 'active' ? 'No hay pedidos en curso.' : staffView === 'today' ? 'Aún no hay pedidos hoy.' : 'Aún no hay pedidos.'}</p></div>`}
    </div>
    <div class="sheet-foot"><button class="btn btn-light btn-lg btn-block" data-refresh>↻ Actualizar</button></div>`, () => clearTimeout(ordersTimer));
  sheet.addEventListener('click', async (e) => {
    const t = e.target.closest('button');
    if (!t) return;
    if ('refresh' in t.dataset) openStaffOrders();
    if (t.dataset.sview) { staffView = t.dataset.sview; store.set('staff_order_view', staffView); openStaffOrders(); }
    if (t.dataset.delivered) {
      t.disabled = true;
      try {
        await api(`${API}/orders/${t.dataset.delivered}/entregado`, { method: 'POST' });
        openStaffOrders();
      } catch (ex) { t.disabled = false; toast(ex.message, 4000); }
    }
  });
  ordersTimer = setTimeout(() => { if (document.body.contains(sheet)) openStaffOrders(); }, 20_000);
}

if (STAFF) {
  $('#staff-orders').addEventListener('click', openStaffOrders);
  $('#waiter-btn').addEventListener('click', askWaiterName);
  $('#staff-logout').addEventListener('click', async () => {
    if (!confirm('¿Cerrar sesión en este celular?')) return;
    await api(`${API}/logout`, { method: 'POST' }).catch(() => {});
    await api('/api/admin/logout', { method: 'POST' }).catch(() => {});
    staffLogin();
  });
}

init();
// Clientes (no meseros): la página se puede instalar como app; a quien ya pidió antes se le ofrece
if (!STAFF) {
  initInstall();
  if (store.get(LAST_ORDER_KEY)) offerInstall('Pide otra vez en dos toques desde tu pantalla de inicio.', 8000);
}
