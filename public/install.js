/**
 * Página de pedidos instalable como app ("Macaí Bowls" en la pantalla de inicio).
 *  - Android / Chrome / Edge: el navegador avisa (beforeinstallprompt) y se instala con un toque.
 *  - iPhone / iPad (Safari): no hay aviso automático; se explica cómo "Agregar a inicio".
 * Si la persona dice "Ahora no", no se vuelve a ofrecer en 14 días.
 */
const SNOOZE_KEY = 'macai_app_install_snooze';
const isStandalone = () => matchMedia('(display-mode: standalone)').matches || navigator.standalone === true;
const isIos = () => /iphone|ipad|ipod/i.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
const snoozed = () => Date.now() < Number(localStorage.getItem(SNOOZE_KEY) || 0);
const snooze = () => localStorage.setItem(SNOOZE_KEY, String(Date.now() + 14 * 86_400_000));

let promptEvent = null;
let pendingOffer = null; // mensaje para mostrar en cuanto el navegador permita instalar

const canInstall = () => !isStandalone() && (!!promptEvent || isIos());

function syncButtons() {
  document.querySelectorAll('[data-install-app]').forEach((b) => b.classList.toggle('hidden', !canInstall()));
}

/** Registra el service worker y prepara los botones [data-install-app]. */
export function initInstall() {
  if ('serviceWorker' in navigator) {
    window.addEventListener('load', () => navigator.serviceWorker.register('/sw.js').catch(() => {}));
  }
  window.addEventListener('beforeinstallprompt', (e) => {
    e.preventDefault();
    promptEvent = e;
    syncButtons();
    if (pendingOffer) { const m = pendingOffer; pendingOffer = null; offerInstall(m); }
  });
  window.addEventListener('appinstalled', () => {
    promptEvent = null;
    document.querySelector('.install-banner')?.remove();
    syncButtons();
  });
  document.addEventListener('click', (e) => {
    if (e.target.closest('[data-install-app]')) showBanner('Tenla en tu pantalla de inicio y pide en dos toques.', true);
  });
  syncButtons();
}

/** Ofrece instalar con un aviso abajo (respeta el "Ahora no" de los últimos 14 días). */
export function offerInstall(message, delay = 0) {
  if (isStandalone() || snoozed()) return;
  if (!promptEvent && !isIos()) { pendingOffer = message; return; }
  setTimeout(() => showBanner(message), delay);
}

function showBanner(message, force = false) {
  if (document.querySelector('.install-banner') || !canInstall() || (!force && snoozed())) return;
  const ios = !promptEvent;
  const el = document.createElement('div');
  el.className = 'install-banner';
  el.setAttribute('role', 'dialog');
  el.setAttribute('aria-label', 'Instalar la app de Macaí Bowls');
  el.innerHTML = `<img src="/icons/icon-192.png" alt="" width="44" height="44">
    <div><b>Instala la app de Macaí</b><span>${ios
      ? 'Toca <strong>Compartir</strong> ⬆️ y luego <strong>Agregar a inicio</strong>.'
      : message}</span></div>
    ${ios ? '' : '<button type="button" class="btn btn-sm" data-install>Instalar</button>'}
    <button type="button" class="install-close" data-later aria-label="Ahora no">✕</button>`;
  el.querySelector('[data-install]')?.addEventListener('click', async () => {
    el.remove();
    promptEvent.prompt();
    const { outcome } = await promptEvent.userChoice.catch(() => ({}));
    if (outcome !== 'accepted') snooze();
    promptEvent = null;
    syncButtons();
  });
  el.querySelector('[data-later]').addEventListener('click', () => { snooze(); el.remove(); });
  document.body.appendChild(el);
}
