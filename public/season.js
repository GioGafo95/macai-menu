/**
 * Temas de temporada para la página de clientes.
 * Ajuste "season_theme" (panel → Ajustes → Página de clientes):
 *   auto     → Navidad del 1 de diciembre al 6 de enero (Día de Reyes)
 *   navidad  → siempre
 *   off      → nunca
 */

export function activeSeason(S, now = new Date()) {
  const mode = S.season_theme || 'auto';
  if (mode === 'off') return '';
  if (mode === 'navidad') return 'navidad';
  const m = now.getMonth(), d = now.getDate();
  return m === 11 || (m === 0 && d <= 6) ? 'navidad' : '';
}

/** Textos de la portada según la temporada. */
export function seasonHero(season) {
  if (season !== 'navidad') return null;
  const now = new Date();
  const nye = now.getMonth() === 11 && now.getDate() >= 26;
  const reyes = now.getMonth() === 0;
  return {
    hello: reyes ? '¡Feliz Día de Reyes! 👑' : nye ? '¡Feliz Año Nuevo! 🥂' : '¡Jo, jo, jo! 🎅',
    title: reyes ? '¿Qué se te antoja <span class="hl">con tu rosca</span>?'
      : nye ? '¿Qué se te antoja <span class="hl">para empezar el año</span>?'
      : '¿Qué se te antoja <span class="hl">esta Navidad</span>?',
    icon: '🎄',
  };
}

const HAT = `<svg class="xmas-hat" viewBox="0 0 64 56" aria-hidden="true">
  <path d="M10 44C14 24 26 8 44 6c8-1 14 4 14 10-6-4-12-2-14 4-3 8-2 16-1 24z" fill="#e23b3b"/>
  <path d="M44 6c8-1 14 4 14 10-4-3-9-3-12 0" fill="#c22c2c"/>
  <circle cx="57" cy="19" r="6" fill="#fff" stroke="#e8eef2" stroke-width="1.5"/>
  <rect x="4" y="40" width="46" height="13" rx="6.5" fill="#fff" stroke="#e8eef2" stroke-width="1.5"/>
</svg>`;

const DECOR = `<svg class="xmas-decor" viewBox="0 0 150 90" aria-hidden="true">
  <g fill="none" stroke-linecap="round">
    <path d="M150 6C118 10 96 20 74 40" stroke="#2f8f57" stroke-width="5"/>
    <path d="M128 10l-6-12M116 14l-10-9M104 20l-12-6M92 27l-13-3M128 10l4 12M116 14l2 13M104 20l0 13M92 27l-2 13" stroke="#3aa866" stroke-width="3.2"/>
  </g>
  <line x1="98" y1="22" x2="98" y2="48" stroke="#c9a227" stroke-width="1.5"/>
  <circle cx="98" cy="57" r="10" fill="#e23b3b"/><path d="M92 54a7 7 0 0 1 6-4" stroke="#fff" stroke-opacity=".7" stroke-width="2.2" fill="none" stroke-linecap="round"/>
  <rect x="95" y="45" width="6" height="4" rx="1" fill="#c9a227"/>
  <line x1="126" y1="12" x2="126" y2="30" stroke="#c9a227" stroke-width="1.5"/>
  <circle cx="126" cy="37" r="7.5" fill="#f2b821"/><path d="M121.5 35a5 5 0 0 1 4-3" stroke="#fff" stroke-opacity=".7" stroke-width="2" fill="none" stroke-linecap="round"/>
  <rect x="123.5" y="28" width="5" height="3.5" rx="1" fill="#c9a227"/>
  <line x1="78" y1="36" x2="78" y2="58" stroke="#c9a227" stroke-width="1.5"/>
  <circle cx="78" cy="65" r="7" fill="#0dc0e0"/><path d="M73.5 63a5 5 0 0 1 4-3" stroke="#fff" stroke-opacity=".7" stroke-width="2" fill="none" stroke-linecap="round"/>
  <rect x="75.5" y="56" width="5" height="3.5" rx="1" fill="#c9a227"/>
</svg>`;

export function applySeason(season) {
  if (season !== 'navidad') return;
  const body = document.body;
  body.classList.add('xmas');
  document.querySelector('meta[name="theme-color"]')?.setAttribute('content', '#e4f8fc');

  // Gorro de Santa sobre el logo
  const logo = document.querySelector('.topbar-logo');
  if (logo && !logo.parentElement.classList.contains('logo-wrap')) {
    const wrap = document.createElement('span');
    wrap.className = 'logo-wrap';
    logo.replaceWith(wrap);
    wrap.append(logo);
    wrap.insertAdjacentHTML('beforeend', HAT);
  }

  // Serie de luces bajo el encabezado
  const top = document.querySelector('.topbar');
  if (top && !top.querySelector('.xmas-lights')) {
    top.insertAdjacentHTML('beforeend', `<div class="xmas-lights" aria-hidden="true">${'<i></i>'.repeat(22)}</div>`);
  }

  // Bolsa → regalo
  const ico = document.querySelector('.cart-ico');
  if (ico) ico.textContent = '🎁';

  // Nieve (ligera; sin animación si el cliente pidió reducir movimiento)
  if (matchMedia('(prefers-reduced-motion: reduce)').matches || document.querySelector('.snow')) return;
  const snow = document.createElement('div');
  snow.className = 'snow';
  snow.setAttribute('aria-hidden', 'true');
  const n = window.innerWidth < 600 ? 22 : 36;
  let html = '';
  for (let i = 0; i < n; i++) {
    const size = 6 + Math.random() * 10;
    const dur = 9 + Math.random() * 10;
    const flake = Math.random() < 0.45 ? '❄' : '';
    html += `<i class="${flake ? 'f' : ''}" style="left:${(Math.random() * 100).toFixed(1)}%;--s:${size.toFixed(1)}px;--d:${dur.toFixed(1)}s;--delay:-${(Math.random() * dur).toFixed(1)}s;--x:${(Math.random() * 60 - 30).toFixed(0)}px;--o:${(0.45 + Math.random() * 0.5).toFixed(2)}">${flake}</i>`;
  }
  snow.innerHTML = html;
  body.append(snow);
}

/** Pone la decoración de ramas y esferas en la portada (después de pintarla). */
export function decorateHero(season, box) {
  if (season !== 'navidad' || !box) return;
  box.querySelector('.hero3')?.insertAdjacentHTML('afterbegin', DECOR);
}
