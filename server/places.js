/**
 * Buscador de direcciones con Google Places (API "New"), pasando por el servidor
 * para que la clave nunca llegue al navegador.
 *
 * - autocomplete: sugerencias mientras el cliente escribe, solo dentro de ~30 km del negocio.
 * - details: coordenadas y dirección del lugar elegido. Se manda el mismo sessionToken que en
 *   las sugerencias para que Google cobre la búsqueda completa como una sola sesión.
 *
 * Si no hay clave configurada, la página usa OpenStreetMap como antes.
 */
import { HttpError } from './util.js';

const BASE = 'https://places.googleapis.com/v1';
const RADIUS_M = 30_000; // Los Mochis, Topolobampo, Ahome y alrededores

export const placesEnabled = (s) => Boolean(String(s.google_maps_key || '').trim());

const cleanSession = (v) => (/^[A-Za-z0-9_-]{8,36}$/.test(String(v || '')) ? String(v) : undefined);

async function google(path, s, init = {}) {
  let res;
  try {
    res = await fetch(`${BASE}${path}`, {
      ...init,
      headers: { 'Content-Type': 'application/json', 'X-Goog-Api-Key': String(s.google_maps_key).trim(), ...(init.headers || {}) },
      signal: AbortSignal.timeout(6000),
    });
  } catch {
    throw new HttpError(502, 'El buscador de direcciones no respondió. Intenta de nuevo o toca el mapa.');
  }
  const body = await res.json().catch(() => ({}));
  if (!res.ok) {
    console.error('Google Places', res.status, body?.error?.status, body?.error?.message);
    throw new HttpError(502, 'El buscador de direcciones no está disponible. Toca el mapa para marcar tu ubicación.');
  }
  return body;
}

export async function autocomplete(s, { q, session }) {
  const input = String(q || '').trim().slice(0, 120);
  if (input.length < 3) return [];
  const lat = Number(s.store_lat), lng = Number(s.store_lng);
  const area = Number.isFinite(lat) && Number.isFinite(lng) && (lat || lng)
    ? { locationRestriction: { circle: { center: { latitude: lat, longitude: lng }, radius: RADIUS_M } }, origin: { latitude: lat, longitude: lng } }
    : {};
  const data = await google('/places:autocomplete', s, {
    method: 'POST',
    body: JSON.stringify({ input, sessionToken: cleanSession(session), languageCode: 'es', regionCode: 'mx', includedRegionCodes: ['mx'], ...area }),
  });
  return (data.suggestions || [])
    .map((x) => x.placePrediction)
    .filter(Boolean)
    .slice(0, 6)
    .map((p) => ({
      id: p.placeId,
      main: p.structuredFormat?.mainText?.text || p.text?.text || '',
      secondary: (p.structuredFormat?.secondaryText?.text || '').replace(/,?\s*(Sin\.|Sinaloa)?,?\s*(México|Mexico)$/i, ''),
      km: p.distanceMeters != null ? Math.round(p.distanceMeters / 100) / 10 : null,
    }));
}

export async function details(s, { id, session }) {
  const placeId = String(id || '');
  if (!/^[A-Za-z0-9_-]{10,300}$/.test(placeId)) throw new HttpError(400, 'Lugar inválido');
  const params = new URLSearchParams({ languageCode: 'es', regionCode: 'mx' });
  const token = cleanSession(session);
  if (token) params.set('sessionToken', token);
  const p = await google(`/places/${placeId}?${params}`, s, {
    headers: { 'X-Goog-FieldMask': 'location,formattedAddress,shortFormattedAddress' },
  });
  if (!p.location) throw new HttpError(404, 'No encontramos ese lugar. Toca el mapa para marcarlo.');
  const label = (p.formattedAddress || p.shortFormattedAddress || '')
    .replace(/,?\s*\d{5}\s/, ', ') // código postal
    .replace(/,?\s*(Sin\.|Sinaloa)?,?\s*(México|Mexico)$/i, '')
    .replace(/\s*,\s*,/g, ',');
  return { lat: Math.round(p.location.latitude * 1e6) / 1e6, lng: Math.round(p.location.longitude * 1e6) / 1e6, label };
}
