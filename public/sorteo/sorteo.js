import { $, esc, api, toast, store } from '/common.js';

/**
 * Sorteo Macaí (/sorteo/): ruleta con los nombres y lista de ganadores.
 * - Cualquiera ve la ruleta y los ganadores; la página se actualiza sola (cada 3 s) y, si el admin gira
 *   desde otro dispositivo, aquí también se ve girar hasta el ganador (para el en vivo).
 * - Solo el admin (misma contraseña del panel) puede girar, editar, deshacer o reiniciar.
 * - El ganador lo elige el servidor al azar; la ruleta solo lo anima.
 */
const COLORS = [
  ['#fe914e', '#fff'], ['#0dc0e0', '#fff'], ['#6b2d5c', '#fff'], ['#fff0e5', '#12304a'],
  ['#ff6f91', '#fff'], ['#4caf6e', '#fff'], ['#ffc94d', '#12304a'], ['#12304a', '#fff'],
];
const PLACEHOLDER = ['Macaí', 'Bowls', 'Açaí', 'Smoothies', 'Waffles', 'Macaí', 'Bowls', 'Açaí'];
const SOUND_KEY = 'macai_sorteo_sound';
const reduced = matchMedia('(prefers-reduced-motion: reduce)').matches;

let state = null;      // respuesta de /api/public/sorteo
let isAdmin = false;
let spinning = false;
let rot = 0;           // giro actual de la ruleta (radianes, sentido del reloj)
let lastTick = -1;
let sound = store.get(SOUND_KEY, true);

const key = (n) => String(n).trim().toLowerCase();
/** Participantes que siguen en la ruleta (misma regla que server/giveaway.js → poolOf). */
const poolOf = (s, draws = s.draws) => {
  const won = new Set(draws.map((d) => key(d.name)));
  return s.participants.filter((n) => !won.has(key(n)));
};

/* =============================== Ruleta =============================== */

const canvas = $('#wheel');
const ctx = canvas.getContext('2d');
let wheelNames = [];

function sizeCanvas() {
  const px = canvas.clientWidth * Math.min(devicePixelRatio || 1, 2);
  if (canvas.width !== px) { canvas.width = px; canvas.height = px; }
}

function fitText(text, maxW) {
  if (ctx.measureText(text).width <= maxW) return text;
  let t = text;
  while (t.length > 1 && ctx.measureText(`${t}…`).width > maxW) t = t.slice(0, -1);
  return `${t}…`;
}

function drawWheel() {
  sizeCanvas();
  const W = canvas.width, R = W / 2, names = wheelNames.length ? wheelNames : PLACEHOLDER;
  const n = names.length, seg = (Math.PI * 2) / n;
  ctx.clearRect(0, 0, W, W);
  ctx.save();
  ctx.translate(R, R);
  for (let i = 0; i < n; i++) {
    const a0 = -Math.PI / 2 + rot + i * seg;
    // con número impar de nombres, el último no repite el color del primero
    const [bg, fg] = COLORS[(n % COLORS.length === 1 && i === n - 1) ? 2 : i % COLORS.length];
    ctx.beginPath();
    ctx.moveTo(0, 0);
    ctx.arc(0, 0, R, a0, a0 + seg);
    ctx.closePath();
    ctx.fillStyle = wheelNames.length ? bg : (i % 2 ? '#fff0e5' : '#ffe2cc');
    ctx.fill();
    if (n <= 400) { ctx.strokeStyle = 'rgba(255,255,255,.7)'; ctx.lineWidth = Math.max(1, W / 400); ctx.stroke(); }

    // Nombre, de la orilla hacia el centro (solo si cabe)
    const arc = seg * R * 0.78;
    if (arc < 8) continue;
    const fs = Math.max(9, Math.min(W / 22, arc * 0.62));
    ctx.save();
    ctx.rotate(a0 + seg / 2);
    ctx.textAlign = 'right';
    ctx.textBaseline = 'middle';
    ctx.fillStyle = wheelNames.length ? fg : '#f57a2f';
    ctx.font = `700 ${fs}px Fredoka, Nunito, sans-serif`;
    ctx.fillText(fitText(names[i], R * 0.66), R * 0.92, 0);
    ctx.restore();
  }
  ctx.restore();
}

function buildLights() {
  const box = $('#lights');
  const count = 28;
  box.innerHTML = Array.from({ length: count }, (_, i) => {
    const a = (i / count) * Math.PI * 2;
    return `<span style="left:${50 + 48.6 * Math.cos(a)}%;top:${50 + 48.6 * Math.sin(a)}%"></span>`;
  }).join('');
}

/** Índice del nombre que está bajo la flecha. */
const underPointer = (n) => {
  const seg = (Math.PI * 2) / n;
  const a = ((-rot % (Math.PI * 2)) + Math.PI * 2) % (Math.PI * 2);
  return Math.floor(a / seg) % n;
};

/** Gira hasta que el ganador quede bajo la flecha. */
function spinTo(names, winner) {
  return new Promise((resolve) => {
    wheelNames = names;
    const n = names.length;
    const seg = (Math.PI * 2) / n;
    let idx = names.findIndex((x) => key(x) === key(winner));
    if (idx < 0) idx = 0;
    const jitter = (Math.random() - 0.5) * seg * 0.7;
    const target = (idx + 0.5) * seg + jitter;          // ángulo del ganador dentro de la ruleta
    const turns = reduced ? 2 : 7 + Math.floor(Math.random() * 3);
    const base = rot - (((rot % (Math.PI * 2)) + Math.PI * 2) % (Math.PI * 2));
    const end = base - target + Math.PI * 2 * turns + (Math.PI * 2);
    const start = rot, dist = end - start, dur = reduced ? 2500 : 8500;
    const t0 = performance.now();
    spinning = true;
    $('#wheel-box').classList.add('spinning');
    lastTick = -1;
    const ease = (t) => 1 - Math.pow(1 - t, 4);
    const frame = (now) => {
      const t = Math.min(1, (now - t0) / dur);
      rot = start + dist * ease(t);
      drawWheel();
      const cur = underPointer(n);
      if (cur !== lastTick) { lastTick = cur; tick(); $('#ticker').textContent = names[cur]; }
      if (t < 1) requestAnimationFrame(frame);
      else {
        spinning = false;
        $('#wheel-box').classList.remove('spinning');
        resolve();
      }
    };
    requestAnimationFrame(frame);
  });
}

/* =============================== Sonido =============================== */

let audio = null;
const ac = () => (audio ||= new (window.AudioContext || window.webkitAudioContext)());
function beep(freq, dur, type = 'square', vol = 0.05, at = 0) {
  if (!sound) return;
  try {
    const a = ac(), o = a.createOscillator(), g = a.createGain(), t = a.currentTime + at;
    o.type = type; o.frequency.value = freq;
    g.gain.setValueAtTime(vol, t);
    g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
    o.connect(g).connect(a.destination);
    o.start(t); o.stop(t + dur);
  } catch { /* sin audio */ }
}
const tick = () => beep(1400, 0.03, 'square', 0.03);
const fanfare = () => [523, 659, 784, 1046].forEach((f, i) => beep(f, i === 3 ? 0.6 : 0.18, 'triangle', 0.09, i * 0.14));

function renderSound() { $('#sound').textContent = sound ? '🔊' : '🔇'; }
$('#sound').addEventListener('click', () => {
  sound = !sound;
  store.set(SOUND_KEY, sound);
  renderSound();
  if (sound) { ac().resume?.(); tick(); }
});

/* ============================== Confeti ============================== */

function confetti() {
  if (reduced) return;
  const c = $('#confetti'), g = c.getContext('2d');
  c.width = innerWidth; c.height = innerHeight;
  const fruits = ['🍓', '🥭', '🫐', '🍌', '🥥', '🥝', '🍍', '💜', '🎉'];
  const parts = Array.from({ length: 160 }, (_, i) => ({
    x: Math.random() * c.width, y: -20 - Math.random() * c.height * 0.6,
    vx: (Math.random() - 0.5) * 3, vy: 2 + Math.random() * 4, r: Math.random() * Math.PI, vr: (Math.random() - 0.5) * 0.2,
    s: 6 + Math.random() * 8, color: COLORS[i % COLORS.length][0], emoji: i % 5 === 0 ? fruits[i % fruits.length] : null,
  }));
  const t0 = performance.now();
  const frame = (now) => {
    g.clearRect(0, 0, c.width, c.height);
    for (const p of parts) {
      p.x += p.vx; p.y += p.vy; p.r += p.vr; p.vy += 0.03;
      g.save(); g.translate(p.x, p.y); g.rotate(p.r);
      if (p.emoji) { g.font = `${p.s * 2.4}px serif`; g.fillText(p.emoji, 0, 0); } else { g.fillStyle = p.color; g.fillRect(-p.s / 2, -p.s / 4, p.s, p.s / 2); }
      g.restore();
    }
    if (now - t0 < 6000) requestAnimationFrame(frame); else g.clearRect(0, 0, c.width, c.height);
  };
  requestAnimationFrame(frame);
}

function showWinner(d) {
  fanfare();
  confetti();
  document.querySelector('.gw-win')?.remove();
  const el = document.createElement('div');
  el.className = 'gw-win';
  el.setAttribute('role', 'dialog');
  el.setAttribute('aria-label', 'Ganador');
  el.innerHTML = `<div class="gw-win-card">
      <div class="emoji">🎉</div>
      <p class="lbl">¡Felicidades!</p>
      <div class="name">${esc(d.name)}</div>
      <span class="gift">🎁 ${esc(d.prize_name)}</span>
      <div><button class="btn btn-lg" data-ok>¡Siguiente!</button></div>
    </div>`;
  const close = () => { el.remove(); render(); };
  el.addEventListener('click', (e) => { if (e.target === el || e.target.closest('[data-ok]')) close(); });
  document.body.appendChild(el);
}

/* ============================== Pantalla ============================== */

function render() {
  if (!state || spinning) return;
  const s = state;
  document.title = `${s.title} · Macaí Bowls`;
  $('#title').textContent = s.title;
  $('#subtitle').textContent = s.subtitle || '';
  const done = s.draws.length >= s.prizes.length;
  const live = $('#live');
  live.textContent = done ? '🏆 Sorteo terminado' : s.draws.length ? 'En vivo' : '🎁 Sorteo';
  live.classList.toggle('on', !done && s.draws.length > 0);

  const pool = poolOf(s);
  wheelNames = pool;
  drawWheel();
  if (!document.querySelector('.gw-win')) {
    $('#ticker').innerHTML = done ? '¡Gracias a todos por participar! 💜'
      : !s.participants.length ? 'Pronto anunciaremos a los participantes' : '&nbsp;';
  }
  $('#next').innerHTML = done ? '' : `Sigue: <b>${esc(s.prizes[s.draws.length])}</b> · ${pool.length} ${pool.length === 1 ? 'participante' : 'participantes'} en la ruleta`;
  $('#count').textContent = `${s.draws.length} de ${s.prizes.length}`;
  $('#prizes').innerHTML = s.prizes.map((p, i) => {
    const d = s.draws[i];
    return `<li class="${d ? 'won' : i === s.draws.length ? 'next' : ''}${d && d.id === freshId ? ' fresh' : ''}">
      <span class="n">${i + 1}</span>
      <div><div class="prize">${esc(p)}</div><div class="who${d ? '' : ' pending'}">${d ? esc(d.name) : 'Por sortear'}</div></div>
    </li>`;
  }).join('');
  $('#pool-info').textContent = s.participants.length ? `${s.participants.length} boletos participando.` : '';

  const spinBtn = $('#spin');
  spinBtn.disabled = done || !pool.length;
  spinBtn.textContent = done ? '🏆 Ya se sortearon todos' : `🎡 Girar por: ${s.prizes[s.draws.length]}`;
  $('#undo').disabled = !s.draws.length;
}
let freshId = null;

/** Llega un estado nuevo del servidor: si hay un ganador nuevo, se anima la ruleta. */
async function apply(next, { animate = true } = {}) {
  const prev = state;
  const newOne = prev && next.draws.length === prev.draws.length + 1
    && prev.draws.every((d, i) => d.id === next.draws[i]?.id) ? next.draws.at(-1) : null;
  if (newOne && animate && !spinning) {
    const names = poolOf(next, next.draws.slice(0, -1));
    await spinTo(names, newOne.name);
    state = next;
    freshId = newOne.id;
    showWinner(newOne);
    render();
    return;
  }
  if (spinning) return; // se aplica al terminar el giro (siguiente consulta)
  state = next;
  render();
}

let pollTimer = null;
async function poll() {
  clearTimeout(pollTimer);
  try {
    const next = await api('/api/public/sorteo');
    if (!state || next.updated_at !== state.updated_at) await apply(next);
  } catch { /* se reintenta */ }
  pollTimer = setTimeout(poll, document.hidden ? 15000 : 3000);
}
document.addEventListener('visibilitychange', () => { if (!document.hidden) poll(); });

/* =============================== Admin =============================== */

function sheet(html) {
  const root = $('#sheet-root');
  root.innerHTML = `<div class="sheet-backdrop" role="dialog" aria-modal="true"><div class="sheet gw-sheet">${html}</div></div>`;
  const bd = root.firstElementChild;
  bd.addEventListener('click', (e) => { if (e.target === bd || e.target.closest('[data-close]')) root.innerHTML = ''; });
  return bd;
}
const closeSheet = () => { $('#sheet-root').innerHTML = ''; };

function setAdmin(on) {
  isAdmin = on;
  $('#admin-bar').classList.toggle('hidden', !on);
  $('#lock').textContent = on ? '🔓' : '🔒';
  render();
}

function loginSheet() {
  const el = sheet(`
    <div class="sheet-title"><h2>🔐 Acceso admin</h2><button class="icon-btn" data-close aria-label="Cerrar">×</button></div>
    <form class="sheet-body" id="login-form" novalidate>
      <p class="muted" style="margin-top:0">Solo el equipo de Macaí puede girar la ruleta. Usa la contraseña del panel.</p>
      <input class="input" type="password" name="password" autocomplete="current-password" placeholder="Contraseña" required>
      <div class="error-msg hidden" data-error role="alert"></div>
    </form>
    <div class="sheet-foot"><button class="btn btn-lg btn-block" data-go>Entrar</button></div>`);
  const form = $('#login-form', el);
  const go = async () => {
    try {
      await api('/api/admin/login', { method: 'POST', body: { password: form.elements.password.value } });
      closeSheet();
      setAdmin(true);
      toast('Listo: ya puedes girar la ruleta 🎡');
    } catch (e) {
      const b = $('[data-error]', el); b.textContent = e.message; b.classList.remove('hidden');
    }
  };
  form.addEventListener('submit', (e) => { e.preventDefault(); go(); });
  $('[data-go]', el).addEventListener('click', go);
  setTimeout(() => form.elements.password.focus(), 50);
}

$('#lock').addEventListener('click', () => (isAdmin ? editSheet() : loginSheet()));

function editSheet() {
  const s = state;
  const el = sheet(`
    <div class="sheet-title"><h2>⚙️ Configurar sorteo</h2><button class="icon-btn" data-close aria-label="Cerrar">×</button></div>
    <form class="sheet-body" id="cfg" novalidate>
      <div class="field"><label for="g-title">Título</label><input class="input" id="g-title" name="title" maxlength="80" value="${esc(s.title)}"></div>
      <div class="field"><label for="g-sub">Subtítulo</label><input class="input" id="g-sub" name="subtitle" maxlength="160" value="${esc(s.subtitle)}"></div>
      <label class="check-field"><input type="checkbox" name="active" ${s.active ? 'checked' : ''}> Mostrar aviso del sorteo en el menú de clientes</label>
      <div class="field">
        <label for="g-people">Participantes <span class="muted small" data-n></span></label>
        <textarea class="input" id="g-people" name="participants" rows="8" placeholder="Un nombre por renglón&#10;@ana.lopez&#10;Carlos M.">${esc(s.participants.join('\n'))}</textarea>
        <div class="hint">Uno por renglón. Si alguien tiene varios boletos, repite su nombre. Quien ya ganó sale de la ruleta.</div>
      </div>
      <div class="field">
        <label for="g-prizes">Premios <span class="muted small">(en el orden en que se sortean)</span></label>
        <textarea class="input" id="g-prizes" name="prizes" rows="9">${esc(s.prizes.join('\n'))}</textarea>
        <div class="hint">Uno por renglón. Ej. "Bowl Grande", "Smoothie + Waffle"…</div>
      </div>
      <div class="field"><button type="button" class="btn btn-ghost btn-sm gw-danger" data-reset ${s.draws.length ? '' : 'disabled'}>🗑️ Borrar todos los ganadores</button></div>
      <div class="error-msg hidden" data-error role="alert"></div>
    </form>
    <div class="sheet-foot"><button class="btn btn-lg btn-block" data-save>Guardar</button></div>`);
  const form = $('#cfg', el);
  const count = () => { $('[data-n]', el).textContent = `(${form.elements.participants.value.split('\n').filter((x) => x.trim()).length})`; };
  form.elements.participants.addEventListener('input', count);
  count();
  const fail = (e) => { const b = $('[data-error]', el); b.textContent = e.message; b.classList.remove('hidden'); };
  $('[data-save]', el).addEventListener('click', async () => {
    try {
      const next = await api('/api/admin/sorteo', { method: 'PUT', body: {
        title: form.elements.title.value, subtitle: form.elements.subtitle.value, active: form.elements.active.checked,
        participants: form.elements.participants.value, prizes: form.elements.prizes.value,
      } });
      closeSheet();
      await apply(next, { animate: false });
      toast('✓ Sorteo guardado');
    } catch (e) { if (e.status === 401) { closeSheet(); setAdmin(false); loginSheet(); } else fail(e); }
  });
  $('[data-reset]', el).addEventListener('click', async () => {
    if (!confirm('¿Borrar todos los ganadores? Todos regresan a la ruleta.')) return;
    try { await apply(await api('/api/admin/sorteo/reset', { method: 'POST' }), { animate: false }); closeSheet(); toast('Ganadores borrados'); } catch (e) { fail(e); }
  });
}

$('#edit').addEventListener('click', editSheet);

$('#spin').addEventListener('click', async () => {
  if (spinning) return;
  const btn = $('#spin');
  btn.disabled = true;
  ac().resume?.();
  try {
    const { state: next } = await api('/api/admin/sorteo/spin', { method: 'POST' });
    await apply(next);
  } catch (e) {
    if (e.status === 401) { setAdmin(false); loginSheet(); } else toast(e.message, 4000);
    render();
  }
});

$('#undo').addEventListener('click', async () => {
  const last = state?.draws.at(-1);
  if (!last || !confirm(`¿Deshacer el último ganador (${last.name} · ${last.prize_name})? Regresa a la ruleta.`)) return;
  try { await apply(await api('/api/admin/sorteo/undo', { method: 'POST' }), { animate: false }); toast('Último ganador deshecho'); } catch (e) { toast(e.message, 4000); }
});

$('#logout').addEventListener('click', async () => {
  await api('/api/admin/logout', { method: 'POST' }).catch(() => {});
  document.body.classList.remove('presenting');
  setAdmin(false);
});

$('#present').addEventListener('click', async () => {
  const on = !document.body.classList.contains('presenting');
  document.body.classList.toggle('presenting', on);
  $('#present').textContent = on ? '↙️ Salir de pantalla completa' : '📺 Pantalla completa';
  try { if (on) await document.documentElement.requestFullscreen?.(); else if (document.fullscreenElement) await document.exitFullscreen(); } catch { /* no disponible */ }
  drawWheel();
});
document.addEventListener('fullscreenchange', () => {
  if (!document.fullscreenElement && document.body.classList.contains('presenting')) $('#present').click();
});

/* ============================== Inicio ============================== */

addEventListener('resize', () => drawWheel());
buildLights();
renderSound();
drawWheel();
api('/api/admin/me').then(() => setAdmin(true)).catch(() => {});
poll();
document.fonts?.ready.then(() => drawWheel());
