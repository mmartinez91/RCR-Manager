'use strict';
// =====================================================================
// Triangulacion del foco: cuando dos nodos distintos reportan alertas
// activas en la misma ventana temporal, se cruzan los vectores de
// bearing de ambas camaras. Donde se cortan esta el fuego, con una
// precision muy superior a la estimacion monocular (que depende del
// modelo de terreno plano para la distancia).
//
// Geometria: plano local EN (Este/Norte) en metros alrededor del punto
// medio de los dos nodos (aproximacion equirectangular, valida para las
// distancias de esta red, <20 km). Cada camara aporta una recta
//   P_i + t_i * d_i,  d_i = (sin bearing_i, cos bearing_i)
// y se resuelve el sistema 2x2. La condicion del cruce depende del
// angulo entre vectores: cruces casi paralelos se descartan.
// =====================================================================

const toRad = (d) => (d * Math.PI / 180);
const toDeg = (r) => (r * 180 / Math.PI);

const KM_PER_DEG_LAT = 110.94; // km
const MAX_CROSS_DIST_M = 20000; // cruces a mas de 20 km: espurios
const MIN_CROSS_ANGLE_DEG = 10; // por debajo, el cruce esta mal condicionado
const MAX_TIME_GAP_MS = 30 * 60 * 1000; // misma ventana: 30 min

function toXY(lat, lon, refLat, refLon) {
  return {
    x: (lon - refLon) * 1000 * 111.32 * Math.cos(toRad(refLat)),
    y: (lat - refLat) * 1000 * KM_PER_DEG_LAT,
  };
}

function toLatLon(x, y, refLat, refLon) {
  return {
    lat: refLat + y / (1000 * KM_PER_DEG_LAT),
    lon: refLon + x / (1000 * 111.32 * Math.cos(toRad(refLat))),
  };
}

/**
 * Cruza las rectas de bearing de dos alertas.
 * @param a1 {lat, lon, bearing} posicion del nodo 1 y rumbo del foco
 * @param a2 idem nodo 2
 * @returns {lat, lon, distM1, distM2, crossAngleDeg, uncM} o null si el
 *          cruce no existe, queda detras de alguna camara o es espurio.
 */
function crossBearings(a1, a2) {
  const refLat = (a1.lat + a2.lat) / 2;
  const refLon = (a1.lon + a2.lon) / 2;
  const p1 = toXY(a1.lat, a1.lon, refLat, refLon);
  const p2 = toXY(a2.lat, a2.lon, refLat, refLon);

  const d1 = { x: Math.sin(toRad(a1.bearing)), y: Math.cos(toRad(a1.bearing)) };
  const d2 = { x: Math.sin(toRad(a2.bearing)), y: Math.cos(toRad(a2.bearing)) };
  const w = { x: p2.x - p1.x, y: p2.y - p1.y };

  const cross = d1.x * d2.y - d1.y * d2.x; // seno del angulo entre vectores
  if (Math.abs(cross) < 1e-9) return null; // paralelos

  const t1 = (w.x * d2.y - w.y * d2.x) / cross;
  const t2 = (w.x * d1.y - w.y * d1.x) / cross;
  if (t1 <= 0 || t2 <= 0) return null; // detras de alguna camara
  if (t1 > MAX_CROSS_DIST_M || t2 > MAX_CROSS_DIST_M) return null;

  const crossAngleDeg = toDeg(Math.asin(Math.min(1, Math.abs(cross))));
  if (crossAngleDeg < MIN_CROSS_ANGLE_DEG) return null; // mal condicionado

  const pt = toLatLon(p1.x + t1 * d1.x, p1.y + t1 * d1.y, refLat, refLon);

  // Incertidumbre: el error angular de cada camara (+-1 px ~ 0.1 deg)
  // se amplifica con 1/sin(angulo de cruce). Modelo conservador.
  const angularErrM = Math.max(t1, t2) * Math.tan(toRad(0.15));
  const uncM = Math.max(20, angularErrM / Math.abs(cross));

  return { lat: pt.lat, lon: pt.lon, distM1: t1, distM2: t2, crossAngleDeg, uncM };
}

// Marca de tiempo en ms, venga como Date (lo que devuelve el driver de
// Postgres), como ISO con zona, o como el 'YYYY-MM-DD HH:MM:SS' en UTC que
// escribia la version SQLite. Sin esto, un Date entraba en un .replace() de
// cadena y la ventana temporal se comparaba contra NaN: ninguna
// triangulacion se publicaba nunca y no habia ningun error a la vista.
function enMs(v) {
  if (v instanceof Date) return v.getTime();
  const s = String(v || '');
  return Date.parse(/[Zz]$|[+-]\d{2}:?\d{2}$/.test(s) ? s : s.replace(' ', 'T') + 'Z');
}

// La direccion visible del firmware (origin_id) se repite en cada red. La
// UUID es la identidad real del poste; el fallback compuesto conserva la
// compatibilidad con llamadas antiguas que todavia no aporten origin_uuid.
function identidadNodo(a) {
  if (a.origin_uuid) return a.origin_uuid;
  const red = a.network_id || a.network_slug || '';
  return `${red}:${a.origin_id}`;
}

/**
 * Busca triangulaciones entre las alertas activas.
 * @param activeAlerts alertas con fire_bearing y node {lat, lon}
 * @returns array de {alerts, origins, lat, lon, uncM, crossAngleDeg, simulated}
 */
function triangulateActiveAlerts(activeAlerts) {
  const usable = activeAlerts.filter(
    (a) => a.fire_bearing != null && a.node && a.node.lat != null
  );
  const out = [];
  for (let i = 0; i < usable.length; i++) {
    for (let j = i + 1; j < usable.length; j++) {
      const a = usable[i];
      const b = usable[j];
      if (identidadNodo(a) === identidadNodo(b)) continue; // deben ser postes distintos
      // Cinturon y tirantes. La lista que llega aqui viene de una consulta
      // con contexto de cliente, asi que Row Level Security ya impide que
      // haya alertas de dos clientes mezcladas. Pero una politica se puede
      // desconfigurar en una migracion futura y una comparacion en el codigo
      // no: cruzar los vectores de dos clientes publicaria un foco inventado
      // en un sitio donde no hay nada, con incertidumbre pequena y aspecto de
      // dato bueno, y ademas el resultado llevaria ids de los dos.
      if (a.tenant_id && b.tenant_id && a.tenant_id !== b.tenant_id) continue;
      const ta = enMs(a.last_seen);
      const tb = enMs(b.last_seen);
      if (Math.abs(ta - tb) > MAX_TIME_GAP_MS) continue;

      const hit = crossBearings(
        { lat: a.node.lat, lon: a.node.lon, bearing: a.fire_bearing },
        { lat: b.node.lat, lon: b.node.lon, bearing: b.fire_bearing }
      );
      if (!hit) continue;

      out.push({
        alerts: [a.id, b.id],
        origins: [a.origin_id, b.origin_id],
        origin_uuids: [a.origin_uuid, b.origin_uuid],
        lat: hit.lat,
        lon: hit.lon,
        unc_m: hit.uncM,
        cross_angle_deg: hit.crossAngleDeg,
        simulated: a.simulated || b.simulated ? 1 : 0,
      });
    }
  }
  return out;
}

module.exports = { triangulateActiveAlerts, crossBearings, enMs, identidadNodo };
