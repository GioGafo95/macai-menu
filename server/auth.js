import crypto from 'node:crypto';
import { getSettings, updateSettings, store, mutateDoc } from './data.js';
import { HttpError } from './util.js';

const COOKIE = 'macai_admin';
const WAITER_COOKIE = 'macai_mesero';
const USER_COOKIE = 'macai_user';
const TTL_MS = 14 * 24 * 3600 * 1000;

export function hashPassword(pw) {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(pw, salt, 64).toString('hex');
  return `${salt}:${hash}`;
}

function matchesHash(pw, stored) {
  const [salt, hash] = String(stored || '').split(':');
  if (!salt || !hash) return false;
  const expected = Buffer.from(hash, 'hex');
  const actual = crypto.scryptSync(pw, salt, 64);
  return expected.length === actual.length && crypto.timingSafeEqual(expected, actual);
}

/**
 * Se asegura de que exista una contraseña de admin:
 *  - Si hay una guardada (cambiada desde el panel), se usa esa.
 *  - Si no, se usa ADMIN_PASSWORD del entorno.
 *  - Si tampoco existe, se genera una y se imprime en consola (o en los logs de CloudWatch).
 */
export async function ensureAdminPassword() {
  if (process.env.ADMIN_PASSWORD_RESET === '1') {
    await updateSettings({ admin_password_hash: '' });
    console.log('ADMIN_PASSWORD_RESET=1: se borró la contraseña guardada.');
  }
  const s = await getSettings();
  if (s.admin_password_hash) return;
  if (process.env.ADMIN_PASSWORD) {
    await updateSettings({ admin_password_hash: hashPassword(process.env.ADMIN_PASSWORD) });
    return;
  }
  const pw = crypto.randomBytes(6).toString('base64url');
  await updateSettings({ admin_password_hash: hashPassword(pw) });
  console.log('\n==============================================');
  console.log(' No se definió ADMIN_PASSWORD.');
  console.log(` Contraseña generada para /admin:  ${pw}`);
  console.log(' Cámbiala desde el panel en Ajustes > Seguridad.');
  console.log('==============================================\n');
}

export async function verifyPassword(pw) {
  if (!pw) return false;
  return matchesHash(pw, (await getSettings()).admin_password_hash);
}

export async function changePassword(current, next) {
  if (!(await verifyPassword(current))) throw new HttpError(400, 'La contraseña actual no es correcta');
  if (!next || next.length < 8) throw new HttpError(400, 'La nueva contraseña debe tener al menos 8 caracteres');
  await updateSettings({ admin_password_hash: hashPassword(next) });
}

// La firma incluye el hash de la contraseña: al cambiarla se cierran todas las sesiones (de ese rol).
function sign(payload, s, role = 'admin') {
  const key = role === 'mesero'
    ? `${s.session_secret}|mesero|${s.waiter_password_hash}`
    : `${s.session_secret}|${s.admin_password_hash}`;
  return crypto.createHmac('sha256', key).update(payload).digest('base64url');
}

async function createToken(role = 'admin') {
  const s = await getSettings();
  const payload = String(Date.now() + TTL_MS);
  return `${payload}.${sign(payload, s, role)}`;
}

async function validToken(token, role = 'admin') {
  if (!token) return false;
  const [payload, sig] = token.split('.');
  if (!payload || !sig) return false;
  const s = await getSettings();
  if (role === 'mesero' && !s.waiter_password_hash) return false;
  const expected = sign(payload, s, role);
  const a = Buffer.from(sig);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return false;
  return Number(payload) > Date.now();
}

function readCookie(req, name) {
  const header = req.headers.cookie || '';
  for (const part of header.split(';')) {
    const [k, ...v] = part.trim().split('=');
    if (k === name) return decodeURIComponent(v.join('='));
  }
  return null;
}

export async function setSessionCookie(req, res) {
  res.cookie(COOKIE, await createToken(), {
    httpOnly: true,
    sameSite: 'lax',
    secure: req.secure,
    maxAge: TTL_MS,
    path: '/',
  });
}

export function clearSessionCookie(res) {
  res.clearCookie(COOKIE, { path: '/' });
}

/* ------------------------------ Meseros ------------------------------ */

export async function verifyWaiterPassword(pw) {
  if (!pw) return false;
  return matchesHash(pw, (await getSettings()).waiter_password_hash);
}

/** Cambia (o con '' desactiva) la contraseña de meseros. Cierra las sesiones de meseros abiertas. */
export async function setWaiterPassword(pw) {
  if (pw && pw.length < 6) throw new HttpError(400, 'La contraseña de meseros debe tener al menos 6 caracteres');
  await updateSettings({ waiter_password_hash: pw ? hashPassword(pw) : '' });
}

export async function setWaiterCookie(req, res) {
  res.cookie(WAITER_COOKIE, await createToken('mesero'), {
    httpOnly: true, sameSite: 'lax', secure: req.secure, maxAge: TTL_MS, path: '/',
  });
}

export function clearWaiterCookie(res) {
  res.clearCookie(WAITER_COOKIE, { path: '/' });
}

/* --------------------- Usuarios por empleado (roles) --------------------- */
/**
 * Documento 'users': { list: [{ id, name, role, hash, active, created_at }] }
 * Roles: admin (todo), cajero (pedidos, corte de caja y clientes), cocina (solo ver y avanzar pedidos), mesero (tomar pedidos).
 * La contraseña principal del dueño sigue funcionando como admin.
 */
export const ROLES = { admin: 'Administrador', cajero: 'Cajero', cocina: 'Cocina', mesero: 'Mesero' };
const usersDoc = async () => (await store.getDoc('users'))?.data?.list || [];
const userOut = ({ hash, ...u }) => u;
const normName = (n) => String(n || '').trim().toLowerCase();

export async function listUsers() { return (await usersDoc()).map(userOut); }

export async function saveUser(input, id = null) {
  const name = String(input.name || '').trim().slice(0, 40);
  if (name.length < 2) throw new HttpError(400, 'Escribe el nombre del empleado');
  if (!ROLES[input.role]) throw new HttpError(400, 'Elige un rol');
  if (input.password && String(input.password).length < 4) throw new HttpError(400, 'La contraseña debe tener al menos 4 caracteres');
  return userOut(await mutateDoc('users', () => ({ list: [], seq: 0 }), (d) => {
    if (d.list.some((u) => normName(u.name) === normName(name) && u.id !== id)) throw new HttpError(400, 'Ya hay un empleado con ese nombre');
    let u = id ? d.list.find((x) => x.id === id) : null;
    if (id && !u) throw new HttpError(404, 'Empleado no encontrado');
    if (!u) {
      if (!input.password) throw new HttpError(400, 'Ponle una contraseña');
      u = { id: (d.seq = (d.seq || 0) + 1), created_at: new Date().toISOString() };
      d.list.push(u);
    }
    u.name = name;
    u.role = input.role;
    u.active = input.active === undefined ? u.active ?? true : !!input.active;
    if (input.password) u.hash = hashPassword(String(input.password)); // cambiarla cierra sus sesiones
    return u;
  }));
}

export async function deleteUser(id) {
  await mutateDoc('users', () => ({ list: [], seq: 0 }), (d) => { d.list = d.list.filter((u) => u.id !== id); });
}

export async function verifyUser(name, pw) {
  const u = (await usersDoc()).find((x) => x.active !== false && normName(x.name) === normName(name));
  return u && pw && matchesHash(String(pw), u.hash) ? u : null;
}

const userSig = (payload, s, u) => crypto.createHmac('sha256', `${s.session_secret}|user|${u.id}|${u.hash}`).update(payload).digest('base64url');

export async function setUserCookie(req, res, u) {
  const s = await getSettings();
  const payload = `${Date.now() + TTL_MS}-${u.id}`;
  res.cookie(USER_COOKIE, `${payload}.${userSig(payload, s, u)}`, { httpOnly: true, sameSite: 'lax', secure: req.secure, maxAge: TTL_MS, path: '/' });
}

export function clearUserCookie(res) { res.clearCookie(USER_COOKIE, { path: '/' }); }

async function userFromCookie(req) {
  const token = readCookie(req, USER_COOKIE);
  if (!token) return null;
  const [payload, sig] = token.split('.');
  const [exp, id] = String(payload || '').split('-').map(Number);
  if (!sig || !(exp > Date.now())) return null;
  const u = (await usersDoc()).find((x) => x.id === id && x.active !== false);
  if (!u) return null;
  const expected = Buffer.from(userSig(payload, await getSettings(), u));
  const got = Buffer.from(sig);
  return got.length === expected.length && crypto.timingSafeEqual(got, expected) ? u : null;
}

/** Mesero o admin. Deja en req.staffRole quién es ('admin' | 'mesero'). */
export async function requireStaff(req, res, next) {
  if (await validToken(readCookie(req, COOKIE))) { req.staffRole = 'admin'; return next(); }
  const u = await userFromCookie(req);
  if (u) { req.staffRole = u.role === 'admin' ? 'admin' : 'mesero'; req.user = { id: u.id, name: u.name, role: u.role }; return next(); }
  if (await validToken(readCookie(req, WAITER_COOKIE), 'mesero')) { req.staffRole = 'mesero'; return next(); }
  next(new HttpError(401, 'Inicia sesión para tomar pedidos.'));
}

/** Panel: el dueño (contraseña principal) o un empleado con usuario. Deja req.user = { name, role }. */
export async function requireAdmin(req, res, next) {
  if (await validToken(readCookie(req, COOKIE))) { req.user = { id: 0, name: 'Administrador', role: 'admin' }; return next(); }
  const u = await userFromCookie(req);
  if (u && u.role !== 'mesero') { req.user = { id: u.id, name: u.name, role: u.role }; return next(); }
  next(new HttpError(401, 'Sesión no válida. Inicia sesión de nuevo.'));
}

/** Qué puede hacer cada rol en /api/admin (el admin, todo). */
const RULES = {
  cajero: [
    /^(GET|POST) \/(me|logout)$/, /^(GET|PATCH|PUT) \/orders(\/\d+)?$/, /^GET \/summary$/, /^GET \/reports\/(cash|customers)/, /^POST \/reports\/cash\/close$/,
    /^POST \/loyalty\/redeem$/, /^GET \/(settings|products|categories|topping-groups|drivers)$/, /^(GET|POST|DELETE) \/push/, /^GET \/reports\/drivers/,
  ],
  cocina: [/^(GET|POST) \/(me|logout)$/, /^GET \/summary$/, /^GET \/orders(\/\d+)?$/, /^PATCH \/orders\/\d+$/, /^GET \/settings$/, /^(GET|POST|DELETE) \/push/],
};
export function requireRole(req, res, next) {
  const role = req.user?.role || 'admin';
  if (role === 'admin') return next();
  const key = `${req.method} ${req.path}`;
  if ((RULES[role] || []).some((re) => re.test(key))) return next();
  next(new HttpError(403, `Tu usuario (${ROLES[role] || role}) no tiene permiso para esto. Pídeselo al administrador.`));
}

export async function requireApiKey(req, res, next) {
  const auth = req.headers.authorization || '';
  const provided = req.headers['x-api-key'] || (auth.startsWith('Bearer ') ? auth.slice(7) : '');
  const expected = (await getSettings()).api_key;
  const a = Buffer.from(String(provided));
  const b = Buffer.from(expected);
  if (provided && a.length === b.length && crypto.timingSafeEqual(a, b)) return next();
  next(new HttpError(401, 'API key inválida o ausente'));
}
