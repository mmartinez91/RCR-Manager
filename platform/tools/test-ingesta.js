'use strict';
// =====================================================================
// Prueba de regresion de la INGESTA multi-tenant, de punta a punta: habla
// HTTP contra el servidor como lo haria un nodo-router y comprueba el
// resultado en la base de datos.
//
// Existe por un motivo concreto. De todos los riesgos que se identificaron
// al planificar esta migracion, el unico que sobrevivio al analisis
// adversarial fue este: que al refactorizar se rompiera la deteccion de
// incendios que YA funcionaba, y en particular sus dos reglas silenciosas:
//
//   · la DEDUPLICACION de la misma alarma subida por los dos routers
//   · la NO-DEGRADACION de la posicion del foco ya estimada con pixel real
//
// Las dos fallan sin dar error: la primera se traga una alarma respondiendo
// 200 (y el router la borra de su cola), la segunda deja el fuego dibujado
// en el sitio equivocado. Un fallo de estos no se ve hasta que alguien va
// al monte, asi que aqui se comprueban a mano.
//
//   node tools/simulate.js ... no sirve para esto: mezcla escenarios sobre
//   datos que ya existen. Esta prueba trabaja sobre DOS clientes de usar y
//   tirar y los borra al terminar.
//
// Requiere el servidor arrancado (npm start).
// =====================================================================
const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '..', '.env') });
const pg = require('../server/pg');
const T = require('../server/tenants');

const PORT = process.env.PORT || 8080;
const BASE = `http://localhost:${PORT}`;
const SLUG_A = 'zzz-prueba-ingesta-a';
const SLUG_B = 'zzz-prueba-ingesta-b';

const MSG = { FIRE_ALARM: 1, ALARM_CLEAR: 2, TELEMETRY: 3 };
const FLAG = { ACTIVE: 0x01, SIMULATED: 0x08, DUTY_OVERRIDE: 0x10, ENRICHED: 0x20 };

let ok = 0;
let fallos = 0;

function comprueba(nombre, cond, detalle) {
  if (cond) {
    ok++;
    console.log('  ok   · %s', nombre);
  } else {
    fallos++;
    console.error('  FALLO· %s%s', nombre, detalle !== undefined ? ' → ' + detalle : '');
  }
}

// --- cliente HTTP ----------------------------------------------------
async function post(slug, token, msg) {
  const res = await fetch(`${BASE}/api/t/${slug}/ingest`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-RCR-Token': token },
    body: JSON.stringify(msg),
  });
  const body = await res.json().catch(() => ({}));
  return { status: res.status, action: body.action, error: body.error };
}

function alarma({ origen, evento, camara = 3, px = 0, py = 0, tempDeciC = 0,
                  flags = FLAG.ACTIVE, gw = 5, msgId = 1 }) {
  return {
    msgType: MSG.FIRE_ALARM, originId: origen, msgId, nodeType: 0, hopCount: 2,
    lastRelay: 4, gatewayId: gw, rxRssi: -86, rxSnr: 7.2,
    payload: {
      eventId: evento, cameraId: camara, alarmType: 1,
      pixelX: px, pixelY: py, maxTempDeciC: tempDeciC,
      batteryPct: 81, flags, attempt: 0, dutyRemainingS: 298,
    },
  };
}

function telemetria({ origen, gw = 5, msgId = 1, extra = {} }) {
  return {
    msgType: MSG.TELEMETRY, originId: origen, msgId, nodeType: 0, hopCount: 2,
    lastRelay: 4, gatewayId: gw, rxRssi: -85, rxSnr: 7,
    payload: {
      batteryPct: 87, batteryMv: 4050, cameraOnlineMask: 15, cameraAlarmMask: 0,
      lastRssiDbm: -88, uptimeMin: 3210, rxCount: 4521, dutyPermille: 12,
      dutyRemainingS: 316, resetReason: 1, ...extra,
    },
  };
}

// --- siembra ---------------------------------------------------------
// Los dos clientes reciben la MISMA numeracion de nodos (1..6) porque es lo
// que pasa en la realidad: cada red se numera desde 1.
async function siembra(slug) {
  const t = await T.crearTenant({ slug, name: 'Cliente de prueba ' + slug });
  const dentro = await pg.withTenant(t.id, async (c) => {
    // Desde la migracion 007 toda red pertenece a un emplazamiento.
    const sitio = await c.one(
      `INSERT INTO sites (tenant_id, slug, name) VALUES ($1,'principal','Principal')
       RETURNING id`, [t.id]);
    const red = await c.one(
      `INSERT INTO networks (tenant_id, site_id, slug, name, kind, protocol_version)
       VALUES ($1,$2,'red-1','Red 1','rcr-mesh',3) RETURNING id`, [t.id, sitio.id]);
    const perfilCam = await c.one(
      `SELECT id FROM device_profiles WHERE slug = 'rcr-camara-termica' AND tenant_id IS NULL`);
    const perfilRtr = await c.one(
      `SELECT id FROM device_profiles WHERE slug = 'rcr-router' AND tenant_id IS NULL`);

    // Nodo 2 con camara calibrada: es el que dispara las alarmas.
    const n2 = await c.one(
      `INSERT INTO nodes (tenant_id, network_id, node_addr, profile_id, name, role,
                          lat, lon, alt_m, tower_m)
       VALUES ($1,$2,2,$3,'Poste de prueba','sensor',41.4240,2.1125,380,15) RETURNING id`,
      [t.id, red.id, perfilCam.id]);
    await c.query(
      `INSERT INTO cameras (tenant_id, node_id, camera_id, label, azimuth_deg, tilt_deg,
                            fov_h_deg, fov_v_deg, res_x, res_y)
       VALUES ($1,$2,3,'Cam 3 (180)',180,4,37.5,28.1,384,288)`, [t.id, n2.id]);
    // Los dos routers.
    for (const gw of [5, 6]) {
      await c.query(
        `INSERT INTO nodes (tenant_id, network_id, node_addr, profile_id, name, role,
                            lat, lon, alt_m, tower_m)
         VALUES ($1,$2,$3,$4,$5,'router',41.4340,2.1150,300,8)`,
        [t.id, red.id, gw, perfilRtr.id, `Router ${gw}`]);
    }
    return { red: red.id, nodo2: n2.id };
  });

  const tokens = {};
  for (const gw of [5, 6]) {
    const c = await T.emitirCredencial({
      tenantId: t.id, networkId: dentro.red, nodeAddr: gw, label: `prueba gw ${gw}`,
    });
    tokens[gw] = c.token;
  }
  // Credencial sin gateway: no identifica al emisor. Se usa para comprobar
  // que la plataforma no exige coincidencia cuando no hay con que exigirla.
  const generica = await T.emitirCredencial({
    tenantId: t.id, networkId: dentro.red, label: 'prueba sin gateway',
  });

  return { id: t.id, slug, ...dentro, tokens, generica: generica.token };
}

async function limpia() {
  await pg.control('DELETE FROM tenants WHERE slug IN ($1,$2)', [SLUG_A, SLUG_B]);
}

// Lee un evento por (nodo, eventId) dentro de un cliente.
async function evento(tenantId, nodeId, srcEventId) {
  return pg.withTenant(tenantId, (c) => c.one(
    `SELECT e.*, f.pixel_x, f.pixel_y, f.max_temp_c, f.fire_lat, f.fire_lon,
            f.fire_unc_m, f.fire_bearing, f.calib_version, f.optical_axis_only
       FROM events e LEFT JOIN fire_estimates f ON f.event_id = e.id
      WHERE e.node_id = $1 AND e.source_event_id = $2`, [nodeId, srcEventId]),
    { readOnly: true });
}

(async () => {
  // Que el servidor este realmente escuchando, o la prueba "pasa" sin probar.
  try {
    const s = await fetch(`${BASE}/healthz`);
    if (!s.ok) throw new Error('healthz ' + s.status);
  } catch (err) {
    console.error('[test] el servidor no responde en %s (%s). Arrancalo con npm start.',
                  BASE, err.message);
    process.exit(1);
  }
  await pg.checkRole();
  await limpia();

  console.log('\n[1] Dos clientes con la misma numeracion de nodos');
  const A = await siembra(SLUG_A);
  const B = await siembra(SLUG_B);
  comprueba('los dos admiten un nodo 2 y dos routers 5 y 6', A.nodo2 !== B.nodo2);

  // -------------------------------------------------------------------
  console.log('\n[2] Deduplicacion: la misma alarma por los dos routers');
  const r1 = await post(A.slug, A.tokens[5],
    alarma({ origen: 2, evento: 42, gw: 5, msgId: 10 }));
  const r2 = await post(A.slug, A.tokens[6],
    alarma({ origen: 2, evento: 42, gw: 6, msgId: 11 }));
  comprueba('la primera entrega crea la alerta (201 created)',
            r1.status === 201 && r1.action === 'created', `${r1.status} ${r1.action}`);
  comprueba('la segunda se consolida (200 deduplicated)',
            r2.status === 200 && r2.action === 'deduplicated', `${r2.status} ${r2.action}`);
  const evA = await evento(A.id, A.nodo2, 42);
  comprueba('queda UNA sola alerta con deliveries = 2', evA && evA.deliveries === 2,
            evA ? `deliveries=${evA.deliveries}` : 'no existe');
  comprueba('y anotados los DOS routers', evA && evA.gateways.length === 2 &&
            evA.gateways.includes(5) && evA.gateways.includes(6),
            evA ? JSON.stringify(evA.gateways) : '-');

  // -------------------------------------------------------------------
  console.log('\n[3] El MISMO nodo y el MISMO eventId en el OTRO cliente');
  // Este es el fallo que hacia desaparecer un incendio: con la clave global
  // anterior, esta entrega se consolidaba en la alerta del cliente A, la
  // plataforma respondia 200 y el router la borraba de su cola.
  const r3 = await post(B.slug, B.tokens[5],
    alarma({ origen: 2, evento: 42, gw: 5, msgId: 10 }));
  comprueba('crea su PROPIA alerta (201), no se traga como duplicado',
            r3.status === 201 && r3.action === 'created', `${r3.status} ${r3.action}`);
  const evB = await evento(B.id, B.nodo2, 42);
  comprueba('el cliente B tiene su alerta con deliveries = 1',
            evB && evB.deliveries === 1, evB ? `deliveries=${evB.deliveries}` : 'no existe');
  const evA2 = await evento(A.id, A.nodo2, 42);
  comprueba('y la del cliente A NO se ha tocado',
            evA2 && evA2.deliveries === 2 && evA2.id === evA.id,
            evA2 ? `deliveries=${evA2.deliveries}` : 'no existe');

  // -------------------------------------------------------------------
  console.log('\n[4] Alarma en dos tiempos y regla de NO-DEGRADACION');
  // 1) el rele cierra: alarma inmediata SIN pixel -> se estima con el eje
  //    optico y la incertidumbre se abre a +-FOV/2
  const p1 = await post(A.slug, A.tokens[5],
    alarma({ origen: 2, evento: 77, gw: 5, msgId: 20 }));
  comprueba('el rele crea la alerta', p1.status === 201, `${p1.status} ${p1.action}`);
  const e1 = await evento(A.id, A.nodo2, 77);
  comprueba('sin pixel, la posicion se estima con el eje optico',
            e1 && e1.optical_axis_only === true, e1 ? String(e1.optical_axis_only) : '-');
  comprueba('el pixel 0,0 NO se guarda como si fuera un pixel real',
            e1 && e1.pixel_x === null && e1.pixel_y === null,
            e1 ? `pixel=(${e1.pixel_x},${e1.pixel_y})` : '-');
  const uncEjeOptico = e1 ? e1.fire_unc_m : null;

  // 2) contesta la camara (~1 s): mismo eventId, con pixel real y ENRICHED
  const p2 = await post(A.slug, A.tokens[5], alarma({
    origen: 2, evento: 77, gw: 5, msgId: 21, px: 220, py: 170, tempDeciC: 875,
    flags: FLAG.ACTIVE | FLAG.ENRICHED,
  }));
  comprueba('el enriquecimiento actualiza la MISMA alerta (action=enriched)',
            p2.status === 200 && p2.action === 'enriched', `${p2.status} ${p2.action}`);
  const e2 = await evento(A.id, A.nodo2, 77);
  comprueba('ahora si se guarda el pixel real', e2 && e2.pixel_x === 220 && e2.pixel_y === 170,
            e2 ? `pixel=(${e2.pixel_x},${e2.pixel_y})` : '-');
  comprueba('y la temperatura maxima', e2 && Math.abs(e2.max_temp_c - 87.5) < 0.01,
            e2 ? String(e2.max_temp_c) : '-');
  comprueba('la incertidumbre se estrecha respecto al eje optico',
            e2 && uncEjeOptico && e2.fire_unc_m < uncEjeOptico,
            `${uncEjeOptico} -> ${e2 && e2.fire_unc_m}`);
  const geo = { lat: e2.fire_lat, lon: e2.fire_lon, unc: e2.fire_unc_m };

  // 3) el MISMO aviso llega por el otro router, sin pixel. Por la malla el
  //    orden no esta garantizado: esta entrega NO puede degradar la posicion.
  const p3 = await post(A.slug, A.tokens[6],
    alarma({ origen: 2, evento: 77, gw: 6, msgId: 22 }));
  comprueba('la entrega tardia sin pixel se consolida', p3.status === 200,
            `${p3.status} ${p3.action}`);
  const e3 = await evento(A.id, A.nodo2, 77);
  comprueba('NO DEGRADA: conserva el pixel real',
            e3 && e3.pixel_x === 220 && e3.pixel_y === 170,
            e3 ? `pixel=(${e3.pixel_x},${e3.pixel_y})` : '-');
  comprueba('NO DEGRADA: conserva la posicion del foco',
            e3 && e3.fire_lat === geo.lat && e3.fire_lon === geo.lon,
            e3 ? `${e3.fire_lat},${e3.fire_lon}` : '-');
  comprueba('NO DEGRADA: conserva la incertidumbre estrecha',
            e3 && e3.fire_unc_m === geo.unc, e3 ? String(e3.fire_unc_m) : '-');
  comprueba('NO DEGRADA: conserva la temperatura',
            e3 && Math.abs(e3.max_temp_c - 87.5) < 0.01, e3 ? String(e3.max_temp_c) : '-');
  comprueba('conserva la marca ENRICHED en flags',
            e3 && (Number(e3.flags) & FLAG.ENRICHED) !== 0, e3 ? String(e3.flags) : '-');
  comprueba('y no se ha inventado una alerta nueva', e3 && e3.id === e1.id);

  // 4) MISMA camara (384x288), pixel que NO cabe en esa resolucion. Es el
  //    caso real del nodo sin ficha: el firmware escala con su resolucion de
  //    compilacion (640x512) y manda un pixel de otro marco. geo.js lo
  //    repartiria sobre fov/res_x y devolveria un rumbo fuera del cono de la
  //    propia camara, con pinta de medido. Debe caer al eje optico.
  const pFuera = await post(A.slug, A.tokens[5], alarma({
    origen: 2, evento: 78, gw: 5, msgId: 23, px: 600, py: 400, tempDeciC: 910,
    flags: FLAG.ACTIVE | FLAG.ENRICHED,
  }));
  comprueba('la alarma con pixel fuera de rango NO se pierde', pFuera.status === 201,
            `${pFuera.status} ${pFuera.action}`);
  const eFuera = await evento(A.id, A.nodo2, 78);
  comprueba('no se estima una posicion falsa: cae al eje optico',
            eFuera && eFuera.optical_axis_only === true, eFuera ? String(eFuera.optical_axis_only) : '-');
  comprueba('el rumbo se queda en el eje de la camara (180)',
            eFuera && Math.abs(eFuera.fire_bearing - 180) < 0.001,
            eFuera ? String(eFuera.fire_bearing) : '-');
  comprueba('la incertidumbre se abre a la del eje optico',
            eFuera && uncEjeOptico && Math.abs(eFuera.fire_unc_m - uncEjeOptico) < 0.001,
            `${uncEjeOptico} -> ${eFuera && eFuera.fire_unc_m}`);
  comprueba('el pixel recibido se conserva para diagnostico',
            eFuera && eFuera.pixel_x === 600 && eFuera.pixel_y === 400,
            eFuera ? `pixel=(${eFuera.pixel_x},${eFuera.pixel_y})` : '-');
  comprueba('y la temperatura de la camara sigue siendo valida',
            eFuera && Math.abs(eFuera.max_temp_c - 91.0) < 0.01, eFuera ? String(eFuera.max_temp_c) : '-');

  // -------------------------------------------------------------------
  console.log('\n[5] Rearme y re-disparo');
  const c1 = await post(A.slug, A.tokens[5], {
    msgType: MSG.ALARM_CLEAR, originId: 2, msgId: 30, nodeType: 0, hopCount: 2,
    lastRelay: 4, gatewayId: 5, payload: { eventId: 77, cameraId: 3 },
  });
  comprueba('el rearme responde cleared', c1.status === 200 && c1.action === 'cleared',
            `${c1.status} ${c1.action}`);
  const e4 = await evento(A.id, A.nodo2, 77);
  comprueba('la alerta queda rearmada', e4 && e4.status === 'cleared',
            e4 ? e4.status : '-');
  await post(A.slug, A.tokens[5], alarma({ origen: 2, evento: 77, gw: 5, msgId: 31 }));
  const e5 = await evento(A.id, A.nodo2, 77);
  comprueba('si vuelve a dispararse, pasa de nuevo a activa',
            e5 && e5.status === 'active', e5 ? e5.status : '-');

  // -------------------------------------------------------------------
  console.log('\n[6] La credencial identifica al emisor');
  const x1 = await post(A.slug, A.tokens[5],
    alarma({ origen: 2, evento: 88, gw: 6, msgId: 40 }));
  comprueba('token del gateway 5 diciendo ser el 6 → 403', x1.status === 403,
            `${x1.status} ${x1.error || ''}`);
  const x2 = await post(B.slug, A.tokens[5],
    alarma({ origen: 2, evento: 89, gw: 5, msgId: 41 }));
  comprueba('token del cliente A en la URL del cliente B → 403', x2.status === 403,
            `${x2.status} ${x2.error || ''}`);
  const x3 = await post(A.slug, 'token-que-no-existe-pero-suficientemente-largo',
    alarma({ origen: 2, evento: 90, gw: 5, msgId: 42 }));
  comprueba('token inexistente → 401', x3.status === 401, String(x3.status));
  const x4 = await post(A.slug, A.generica,
    alarma({ origen: 2, evento: 91, gw: 6, msgId: 43 }));
  comprueba('credencial sin gateway: se acepta cualquier gatewayId (no hay con que exigir)',
            x4.status === 201, `${x4.status} ${x4.action}`);

  // -------------------------------------------------------------------
  console.log('\n[7] Nodo desconocido');
  const y1 = await post(A.slug, A.tokens[5],
    alarma({ origen: 4, evento: 1, gw: 5, msgId: 50 }));
  comprueba('un nodo que no esta registrado → 404', y1.status === 404,
            `${y1.status} ${y1.error || ''}`);
  const huerfano = await pg.withTenant(A.id, (c) =>
    c.one('SELECT count(*)::int n FROM events'), { readOnly: true });
  const rechazo = await pg.withTenant(A.id, (c) => c.one(
    `SELECT node_addr, accepted, reject_reason FROM uplink_log
      WHERE node_addr = 4 ORDER BY received_at DESC LIMIT 1`), { readOnly: true });
  comprueba('queda registrado en uplink_log como NO aceptado',
            rechazo && rechazo.accepted === false, JSON.stringify(rechazo));
  // En este punto el cliente A tiene exactamente cuatro eventos: el 42 (dedup),
  // el 77 (los dos tiempos), el 78 (pixel fuera de la resolucion calibrada) y
  // el 91 (credencial sin gateway). Los intentos 88, 89 y 90 los paro la
  // credencial antes de tocar la base, y el 99 (simulada) llega despues. Si
  // aparece uno mas, algo esta creando eventos por un camino que no deberia
  // existir.
  comprueba('los eventos son exactamente los que se aceptaron, ni uno mas',
            huerfano.n === 4, `eventos en A: ${huerfano.n} (esperados 4: 42, 77, 78 y 91)`);

  // -------------------------------------------------------------------
  console.log('\n[8] Telemetria: estado ultimo y serie temporal');
  await post(A.slug, A.tokens[5], telemetria({ origen: 2, gw: 5, msgId: 60 }));
  await post(A.slug, A.tokens[5],
    telemetria({ origen: 2, gw: 5, msgId: 61, extra: { batteryPct: 14, cameraOnlineMask: 7 } }));
  const est = await pg.withTenant(A.id, (c) => c.one(
    `SELECT battery_pct, duty_remaining_s, duty_permille, state, last_telemetry
       FROM node_state WHERE node_id = $1`, [A.nodo2]), { readOnly: true });
  comprueba('node_state guarda la ultima bateria', est && est.battery_pct === 14,
            est ? String(est.battery_pct) : '-');
  comprueba('y el presupuesto de aire restante', est && est.duty_remaining_s === 316,
            est ? String(est.duty_remaining_s) : '-');
  comprueba('las metricas del perfil van al jsonb, no a columnas nuevas',
            est && est.state && est.state.camera_online_mask === 7,
            est ? JSON.stringify(est.state) : '-');
  const muestras = await pg.withTenant(A.id, (c) => c.all(
    `SELECT payload FROM telemetry_samples WHERE node_id = $1 ORDER BY ts`, [A.nodo2]),
    { readOnly: true });
  comprueba('la serie temporal guarda UNA muestra por latido', muestras.length === 2,
            `muestras: ${muestras.length}`);
  comprueba('con la bateria de cada uno (historia que antes no existia)',
            muestras.length === 2 && muestras[0].payload.battery_pct === 87 &&
            muestras[1].payload.battery_pct === 14,
            JSON.stringify(muestras.map((m) => m.payload.battery_pct)));

  // -------------------------------------------------------------------
  console.log('\n[9] Alarma de prueba: no se puede confundir con un incendio');
  const s1 = await post(A.slug, A.tokens[5], alarma({
    origen: 2, evento: 99, gw: 5, msgId: 70, flags: FLAG.ACTIVE | FLAG.SIMULATED }));
  comprueba('se acepta', s1.status === 201, String(s1.status));
  const e9 = await evento(A.id, A.nodo2, 99);
  comprueba('y queda marcada como SIMULADA (no avisar a emergencias)',
            e9 && e9.simulated === true, e9 ? String(e9.simulated) : '-');

  // -------------------------------------------------------------------
  console.log('\n[10] Contadores de uso del cliente');
  const uso = await pg.withTenant(A.id, (c) => c.one(
    `SELECT uplinks, events_new, rejected FROM usage_daily WHERE day = current_date`),
    { readOnly: true });
  comprueba('se cuentan los uplinks aceptados', uso && Number(uso.uplinks) > 0,
            JSON.stringify(uso));
  comprueba('y los rechazados aparte', uso && Number(uso.rejected) > 0, JSON.stringify(uso));
  comprueba('y los eventos nuevos', uso && Number(uso.events_new) >= 4, JSON.stringify(uso));

  console.log('\n[11] Limpieza');
  await limpia();
  const resto = await pg.control(
    'SELECT count(*)::int n FROM tenants WHERE slug IN ($1,$2)', [SLUG_A, SLUG_B]);
  comprueba('los clientes de prueba se han borrado en cascada', resto.rows[0].n === 0);

  console.log('\n%s  %d comprobaciones, %d fallos\n',
              fallos ? '✗ LA INGESTA HA CAMBIADO DE COMPORTAMIENTO' : '✓ ingesta verificada',
              ok + fallos, fallos);
  await pg.close();
  process.exit(fallos ? 1 : 0);
})().catch(async (err) => {
  console.error('\n[test] error inesperado:', err.message);
  console.error(err.stack);
  try { await limpia(); await pg.close(); } catch { /* nada que hacer */ }
  process.exit(1);
});
