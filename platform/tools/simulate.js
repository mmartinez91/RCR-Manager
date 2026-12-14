'use strict';
// =====================================================================
// Simulador de uplink RCR: emula lo que enviarian los nodos-router por
// HTTP POST /api/t/<cliente>/ingest (ver docs/platform-api.md). Sirve para
// probar la plataforma sin hardware.
//
// Multi-tenant: el simulador necesita saber a QUE CLIENTE inyecta y con que
// credencial. Como los tokens se guardan hasheados y no se pueden recuperar,
// en cada ejecucion EMITE credenciales nuevas etiquetadas "simulador" y
// revoca las de la ejecucion anterior. Se niega a funcionar con
// NODE_ENV=production: no es una herramienta para tocar produccion.
//
// Uso:
//   node tools/simulate.js [escenario] [--slug=<cliente>] [--red=<red>]
//   node tools/simulate.js            -> telemetria de los 6 nodos +
//                                        alarma en nodo 2 cam 3 subida por
//                                        AMBOS routers (prueba la dedup) +
//                                        alarma simulada en nodo 1 cam 1
//   node tools/simulate.js telemetry  -> solo latidos
//   node tools/simulate.js clear      -> rearme (ALARM_CLEAR) del evento 1
//   node tools/simulate.js burst [N]  -> rafaga de N alarmas (x2 routers):
//                                        test de estres de la dedup en nube
//   node tools/simulate.js tri        -> dos nodos ven el MISMO fuego:
//                                        prueba la triangulacion (calcula el
//                                        pixel inverso de un foco conocido)
//   node tools/simulate.js maint      -> telemetria degradada: prueba el
//                                        panel de mantenimiento preventivo
// =====================================================================
const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '..', '.env') });
const pg = require('../server/pg');
const T = require('../server/tenants');

const args = {};
for (const a of process.argv.slice(2)) {
  const m = /^--([a-zA-Z][\w-]*)(?:=(.*))?$/.exec(a);
  if (m) args[m[1]] = m[2] === undefined ? true : m[2];
}

const PORT = process.env.PORT || 8080;
const GATEWAYS = [5, 6];

// Se rellenan en prepara(): el cliente al que se inyecta, su URL de ingesta
// y un token por gateway.
let TENANT = null;
let URL = '';
const TOKENS = new Map();

// Etiqueta explicita: en la lista de credenciales del cliente tiene que
// verse de un golpe cual es de un router de verdad y cual del simulador.
const ETIQUETA = 'simulador (tools/simulate.js)';

async function prepara() {
  if (process.env.NODE_ENV === 'production') {
    console.error('[sim] NO se ejecuta con NODE_ENV=production.');
    console.error('[sim] Este simulador inyecta alarmas: en produccion, jamas.');
    process.exit(1);
  }
  const clientes = await T.listarTenants();
  if (!clientes.length) {
    console.error('[sim] no hay clientes dados de alta. Crea uno con tools/tenant.js new');
    process.exit(1);
  }
  const slug = args.slug || process.env.SIM_TENANT ||
               (clientes.length === 1 ? clientes[0].slug : null);
  if (!slug) {
    console.error('[sim] hay varios clientes: di a cual inyectar con --slug=<cliente>');
    for (const c of clientes) console.error('[sim]   - %s (%s)', c.slug, c.name);
    process.exit(1);
  }
  TENANT = await T.buscarTenant(slug);
  if (!TENANT) {
    console.error('[sim] no existe el cliente %s', slug);
    process.exit(1);
  }
  URL = `http://localhost:${PORT}/api/t/${TENANT.slug}/ingest`;

  const redSlug = args.red || 'red-1';
  const red = await pg.withTenant(TENANT.id, (t) =>
    t.one('SELECT id FROM networks WHERE slug = $1', [redSlug]), { readOnly: true });
  if (!red) {
    console.error('[sim] el cliente %s no tiene la red %s', TENANT.slug, redSlug);
    process.exit(1);
  }

  const viejas = (await T.listarCredenciales(TENANT.id))
    .filter((c) => c.label === ETIQUETA && !c.revoked_at);
  for (const v of viejas) await T.revocarCredencial(v.id, TENANT.id);
  if (viejas.length) {
    console.log('[sim] %d credencial(es) de simulacion anteriores revocadas', viejas.length);
  }

  for (const gw of GATEWAYS) {
    const c = await T.emitirCredencial({
      tenantId: TENANT.id, networkId: red.id, nodeAddr: gw, label: ETIQUETA,
    });
    TOKENS.set(gw, c.token);
  }
  console.log('[sim] cliente %s · red %s · credenciales de simulacion para gw %s',
              TENANT.slug, redSlug, GATEWAYS.join(' y '));
}

async function limpia() {
  if (!TENANT) { await pg.close(); return; }
  const vivas = (await T.listarCredenciales(TENANT.id))
    .filter((c) => c.label === ETIQUETA && !c.revoked_at);
  for (const v of vivas) await T.revocarCredencial(v.id, TENANT.id);
  await pg.close();
}

const MSG = { FIRE_ALARM: 1, ALARM_CLEAR: 2, TELEMETRY: 3 };
const FLAG = { ACTIVE: 0x01, SIMULATED: 0x08, DUTY_OVERRIDE: 0x10, ENRICHED: 0x20 };

// --- Copia local del seed (herramienta autonoma) ----------------------
const NODES = {
  1: { lat: 41.4312, lon: 2.098, alt_m: 350, tower_m: 15 },
  2: { lat: 41.424, lon: 2.1125, alt_m: 380, tower_m: 15 },
  3: { lat: 41.4178, lon: 2.101, alt_m: 330, tower_m: 15 },
};
const CAM = { azimuths: [0, 90, 180, 270], tilt: 4, fovH: 37.5, fovV: 28.1, resX: 384, resY: 288 };

async function post(msg) {
  // La credencial la elige el GATEWAY que dice el mensaje. Si no coinciden,
  // la plataforma responde 403, y eso es exactamente lo que se quiere: la
  // credencial identifica al emisor.
  const token = TOKENS.get(msg.gatewayId) || '';
  const res = await fetch(URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-RCR-Token': token },
    body: JSON.stringify(msg),
  });
  const body = await res.json().catch(() => ({}));
  return { status: res.status, action: body.action || '' };
}

async function postLogged(msg) {
  const r = await post(msg);
  console.log(
    `  -> ${r.status} ${r.action}`,
    `(tipo ${msg.msgType}, origen ${msg.originId}, gw ${msg.gatewayId})`
  );
}

function telemetry(nodeId, gatewayId, msgId, extra = {}) {
  return {
    msgType: MSG.TELEMETRY,
    originId: nodeId,
    msgId,
    nodeType: nodeId <= 3 ? 0 : nodeId === 4 ? 1 : 2,
    hopCount: nodeId <= 3 ? 2 : 1,
    lastRelay: 4,
    gatewayId,
    rxRssi: -85 - Math.floor(Math.random() * 15),
    rxSnr: 6 + Math.random() * 4,
    payload: {
      batteryPct: 75 + Math.floor(Math.random() * 25),
      batteryMv: 3900 + Math.floor(Math.random() * 250),
      cameraOnlineMask: nodeId <= 3 ? 0x0f : 0,
      cameraAlarmMask: 0,
      lastRssiDbm: -88,
      uptimeMin: 3000 + Math.floor(Math.random() * 500),
      rxCount: 1000 + Math.floor(Math.random() * 9000),
      dutyPermille: 12,
      dutyRemainingS: 316,
      resetReason: 1,
      ...extra,
    },
  };
}

// px/py = pixel real (como si viniera de la API de la camara). Quien llame
// con pixel debe marcar FLAG.ENRICHED: la plataforma solo se cree el pixel
// si viene ese flag (ver handleAlarm en server/ingest.js).
// La bandera SIMULADA se fuerza AQUI, no se deja a criterio de quien llame.
// Casi todos los escenarios pasaban FLAG.ACTIVE a secas, asi que el simulador
// escribia en la base de datos viva alarmas indistinguibles de un incendio de
// verdad: la plataforma las trataba como reales y la central habria avisado a
// emergencias por una prueba.
function fireAlarm(nodeId, eventId, cameraId, px, py, tempDeciC, flags, gatewayId, msgId) {
  flags = (flags | 0x08) >>> 0;   // ALARM_FLAG_SIMULATED
  return {
    msgType: MSG.FIRE_ALARM,
    originId: nodeId,
    msgId,
    nodeType: 0,
    hopCount: 2,
    lastRelay: 4,
    gatewayId,
    rxRssi: -86,
    rxSnr: 7.2,
    payload: {
      eventId,
      cameraId,
      alarmType: 1,
      pixelX: px,
      pixelY: py,
      maxTempDeciC: tempDeciC,
      batteryPct: 81,
      flags,
      attempt: 0,
      dutyRemainingS: 298,
    },
  };
}

// ---------------------------------------------------------------------
// Geodesia inversa para el escenario de triangulacion: dado un fuego en
// (lat,lon), calcula que pixel lo veria cada camara (el inverso exacto
// del modelo de server/geo.js). Si el fuego cae dentro de la imagen,
// devuelve {cameraId, pixelX, pixelY}.
// ---------------------------------------------------------------------
const toRad = (d) => (d * Math.PI) / 180;
const toDeg = (r) => (r * 180) / Math.PI;

function bearingBetween(lat1, lon1, lat2, lon2) {
  const dLon = toRad(lon2 - lon1);
  const y = Math.sin(dLon) * Math.cos(toRad(lat2));
  const x =
    Math.cos(toRad(lat1)) * Math.sin(toRad(lat2)) -
    Math.sin(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.cos(dLon);
  return (toDeg(Math.atan2(y, x)) + 360) % 360;
}

function distBetween(lat1, lon1, lat2, lon2) {
  const R = 6371000;
  const a =
    Math.sin(toRad(lat2 - lat1) / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(toRad(lon2 - lon1) / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(a));
}

function pixelForFire(node, fireLat, fireLon) {
  const bearing = bearingBetween(node.lat, node.lon, fireLat, fireLon);
  const dist = distBetween(node.lat, node.lon, fireLat, fireLon);
  // El modelo directo usa altura = tower_m (terreno plano a alt_m del nodo)
  const depression = toDeg(Math.atan2(node.tower_m, dist));

  let best = null;
  CAM.azimuths.forEach((az, i) => {
    let diff = ((bearing - az + 540) % 360) - 180;
    if (Math.abs(diff) > CAM.fovH / 2) return; // fuera del encuadre
    const px = Math.round((CAM.resX - 1) / 2 + diff / (CAM.fovH / CAM.resX));
    const py = Math.round((CAM.resY - 1) / 2 + (depression - CAM.tilt) / (CAM.fovV / CAM.resY));
    if (px < 0 || px >= CAM.resX || py < 0 || py >= CAM.resY) return;
    if (!best || Math.abs(diff) < Math.abs(best.diff)) {
      best = { cameraId: i + 1, pixelX: px, pixelY: py, diff, dist, bearing };
    }
  });
  return best;
}

// ---------------------------------------------------------------------
// Escenarios
// ---------------------------------------------------------------------
async function sendTelemetryAll() {
  await postLogged(telemetry(1, 5, 101));
  await postLogged(telemetry(2, 5, 102));
  await postLogged(telemetry(3, 6, 103));
  await postLogged(telemetry(4, 5, 104));
  await postLogged(telemetry(5, 5, 105, { cameraOnlineMask: 0 }));
  await postLogged(telemetry(6, 6, 106, { cameraOnlineMask: 0 }));
}

async function scenarioFull() {
  await sendTelemetryAll();
  // Alarma real: nodo 2 (Font Groga), camara 3 (sur). La suben los DOS
  // routers -> debe quedar UNA alerta.
  await postLogged(fireAlarm(2, 1, 3, 220, 170, 875, FLAG.ACTIVE, 5, 201));
  await postLogged(fireAlarm(2, 1, 3, 220, 170, 875, FLAG.ACTIVE, 6, 202));
  // Alarma de prueba (simulada): nodo 1, camara 1 (norte)
  await postLogged(fireAlarm(1, 7, 1, 150, 200, 640, FLAG.ACTIVE | FLAG.SIMULATED, 5, 301));
}

async function scenarioBurst(n) {
  console.log(`[sim] rafaga de ${n} alarmas x2 routers (${n * 2} posts)`);
  const t0 = Date.now();
  const jobs = [];
  for (let i = 0; i < n; i++) {
    const originId = 1 + (i % 3);
    const eventId = 1000 + i;
    const cam = 1 + (i % 4);
    const px = Math.floor(Math.random() * CAM.resX);
    const py = Math.floor((CAM.resY / 2) + Math.random() * (CAM.resY / 2));
    for (const gw of [5, 6]) {
      jobs.push(post(fireAlarm(originId, eventId, cam, px, py, 800, FLAG.ACTIVE, gw, 5000 + i * 10 + gw)));
    }
  }
  const results = await Promise.all(jobs);
  const ms = Date.now() - t0;
  const created = results.filter((r) => r.status === 201).length;
  const dedup = results.filter((r) => r.status === 200 && r.action === 'deduplicated').length;
  const errors = results.filter((r) => r.status >= 400).length;
  console.log(`[sim] ${ms} ms -> creadas: ${created}, deduplicadas: ${dedup}, errores: ${errors}`);

  // Verificacion contra la BD: deben existir exactamente n eventos unicos
  // DENTRO de este cliente. Es la prueba que hay que pasar antes de salir al
  // campo: las 2n entregas tienen que consolidarse en n eventos.
  try {
    const row = await pg.withTenant(TENANT.id, (t) => t.one(
      `SELECT count(*)::int AS n FROM events
        WHERE source_event_id >= 1000 AND source_event_id < 1000 + $1`, [n]),
      { readOnly: true });
    console.log(
      `[sim] verificacion BD (${TENANT.slug}): ${row.n} eventos unicos (esperados ${n}) ->`,
      row.n === n ? 'DEDUP OK' : 'FALLO DE DEDUP'
    );
  } catch (e) {
    console.log('[sim] no se pudo verificar contra la BD:', e.message);
  }
}

async function scenarioTri() {
  // Fuego al sur del nodo 1 (cam 3, 180 deg) y al oeste del nodo 2
  // (cam 4, 270 deg): los vectores se cruzan a 90 deg, geometria ideal.
  const fire = { lat: 41.424, lon: 2.098 };
  console.log(`[sim] fuego real en ${fire.lat}, ${fire.lon}`);
  let ev = 500;
  for (const nodeId of [1, 2]) {
    const px = pixelForFire(NODES[nodeId], fire.lat, fire.lon);
    if (!px) {
      console.log(`[sim] el nodo ${nodeId} no encuadra el fuego`);
      continue;
    }
    console.log(
      `[sim] nodo ${nodeId}: cam ${px.cameraId}, pixel (${px.pixelX},${px.pixelY}), ` +
        `dist real ${Math.round(px.dist)} m, rumbo real ${px.bearing.toFixed(1)} deg`
    );
    // La suben ambos routers (dedup) para que quede una sola alerta por nodo
    const triFlags = FLAG.ACTIVE | FLAG.ENRICHED;
    await postLogged(fireAlarm(nodeId, ev, px.cameraId, px.pixelX, px.pixelY, 900, triFlags, 5, 600 + ev));
    await postLogged(fireAlarm(nodeId, ev, px.cameraId, px.pixelX, px.pixelY, 900, triFlags, 6, 700 + ev));
    ev++;
  }
  console.log('[sim] abre el dashboard: debe aparecer el foco triangulado (✛) junto al punto real');
}

async function scenarioMaint() {
  // Nodo 3: bateria critica y camara 4 caida -> debe salir en mantenimiento
  await postLogged(telemetry(3, 5, 150, { batteryPct: 14, cameraOnlineMask: 0x07 }));
  // Nodo 4: sin mas datos (quedara offline cuando caduque) -> nada que enviar
  console.log('[sim] nodo 3 degradado: revisa el panel Mantenimiento del dashboard');
}

// ---------------------------------------------------------------------
// Secuencia REAL de un nodo camara con enriquecimiento ISAPI:
//   1. salta el rele  -> alarma inmediata sin pixel (eje optico)
//   2. contesta ISAPI -> mismo eventId con pixel real (ENRICHED)
//   3. reintento sin ACK / segundo router -> NO debe degradar la posicion
// ---------------------------------------------------------------------
async function scenarioEnrich() {
  const nodeId = 2;
  const ev = 4321;
  const node = NODES[nodeId];
  const fire = { lat: node.lat - 0.012, lon: node.lon + 0.004 };
  const px = pixelForFire(node, fire.lat, fire.lon);
  if (!px) {
    console.log('[sim] el fuego de prueba no cae en ninguna camara');
    return;
  }

  console.log('[sim] 1/3 rele: alarma sin pixel (eje optico)');
  await postLogged(fireAlarm(nodeId, ev, px.cameraId, 0, 0, 0, FLAG.ACTIVE, 5, 8001));

  console.log(`[sim] 2/3 ISAPI: pixel (${px.pixelX},${px.pixelY}) 87.5 C`);
  await postLogged(fireAlarm(nodeId, ev, px.cameraId, px.pixelX, px.pixelY, 875,
                             FLAG.ACTIVE | FLAG.ENRICHED, 5, 8002));

  console.log('[sim] 3/3 reintento sin pixel por el segundo router');
  await postLogged(fireAlarm(nodeId, ev, px.cameraId, 0, 0, 0, FLAG.ACTIVE, 6, 8003));

  console.log('[sim] comprueba en la BD que la alerta conserva el pixel y la posicion');
}

async function main() {
  const libres = process.argv.slice(2).filter((a) => !a.startsWith('--'));
  const mode = libres[0] || 'full';
  await prepara();
  console.log(`[sim] enviando a ${URL} (modo ${mode})`);

  if (mode === 'clear') {
    await postLogged({
      msgType: MSG.ALARM_CLEAR, originId: 2, msgId: 900, nodeType: 0,
      hopCount: 2, lastRelay: 4, gatewayId: 5, payload: { eventId: 1, cameraId: 3 },
    });
  } else if (mode === 'telemetry') {
    await sendTelemetryAll();
  } else if (mode === 'burst') {
    await scenarioBurst(Number(libres[1] || 30));
  } else if (mode === 'tri') {
    await sendTelemetryAll();
    await scenarioTri();
  } else if (mode === 'enrich') {
    await sendTelemetryAll();
    await scenarioEnrich();
  } else if (mode === 'maint') {
    await scenarioMaint();
  } else {
    await scenarioFull();
  }
  console.log('[sim] listo');
}

main()
  .then(limpia)
  .catch(async (err) => {
    console.error('[sim] error:', err.message);
    try { await limpia(); } catch { /* nada que hacer */ }
    process.exit(1);
  });
