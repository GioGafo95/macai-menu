import { $, esc, money, setCurrency, api, toast, toppingsText } from './common.js';
import { initInstall, offerInstall } from './install.js';

const params = new URLSearchParams(location.search);
const token = params.get('t');
const isNew = params.get('nuevo') === '1';
let timer;

const FLOW = {
  delivery: [['nuevo', 'Pedido recibido'], ['preparando', 'Preparando'], ['listo', 'Listo'], ['en_camino', 'En camino'], ['entregado', 'Entregado']],
  pickup: [['nuevo', 'Pedido recibido'], ['preparando', 'Preparando'], ['listo', 'Listo para recoger'], ['entregado', 'Entregado']],
  dine_in: [['nuevo', 'Pedido recibido'], ['preparando', 'Preparando'], ['listo', 'Listo'], ['entregado', 'Entregado']],
};

async function load() {
  if (!token) return renderError('No encontramos tu pedido.');
  try {
    const o = await api(`/api/public/orders/${encodeURIComponent(token)}`);
    render(o);
    clearTimeout(timer);
    if (!['entregado', 'cancelado'].includes(o.status)) timer = setTimeout(load, 15000);
  } catch (e) {
    if (e.status === 404) renderError('No encontramos tu pedido. Revisa el enlace.');
    else timer = setTimeout(load, 15000);
  }
}

function renderError(msg) {
  $('#root').innerHTML = `<div class="card empty"><div class="big">🔍</div><p>${esc(msg)}</p><a class="btn" href="/">Ir al menú</a></div>`;
}

function render(o) {
  setCurrency(o.locale, o.currency);
  document.title = `Pedido #${o.id} · ${o.business_name}`;
  const flow = FLOW[o.fulfillment] || FLOW.delivery;
  const idx = flow.findIndex(([k]) => k === o.status);
  const cancelled = o.status === 'cancelado';

  $('#root').innerHTML = `
    <a href="/"><img class="track-logo" src="/logo.png" alt="${esc(o.business_name)}"></a>
    <div class="card success-head">
      <div class="big">${cancelled ? '❌' : o.status === 'entregado' ? '🎉' : isNew && o.status === 'nuevo' ? '✅' : '🥣'}</div>
      <h1>${cancelled ? 'Pedido cancelado' : isNew && o.status === 'nuevo' ? '¡Pedido enviado!' : `Pedido #${o.id}`}</h1>
      <p class="muted" style="margin:0">
        ${cancelled ? 'Si tienes dudas, escríbenos por WhatsApp.'
          : `Pedido <strong>#${o.id}</strong> · ${esc(o.customer_name)}${o.estimated_time && o.status !== 'entregado' ? `<br>Tiempo estimado: ${esc(o.estimated_time)}` : ''}`}
      </p>
    </div>

    ${o.scheduled_for && !cancelled && o.status !== 'entregado' ? `<div class="card scheduled-card">⏰ <strong>Pedido programado</strong> para ${esc(whenText(o.scheduled_for))}. Lo empezamos a preparar a tiempo.</div>` : ''}

    ${!cancelled && o.status !== 'entregado' && pushSupported() ? `
    <div class="card push-card" id="push-card">
      <div><strong>🔔 ¿Te avisamos?</strong><span class="muted small">Recibe una notificación cuando tu pedido esté listo o vaya en camino.</span></div>
      <button class="btn btn-light btn-sm" id="push-on">${Notification.permission === 'granted' && pushDone() ? '✓ Activado' : 'Avísame'}</button>
    </div>` : ''}

    ${!cancelled ? `
    <div class="card">
      <h2>Estado</h2>
      <ol class="timeline">
        ${flow.map(([k, label], i) => `
          <li class="${i < idx || o.status === 'entregado' ? 'done' : i === idx ? 'current' : ''}">
            <span class="dot">${i < idx || o.status === 'entregado' ? '✓' : i + 1}</span>${esc(label)}
          </li>`).join('')}
      </ol>
      <p class="muted small" style="margin:8px 0 0">Esta página se actualiza sola.</p>
    </div>` : ''}

    ${o.payment_method === 'transfer' && !o.paid && !cancelled ? `
    <div class="card">
      <h2>🏦 Paga por transferencia</h2>
      <p style="margin:0">Total a transferir: <strong>${money(o.total)}</strong></p>
      ${o.bank_info ? `<div class="box" id="bank">${esc(o.bank_info)}</div>
      <div class="actions" style="grid-template-columns:1fr">
        <button class="btn btn-light" id="copy-bank">Copiar datos bancarios</button>
      </div>` : ''}
      <p class="muted small" style="margin:10px 0 0">Usa como concepto: <strong>Pedido ${o.id}</strong>.</p>
      <div class="receipt-box">
        ${o.receipt_url ? `<div class="receipt-ok">✅ Recibimos tu comprobante. Lo revisamos y confirmamos tu pago.</div>` : ''}
        <label class="btn ${o.receipt_url ? 'btn-ghost' : ''} btn-block receipt-btn">
          <input type="file" accept="image/*" id="receipt-file" hidden>
          🧾 ${o.receipt_url ? 'Cambiar comprobante' : 'Subir foto del comprobante'}
        </label>
      </div>
    </div>` : ''}

    ${o.paid ? '<div class="card"><strong>✅ Pago recibido.</strong> ¡Gracias!</div>' : ''}

    ${o.loyalty_reward && !cancelled ? `<div class="card loyalty-win">🎁 <strong>¡Completaste tu tarjeta de lealtad!</strong><br>Te ganaste: ${esc(o.loyalty_reward)}. Pídelo al recibir tu pedido o en tu próxima visita.</div>` : ''}

    ${o.review_url ? `
    <div class="card review-card">
      <div class="stars" aria-hidden="true">★★★★★</div>
      <h2>¿Qué tal estuvo todo?</h2>
      <p class="muted" style="margin:0 0 12px">Tu reseña en Google nos ayuda muchísimo a crecer. ¡Toma menos de un minuto!</p>
      <a class="btn btn-lg btn-block" href="${esc(o.review_url)}" target="_blank" rel="noopener">⭐ Dejar mi reseña en Google</a>
    </div>` : ''}

    <div class="card">
      <h2>Resumen</h2>
      ${o.items.map((i) => `
        <div class="line-item">
          <div>
            <div><strong>${i.quantity}×</strong> ${esc(i.name)}</div>
            ${i.toppings.length ? `<div class="extra">${toppingsText(i.toppings)}</div>` : ''}
            ${i.note ? `<div class="extra">📝 ${esc(i.note)}</div>` : ''}
          </div>
          <div>${money(i.line_total)}</div>
        </div>`).join('')}
      <div class="totals">
        <div class="row"><span>Subtotal</span><span>${money(o.subtotal)}</span></div>
        ${o.fulfillment === 'delivery' ? `<div class="row"><span>Envío${o.zone ? ` (${esc(o.zone)})` : ''}</span><span>${o.delivery_fee > 0 ? money(o.delivery_fee) : 'Gratis'}</span></div>` : ''}
        ${o.discount ? `<div class="row discount"><span>Descuento${o.coupon ? ` (${esc(o.coupon)})` : ''}</span><span>−${money(o.discount)}</span></div>` : ''}
        <div class="row total"><span>Total</span><span>${money(o.total)}</span></div>
      </div>
      <div class="box" style="background:#f4f5f2">
${o.fulfillment === 'delivery' ? `🛵 Envío a: ${esc(o.address)}` : o.fulfillment === 'dine_in' ? `🍽️ Para comer aquí${o.table ? ` · Mesa ${esc(o.table)}` : ''}${o.pickup_address ? `: ${esc(o.pickup_address)}` : ''}` : `🥡 Para llevar · recoges en tienda${o.pickup_address ? `: ${esc(o.pickup_address)}` : ''}`}
${o.payment_method === 'cash' ? `💵 Efectivo${o.cash_amount ? ` · pagas con ${money(o.cash_amount)} (cambio ${money(o.change_due)})` : ''}` : o.payment_method === 'card' ? '💳 Tarjeta (pagas en sucursal)' : '🏦 Transferencia'}${o.notes ? `\n💬 ${esc(o.notes)}` : ''}</div>
    </div>

    <div class="actions">
      ${o.whatsapp_url ? `<a class="btn btn-wa btn-lg" href="${esc(o.whatsapp_url)}" target="_blank" rel="noopener">💬 Enviar pedido por WhatsApp</a>` : ''}
      <a class="btn btn-ghost" href="/">Volver al menú</a>
    </div>`;

  $('#receipt-file')?.addEventListener('change', async (e) => {
    const file = e.target.files[0];
    if (!file) return;
    const label = e.target.closest('label');
    label.classList.add('loading');
    label.lastChild.textContent = ' Subiendo…';
    try {
      const fd = new FormData();
      fd.append('image', await shrink(file));
      await api(`/api/public/orders/${encodeURIComponent(token)}/receipt`, { method: 'POST', body: fd });
      toast('✅ Comprobante enviado');
      load();
    } catch (err) {
      toast(err.message, 4000);
      label.classList.remove('loading');
      label.lastChild.textContent = ' Subir foto del comprobante';
    }
  });
  $('#push-on')?.addEventListener('click', enablePush);

  $('#copy-bank')?.addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(`${o.bank_info}\nMonto: ${money(o.total)}\nConcepto: Pedido ${o.id}`);
      toast('Datos copiados');
    } catch {
      toast('No se pudo copiar. Mantén presionado el texto para copiarlo.');
    }
  });
}

/* ---------- Helpers: hora programada, foto del comprobante y avisos push ---------- */
function whenText(iso) {
  const d = new Date(iso);
  const now = new Date();
  const day = (x) => new Date(x.toLocaleDateString('en-CA', { timeZone: 'America/Mazatlan' })).getTime();
  const diff = Math.round((day(d) - day(now)) / 86_400_000);
  const time = d.toLocaleTimeString('es-MX', { hour: 'numeric', minute: '2-digit', timeZone: 'America/Mazatlan' });
  return `${diff === 0 ? 'hoy' : diff === 1 ? 'mañana' : d.toLocaleDateString('es-MX', { weekday: 'long', day: 'numeric', timeZone: 'America/Mazatlan' })} a las ${time}`;
}

/** Reduce la foto (los comprobantes de celular pesan varios MB) a JPG de máx. 1600 px. */
async function shrink(file) {
  try {
    const img = await createImageBitmap(file);
    const k = Math.min(1, 1600 / Math.max(img.width, img.height));
    const c = Object.assign(document.createElement('canvas'), { width: Math.round(img.width * k), height: Math.round(img.height * k) });
    c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
    const blob = await new Promise((r) => c.toBlob(r, 'image/jpeg', 0.85));
    return blob ? new File([blob], 'comprobante.jpg', { type: 'image/jpeg' }) : file;
  } catch { return file; }
}

const PUSH_KEY = `macai_push_${token}`;
const pushSupported = () => 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;
const pushDone = () => localStorage.getItem(PUSH_KEY) === '1';
const b64 = (s) => { const p = '='.repeat((4 - (s.length % 4)) % 4); const raw = atob((s + p).replace(/-/g, '+').replace(/_/g, '/')); return Uint8Array.from(raw, (ch) => ch.charCodeAt(0)); };
async function enablePush() {
  const btn = $('#push-on');
  try {
    btn.disabled = true;
    if (await Notification.requestPermission() !== 'granted') throw new Error('Activa las notificaciones para este sitio en tu navegador.');
    await navigator.serviceWorker.register('/sw.js');
    const reg = await navigator.serviceWorker.ready;
    const { key } = await api('/api/public/push-key');
    const sub = await reg.pushManager.getSubscription() || await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: b64(key) });
    await api(`/api/public/orders/${encodeURIComponent(token)}/push`, { method: 'POST', body: { subscription: sub.toJSON() } });
    localStorage.setItem(PUSH_KEY, '1');
    btn.textContent = '✓ Activado';
    toast('🔔 Listo: te avisamos cuando cambie tu pedido');
  } catch (e) {
    btn.disabled = false;
    toast(/iPhone|iPad/.test(navigator.userAgent) && !navigator.standalone ? 'En iPhone: agrega esta página a tu pantalla de inicio para recibir avisos.' : e.message, 5000);
  }
}

document.addEventListener('visibilitychange', () => { if (!document.hidden) load(); });
load();
initInstall();
offerInstall('Sigue tu pedido y vuelve a pedir en dos toques desde tu pantalla de inicio.', 4000);
