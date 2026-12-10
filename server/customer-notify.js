/**
 * Avisos al cliente que sigue su pedido: notificación push cuando cambia el estado
 * (preparando, listo, en camino, entregado…). La suscripción se guarda en el pedido (customer_push, máx. 3).
 */
import { store } from './data.js';
import { sendPushTo, validSub } from './push.js';
import { HttpError, nowIso } from './util.js';

const MESSAGES = {
  preparando: ['👩‍🍳 Ya estamos preparando tu pedido', 'Te avisamos cuando esté listo.'],
  listo: { pickup: ['✅ ¡Tu pedido está listo!', 'Ya puedes pasar a recogerlo.'], dine_in: ['✅ ¡Tu pedido está listo!', 'En un momento te lo llevamos.'], delivery: ['✅ Tu pedido está listo', 'En breve sale con el repartidor.'] },
  en_camino: ['🛵 ¡Tu pedido va en camino!', 'Prepárate para recibirlo.'],
  entregado: ['🎉 ¡Pedido entregado!', 'Gracias por tu compra. ¡Buen provecho!'],
  cancelado: ['❌ Tu pedido fue cancelado', 'Si tienes dudas, escríbenos por WhatsApp.'],
};

export async function subscribeCustomer(token, sub) {
  if (!validSub(sub)) throw new HttpError(400, 'Suscripción inválida');
  const order = await store.getOrderByToken(token);
  if (!order) throw new HttpError(404, 'Pedido no encontrado');
  const clean = { endpoint: sub.endpoint, keys: { p256dh: sub.keys.p256dh, auth: sub.keys.auth } };
  order.customer_push = [clean, ...(order.customer_push || []).filter((x) => x.endpoint !== sub.endpoint)].slice(0, 3);
  order.push_last_status ||= order.status;
  await store.putOrder(order);
  return { ok: true };
}

/** Llamar después de actualizar un pedido: avisa solo si cambió el estado desde el último aviso. */
export async function notifyCustomer(orderId) {
  const order = await store.getOrder(orderId);
  if (!order?.customer_push?.length || order.push_last_status === order.status) return null;
  const m = MESSAGES[order.status];
  const [title, body] = Array.isArray(m) ? m : m?.[order.fulfillment] || m?.pickup || [];
  order.push_last_status = order.status;
  if (!title) { await store.putOrder(order); return null; }
  const { ok, gone } = await sendPushTo(order.customer_push, { title, body: `Pedido #${order.id} · ${body}`, url: `/pedido.html?t=${order.token}`, tag: `pedido-${order.id}` });
  order.customer_push = order.customer_push.filter((x) => !gone.includes(x.endpoint));
  order.push_notified_at = nowIso();
  await store.putOrder(order);
  return ok ? `Aviso al cliente (${ok})` : null;
}
