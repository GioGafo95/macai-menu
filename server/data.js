import crypto from 'node:crypto';
import { store, ConflictError } from './store/index.js';
import { DEFAULT_TIERS } from './distance.js';

export { store };

/* ============================== Ajustes ============================== */

const DEFAULTS = {
  business_name: 'Macaí Bowls',
  tagline: 'Comida saludable, hecha al momento',
  whatsapp_number: '',
  currency: 'MXN',
  locale: 'es-MX',
  estimated_time: '30 a 45 min',          // a domicilio
  pickup_estimated_time: '10 a 15 min',   // para recoger en sucursal
  store_open: '1',
  closed_message: 'Por ahora estamos cerrados. ¡Vuelve pronto!',
  delivery_enabled: '1',
  // 'distance' = costo por km desde el negocio (mapa) · 'zones' = zonas o costo fijo
  delivery_mode: 'distance',
  // Calle General Ángel Flores, Centro, Los Mochis (ajustable desde el panel)
  store_lat: '25.794786',
  store_lng: '-108.992708',
  delivery_tiers: DEFAULT_TIERS,
  delivery_flat_fee: '30',
  free_delivery_over: '0',
  min_order: '0',
  pickup_enabled: '1',
  dine_in_enabled: '1', // los clientes pueden pedir para comer en el local
  pickup_address: 'Calle General Ángel Flores 14, Centro, 81200 Los Mochis, Sin.',
  // Página de clientes: qué se puede hacer en el local (una por renglón) y redes sociales
  activities: '🎲 Juegos de mesa\n📚 Leer\n💻 Trabajar\n🎨 Pintar',
  business_hours: '',
  social_instagram: '',
  social_facebook: '',
  social_tiktok: '',
  loyalty_enabled: '0', // tarjeta de lealtad: un sello por pedido entregado
  loyalty_goal: '10',
  loyalty_reward: 'Un bowl chico gratis',
  google_review_url: 'https://maps.app.goo.gl/R3qCoTrnEU4rwtfU8',
  drivers: '', // repartidores, uno por renglón
  auto_hours: '0', // abrir y cerrar solo según el horario
  open_hours: '{}', // { "0": "14:00-20:00", … } 0 = domingo
  schedule_enabled: '0', // el cliente puede programar su pedido
  schedule_days: '1',
  schedule_lead_min: '45',
  season_theme: 'auto', // tema de temporada: auto (Navidad 1 dic–6 ene) | navidad | off
  cash_enabled: '1',
  transfer_enabled: '1',
  card_enabled: '1', // tarjeta en sucursal (solo pedidos para recoger)
  bank_info: 'Banco: \nTitular: \nCLABE: \nConcepto: tu número de pedido',
  notify_telegram_token: '',
  notify_telegram_chat_id: '',
  notify_callmebot_phone: '',
  notify_callmebot_apikey: '',
  notify_twilio_sid: '',
  notify_twilio_token: '',
  notify_twilio_from: '',
  notify_twilio_to: '',
  notify_twilio_sms: '0',
  notify_twilio_whatsapp: '0',
  notify_twilio_call: '0',
  public_url: '',
  google_maps_key: '', // Google Places: buscador de direcciones (solo lo usa el servidor)
  webhook_url: '',
  webhook_secret: '',
  api_key: '',
  session_secret: '',
  admin_password_hash: '',
  // Inventario: aviso al celular cuando un ingrediente baja del mínimo / ocultar del menú lo agotado
  inventory_alerts: '1',
  inventory_auto_disable: '0',
  // Contraseña de meseros (modo mesero en /mesero/). Vacía = solo entra el admin.
  waiter_password_hash: '',
};

/** Ajustes que nunca salen del servidor. */
export const PRIVATE_KEYS = new Set(['session_secret', 'admin_password_hash', 'waiter_password_hash']);

/** Ajustes visibles para cualquier cliente en la página de pedidos. */
export const PUBLIC_KEYS = [
  'business_name', 'tagline', 'whatsapp_number', 'currency', 'locale', 'estimated_time', 'pickup_estimated_time',
  'store_open', 'closed_message', 'delivery_enabled', 'delivery_flat_fee', 'free_delivery_over',
  'delivery_mode', 'store_lat', 'store_lng', 'delivery_tiers', 'min_order', 'pickup_enabled', 'dine_in_enabled', 'pickup_address', 'cash_enabled',
  'activities', 'business_hours', 'social_instagram', 'social_facebook', 'social_tiktok', 'season_theme', 'open_hours', 'loyalty_enabled', 'loyalty_goal', 'loyalty_reward', 'google_review_url', 'transfer_enabled', 'card_enabled', 'bank_info',
];

export const EDITABLE_KEYS = Object.keys(DEFAULTS).filter(
  (k) => !PRIVATE_KEYS.has(k) && k !== 'api_key' && k !== 'webhook_secret',
);

export const randomKey = (prefix = '') => prefix + crypto.randomBytes(24).toString('hex');

/** Lee un documento, aplica cambios y guarda; reintenta si otra instancia escribió al mismo tiempo. */
export async function mutateDoc(key, initial, fn) {
  for (let attempt = 0; attempt < 6; attempt++) {
    const cur = await store.getDoc(key);
    const data = structuredClone(cur?.data ?? initial());
    const result = await fn(data);
    try {
      await store.putDoc(key, data, cur ? cur.version : null);
      return result === undefined ? data : result;
    } catch (e) {
      if (!(e instanceof ConflictError)) throw e;
    }
  }
  throw new Error(`No se pudo guardar "${key}" por escrituras simultáneas. Intenta de nuevo.`);
}

export async function getSettings() {
  const doc = await store.getDoc('settings');
  return { ...DEFAULTS, ...(doc?.data || {}) };
}

/** patch: { clave: valor } (los valores se guardan como texto) */
export async function updateSettings(patch) {
  const data = await mutateDoc('settings', () => ({}), (s) => {
    for (const [k, v] of Object.entries(patch)) s[k] = v == null ? '' : String(v);
  });
  return { ...DEFAULTS, ...data };
}

/* ============================== Catálogo ============================== */

export const emptyCatalog = () => ({
  categories: [], products: [], groups: [], zones: [],
  seq: { category: 0, product: 0, group: 0, topping: 0, zone: 0 },
});

export async function getCatalog() {
  const doc = await store.getDoc('catalog');
  return doc?.data ?? emptyCatalog();
}

/** fn(catalog) modifica el catálogo en memoria; lo que regrese fn es el resultado. */
export function mutateCatalog(fn) {
  return mutateDoc('catalog', emptyCatalog, fn);
}

export function nextSeq(cat, kind) {
  cat.seq ||= {};
  cat.seq[kind] = (cat.seq[kind] || 0) + 1;
  return cat.seq[kind];
}

export const bySort = (a, b) => (a.sort ?? 0) - (b.sort ?? 0) || a.id - b.id;

/* ============================ Inicialización ============================ */

let initPromise = null;

/**
 * Prepara la base la primera vez: claves secretas, contraseña de admin y menú inicial.
 * Es seguro llamarlo varias veces y desde varias instancias.
 */
export function init() {
  initPromise ||= (async () => {
    const s = await getSettings();
    const patch = {};
    if (!s.api_key) patch.api_key = randomKey('mk_');
    if (!s.webhook_secret) patch.webhook_secret = randomKey('whsec_');
    if (!s.session_secret) patch.session_secret = randomKey();
    if (Object.keys(patch).length) {
      await mutateDoc('settings', () => ({}), (d) => {
        for (const [k, v] of Object.entries(patch)) if (!d[k]) d[k] = v; // otra instancia pudo haberlo creado ya
      });
    }
    const { ensureAdminPassword } = await import('./auth.js');
    await ensureAdminPassword();

    if (!(await store.getDoc('catalog'))) {
      const { buildMacaiCatalog } = await import('./catalog.js');
      try {
        await store.putDoc('catalog', buildMacaiCatalog(), null);
        console.log('Se cargó el menú de Macaí Bowls. Puedes editarlo desde /admin');
      } catch (e) {
        if (!(e instanceof ConflictError)) throw e;
      }
    }
    // Cambios nuevos al menú (ej. la proteína): se aplican una sola vez sobre el menú guardado
    const { pendingMigrations, migrateCatalog } = await import('./catalog.js');
    if (pendingMigrations(await getCatalog()).length) await mutateCatalog(migrateCatalog);
  })().catch((e) => {
    initPromise = null;
    throw e;
  });
  return initPromise;
}
