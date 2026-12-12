import crypto from 'node:crypto';
import { store, mutateDoc } from './data.js';
import { HttpError, str, nowIso } from './util.js';

/**
 * Sorteo / giveaway (documento 'giveaway'), página pública /sorteo/:
 *
 *   active:       se muestra el aviso del sorteo en el menú de clientes
 *   title, subtitle
 *   participants: nombres (uno por boleto; repetir un nombre = más oportunidades)
 *   prizes:       premios en el orden en que se sortean
 *   draws:        [{ id, prize, prize_name, name, at }]  ganadores, en orden
 *
 * El ganador lo elige el servidor (crypto.randomInt) entre los participantes que aún no han ganado;
 * la ruleta solo anima el resultado. Solo el admin puede girar, editar, deshacer o reiniciar.
 */
const MAX_PARTICIPANTS = 3000;
const MAX_PRIZES = 30;

const empty = () => ({
  active: false,
  title: 'Gran sorteo Macaí',
  subtitle: '¡Gracias por participar! Sorteamos en vivo.',
  participants: [],
  prizes: Array.from({ length: 9 }, (_, i) => `Premio ${i + 1}`),
  draws: [],
  seq: 0,
  updated_at: nowIso(),
});

const key = (n) => String(n).trim().toLowerCase();

/** Participantes que todavía pueden ganar (mismo orden que la ruleta; igual en public/sorteo/sorteo.js). */
export function poolOf(g) {
  const won = new Set(g.draws.map((d) => key(d.name)));
  return g.participants.filter((n) => !won.has(key(n)));
}

export async function getGiveaway() {
  const doc = await store.getDoc('giveaway');
  return { ...empty(), ...(doc?.data || {}) };
}

const mutate = (fn) => mutateDoc('giveaway', empty, (g) => {
  for (const [k, v] of Object.entries(empty())) g[k] ??= v;
  const out = fn(g);
  g.updated_at = nowIso();
  return out;
});

/** Vista pública: todo lo necesario para dibujar la ruleta y la lista de ganadores. */
export function publicGiveaway(g) {
  return {
    active: !!g.active, title: g.title, subtitle: g.subtitle,
    participants: g.participants, prizes: g.prizes,
    draws: g.draws.map(({ id, prize, prize_name, name, at }) => ({ id, prize, prize_name, name, at })),
    updated_at: g.updated_at,
  };
}

const lines = (v, max, label, maxLen) => {
  const list = (Array.isArray(v) ? v : String(v ?? '').split(/\r?\n/))
    .map((x) => str(x, maxLen)).filter(Boolean);
  if (list.length > max) throw new HttpError(400, `Máximo ${max} ${label}`);
  return list;
};

export function updateGiveaway(b = {}) {
  return mutate((g) => {
    if (b.title !== undefined) g.title = str(b.title, 80) || 'Sorteo Macaí';
    if (b.subtitle !== undefined) g.subtitle = str(b.subtitle, 160);
    if (b.active !== undefined) g.active = b.active === true || b.active === '1' || b.active === 'true';
    if (b.participants !== undefined) g.participants = lines(b.participants, MAX_PARTICIPANTS, 'participantes', 60);
    if (b.prizes !== undefined) {
      const prizes = lines(b.prizes, MAX_PRIZES, 'premios', 80);
      if (!prizes.length) throw new HttpError(400, 'Escribe al menos un premio');
      if (prizes.length < g.draws.length) throw new HttpError(400, `Ya hay ${g.draws.length} ganadores: deja al menos ${g.draws.length} premios o deshaz algunos`);
      g.prizes = prizes;
      g.draws.forEach((d, i) => { d.prize = i; d.prize_name = prizes[i]; });
    }
    return publicGiveaway(g);
  });
}

/** Sortea el siguiente premio. */
export function spin() {
  return mutate((g) => {
    const prize = g.draws.length;
    if (prize >= g.prizes.length) throw new HttpError(409, `Ya se sortearon los ${g.prizes.length} premios`);
    const pool = poolOf(g);
    if (!pool.length) throw new HttpError(409, 'No quedan participantes en la ruleta');
    const name = pool[crypto.randomInt(pool.length)];
    g.seq = (g.seq || 0) + 1;
    const draw = { id: g.seq, prize, prize_name: g.prizes[prize], name, at: nowIso() };
    g.draws.push(draw);
    return { draw, state: publicGiveaway(g) };
  });
}

/** Deshace el último ganador (por ejemplo, si no se presentó). */
export function undoLast() {
  return mutate((g) => {
    if (!g.draws.length) throw new HttpError(409, 'Todavía no hay ganadores');
    g.draws.pop();
    return publicGiveaway(g);
  });
}

/** Borra todos los ganadores (conserva participantes y premios). */
export function resetDraws() {
  return mutate((g) => {
    g.draws = [];
    return publicGiveaway(g);
  });
}
