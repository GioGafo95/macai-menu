import webpush from 'web-push';
import { store, mutateDoc } from './data.js';
import { HttpError } from './util.js';

/**
 * Notificaciones push del panel (app "Macaí Admin"): avisan de pedidos nuevos aunque la app esté cerrada.
 * Documento 'push' (privado, nunca sale completo del servidor):
 *   vapid:   { publicKey, privateKey }  llaves del servidor, se crean solas la primera vez
 *   subject: https://… del panel (lo piden Apple y Google para identificar al remitente)
 *   subs:    [{ endpoint, keys: { p256dh, auth }, label, created_at }]  un registro por celular/navegador
 */
const KEY = 'push';
const MAX_SUBS = 20;
const empty = () => ({ vapid: null, subject: '', subs: [] });

/** Llave pública para que el navegador se suscriba (la crea si aún no existe). */
export async function publicKey() {
  const doc = (await store.getDoc(KEY))?.data;
  if (doc?.vapid?.publicKey) return doc.vapid.publicKey;
  const data = await mutateDoc(KEY, empty, (d) => {
    if (!d.vapid) d.vapid = webpush.generateVAPIDKeys();
  });
  return data.vapid.publicKey;
}

const validSub = (s) => s && typeof s.endpoint === 'string' && /^https:\/\//.test(s.endpoint) && s.endpoint.length < 1000
  && typeof s.keys?.p256dh === 'string' && typeof s.keys?.auth === 'string';

export async function subscribe(sub, { label = '', subject = '' } = {}) {
  if (!validSub(sub)) throw new HttpError(400, 'Suscripción inválida');
  await mutateDoc(KEY, empty, (d) => {
    d.subs = d.subs.filter((x) => x.endpoint !== sub.endpoint);
    d.subs.unshift({
      endpoint: sub.endpoint, keys: { p256dh: sub.keys.p256dh, auth: sub.keys.auth },
      label: String(label).slice(0, 60), created_at: new Date().toISOString(),
    });
    d.subs.length = Math.min(d.subs.length, MAX_SUBS);
    if (/^https:\/\//.test(subject)) d.subject = subject;
  });
}

const removeSubs = (endpoints) => mutateDoc(KEY, empty, (d) => { d.subs = d.subs.filter((x) => !endpoints.includes(x.endpoint)); });

export async function unsubscribe(endpoint) {
  await removeSubs([endpoint]);
}

/** Cuántos celulares reciben avisos (para el panel). */
export async function subscriptionCount() {
  return (await store.getDoc(KEY))?.data?.subs?.length || 0;
}

/**
 * Manda una notificación a suscripciones sueltas (ej. el cliente que sigue su pedido).
 * Devuelve los endpoints que ya no existen para quitarlos.
 */
export async function sendPushTo(subs, payload) {
  if (!subs?.length) return { ok: 0, gone: [] };
  await publicKey();
  const doc = (await store.getDoc(KEY))?.data;
  const options = { vapidDetails: { subject: doc.subject || 'https://pedidos.macai.com.mx', ...doc.vapid }, TTL: 60 * 60, urgency: 'high', timeout: 10_000 };
  const gone = [];
  const results = await Promise.allSettled(subs.map((s) => webpush.sendNotification(s, JSON.stringify(payload), options).catch((e) => {
    if (e.statusCode === 404 || e.statusCode === 410) gone.push(s.endpoint);
    throw e;
  })));
  return { ok: results.filter((r) => r.status === 'fulfilled').length, gone };
}
export { validSub };

/**
 * Manda una notificación a todos los celulares suscritos. Quita los que ya no existen (desinstalados).
 * payload: { title, body, url, tag }
 */
export async function sendPush(payload) {
  const doc = (await store.getDoc(KEY))?.data;
  if (!doc?.vapid || !doc.subs?.length) return null;
  const options = {
    vapidDetails: { subject: doc.subject || 'https://pedidos.macai.com.mx', ...doc.vapid },
    TTL: 60 * 60, // si el celular está apagado, el aviso espera hasta 1 hora
    urgency: 'high',
    timeout: 10_000,
  };
  const body = JSON.stringify(payload);
  const gone = [];
  const results = await Promise.allSettled(doc.subs.map((s) => webpush.sendNotification(s, body, options).catch((e) => {
    if (e.statusCode === 404 || e.statusCode === 410) gone.push(s.endpoint);
    throw e;
  })));
  if (gone.length) await removeSubs(gone);
  const ok = results.filter((r) => r.status === 'fulfilled').length;
  const err = results.find((r) => r.status === 'rejected')?.reason;
  if (!ok) throw new Error(`Notificación push: no llegó a ningún celular${err ? ` (${String(err.body || err.message || err.code || "").slice(0, 120)})` : ''}`);
  return `Notificación push (${ok} ${ok === 1 ? 'celular' : 'celulares'})`;
}
