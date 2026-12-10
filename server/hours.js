/**
 * Horario del negocio y pedidos programados.
 * Ajustes:
 *   auto_hours: '1' = abre y cierra solo según open_hours (el interruptor "Abierto" sigue mandando: apagado = cerrado)
 *   open_hours: JSON { "0": "14:00-20:00", "1": "13:00-21:00", … } (0 = domingo; vacío = cerrado ese día)
 *   schedule_enabled: '1' = el cliente puede programar su pedido (y pedir aunque estemos cerrados, para cuando abramos)
 *   schedule_days: cuántos días adelante (0 = solo hoy)
 *   schedule_lead_min: minutos mínimos de anticipación
 * Hora local: America/Mazatlan (UTC−7 todo el año).
 */
import { HttpError } from './util.js';

const OFFSET_MIN = -7 * 60;
const DAY = 86_400_000;
const WD = ['domingo', 'lunes', 'martes', 'miércoles', 'jueves', 'viernes', 'sábado'];
const SLOT_MIN = 30;

/** Fecha/hora "local" como si fuera UTC (para leer día y minutos sin zona horaria). */
const local = (d) => new Date(d.getTime() + OFFSET_MIN * 60_000);
const fromLocal = (ms) => new Date(ms - OFFSET_MIN * 60_000);
const toMin = (hhmm) => { const m = /^(\d{1,2}):(\d{2})$/.exec(String(hhmm).trim()); return m ? Number(m[1]) * 60 + Number(m[2]) : null; };
const hhmm = (min) => `${Math.floor(min / 60)}:${String(min % 60).padStart(2, '0')}`;

export function parseHours(raw) {
  let obj = {};
  try { obj = typeof raw === 'string' ? JSON.parse(raw || '{}') : raw || {}; } catch { obj = {}; }
  const out = {};
  for (let d = 0; d < 7; d++) {
    const m = /^\s*(\d{1,2}:\d{2})\s*-\s*(\d{1,2}:\d{2})\s*$/.exec(obj[d] || '');
    if (!m) continue;
    const open = toMin(m[1]), close = toMin(m[2]);
    if (open !== null && close !== null && close > open && close <= 24 * 60) out[d] = [open, close];
  }
  return out;
}

/** Valida y normaliza lo que manda el panel. */
export function normalizeHours(raw) {
  const h = parseHours(raw);
  return JSON.stringify(Object.fromEntries(Object.entries(h).map(([d, [o, c]]) => [d, `${hhmm(o).padStart(5, '0')}-${hhmm(c).padStart(5, '0')}`])));
}

const hasHours = (s) => Object.keys(parseHours(s.open_hours)).length > 0;
export const autoHoursOn = (s) => s.auto_hours === '1' && hasHours(s);
export const scheduleOn = (s) => s.schedule_enabled === '1' && hasHours(s);

export function withinHours(s, date = new Date()) {
  const l = local(date);
  const span = parseHours(s.open_hours)[l.getUTCDay()];
  const min = l.getUTCHours() * 60 + l.getUTCMinutes();
  return !!span && min >= span[0] && min < span[1];
}

/** ¿Se reciben pedidos para ahorita? */
export function openNow(s, date = new Date()) {
  if (s.store_open !== '1') return false;
  return autoHoursOn(s) ? withinHours(s, date) : true;
}

/** Próxima apertura (para "Abrimos hoy a las 13:00"). */
export function nextOpening(s, date = new Date()) {
  const h = parseHours(s.open_hours);
  const l = local(date);
  const today = Date.UTC(l.getUTCFullYear(), l.getUTCMonth(), l.getUTCDate());
  const nowMin = l.getUTCHours() * 60 + l.getUTCMinutes();
  for (let i = 0; i < 8; i++) {
    const wd = (l.getUTCDay() + i) % 7;
    if (!h[wd] || (i === 0 && nowMin >= h[wd][0])) continue;
    const when = i === 0 ? 'hoy' : i === 1 ? 'mañana' : `el ${WD[wd]}`;
    return { at: fromLocal(today + i * DAY + h[wd][0] * 60_000).toISOString(), label: `${when} a las ${hhmm(h[wd][0])}` };
  }
  return null;
}

/** Horarios que el cliente puede elegir para programar (cada 30 min dentro del horario). */
export function scheduleSlots(s, date = new Date()) {
  if (!scheduleOn(s)) return [];
  const h = parseHours(s.open_hours);
  const days = Math.min(7, Math.max(0, Number(s.schedule_days) || 0));
  const lead = Math.max(15, Number(s.schedule_lead_min) || 45);
  const earliest = date.getTime() + lead * 60_000;
  const l = local(date);
  const today = Date.UTC(l.getUTCFullYear(), l.getUTCMonth(), l.getUTCDate());
  const out = [];
  for (let i = 0; i <= days; i++) {
    const dayMs = today + i * DAY;
    const wd = new Date(dayMs).getUTCDay();
    if (!h[wd]) continue;
    const label = i === 0 ? 'Hoy' : i === 1 ? 'Mañana' : WD[wd][0].toUpperCase() + WD[wd].slice(1);
    // Se puede pedir hasta la hora de cierre; el primer horario es la apertura (o un poco después)
    for (let m = h[wd][0] + SLOT_MIN; m <= h[wd][1]; m += SLOT_MIN) {
      const at = fromLocal(dayMs + m * 60_000);
      if (at.getTime() < earliest) continue;
      out.push({ at: at.toISOString(), day: label, time: hhmm(m) });
    }
  }
  return out;
}

/** Valida la hora programada que manda el cliente; devuelve ISO o null (= lo antes posible). */
export function parseScheduled(s, v, date = new Date()) {
  if (v === undefined || v === null || v === '') return null;
  if (!scheduleOn(s)) throw new HttpError(400, 'Por ahora no se pueden programar pedidos');
  const t = Date.parse(v);
  if (Number.isNaN(t)) throw new HttpError(400, 'Hora programada inválida');
  const slot = scheduleSlots(s, date).find((x) => Math.abs(Date.parse(x.at) - t) < 60_000);
  if (!slot) throw new HttpError(400, 'Esa hora ya no está disponible. Elige otra.');
  return slot.at;
}

/** "hoy 7:30 p.m." / "mañana 2:00 p.m." para textos. */
export function scheduledLabel(iso, date = new Date()) {
  if (!iso) return '';
  const l = local(new Date(iso));
  const n = local(date);
  const diff = Math.round((Date.UTC(l.getUTCFullYear(), l.getUTCMonth(), l.getUTCDate()) - Date.UTC(n.getUTCFullYear(), n.getUTCMonth(), n.getUTCDate())) / DAY);
  const day = diff === 0 ? 'hoy' : diff === 1 ? 'mañana' : `el ${WD[l.getUTCDay()]} ${l.getUTCDate()}`;
  return `${day} a las ${hhmm(l.getUTCHours() * 60 + l.getUTCMinutes())}`;
}
