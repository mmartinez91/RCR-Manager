'use strict';
// =====================================================================
// Importa la base SQLite de la instalacion mono-cliente (data/rcr.db)
// dentro de un cliente del SaaS.
//
//   node tools/import-sqlite.js --slug=collserola-poc [--red=red-1]
//                               [--db=../data/rcr.db] [--dry]
//
// Dos avisos que no son teoricos:
//
//  1. El fichero SQLite esta en WAL. Con el servidor viejo ARRANCADO, leerlo
//     o copiarlo con cp pierde lo que este en el -wal. Para al servidor, o
//     saca una copia consistente en caliente con:
//        sqlite3 data/rcr.db "VACUUM INTO 'copia.db'"
//     y pasa --db=copia.db.
//
//  2. NO se importan los usuarios. En el esquema viejo la identidad era
//     users.username UNIQUE global con rol global; aqui las personas son
//     correos con rol POR cliente y se dan de alta con tools/tenant.js. Un
//     'admin' importado a ciegas seria un owner de cliente indistinguible
//     del personal del proveedor, que es justo lo que se ha separado.
// =====================================================================
const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '..', '.env') });
const fs = require('fs');
const { DatabaseSync } = require('node:sqlite');
const pg = require('../server/pg');
const T = require('../server/tenants');

const args = {};
for (const a of process.argv.slice(2)) {
  const m = /^--([a-zA-Z][\w-]*)(?:=(.*))?$/.exec(a);
  if (m) args[m[1]] = m[2] === undefined ? true : m[2];
}
const DRY = !!args.dry;

const DB_PATH = path.resolve(args.db || path.join(__dirname, '..', 'data', 'rcr.db'));
const SLUG = args.slug;
const RED = args.red || 'red-1';

if (!SLUG) {
  console.error('[import] hace falta --slug=<cliente>. Dalo de alta antes con tools/tenant.js new');
  process.exit(1);
}
if (!fs.existsSync(DB_PATH)) {
  console.error('[import] no existe %s', DB_PATH);
  process.exit(1);
}

// El firmware manda role como entero; aqui es texto, y cada papel arrastra
// su perfil de dispositivo del catalogo.
const ROL = { 0: 'sensor', 1: 'repeater', 2: 'router' };
const PERFIL = { 0: 'rcr-camara-termica', 1: 'rcr-repetidor', 2: 'rcr-router' };

// SQLite guardaba 'YYYY-MM-DD HH:MM:SS' en UTC (ingest.js nowIso()). Sin la
// Z, Postgres lo interpretaria en la zona del servidor y el historico se
// desplazaria un par de horas: en un panel de incendios, la hora a la que
// se detecto algo no es un detalle cosmetico.
function ts(v) {
  if (!v) return null;
  const s = String(v).trim();
  if (!s) return null;
  if (/Z$|[+-]\d{2}:?\d{2}$/.test(s)) return s;
  return s.replace(' ', 'T') + 'Z';
}

const TIPO_ALARMA = { 1: 'fire-alarm', 2: 'high-temp', 3: 'tamper', 4: 'test-alarm' };

// Ventana de deduplicacion (ver server/ingest.js). Para una alerta historica
// se calcula con SU fecha, no con la de hoy: si se calculase con la de hoy,
// dos alertas viejas que reutilizaron el mismo eventId en meses distintos
// colisionarian al importarlas y una se comeria a la otra.
const VENTANA_DEDUP_MS = 30 * 24 * 3600 * 1000;

function ventanaDe(fecha) {
  const ms = fecha ? Date.parse(fecha) : NaN;
  return Math.floor((Number.isNaN(ms) ? Date.now() : ms) / VENTANA_DEDUP_MS);
}

(async () => {
  await pg.checkRole();

  const tenant = await T.buscarTenant(SLUG);
  if (!tenant) {
    console.error('[import] no hay ningun cliente con slug %s', SLUG);
    process.exit(1);
  }

  const sq = new DatabaseSync(DB_PATH, { readOnly: true });
  const tablas = new Set(
    sq.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map((r) => r.name)
  );
  const leer = (t, sql) => (tablas.has(t) ? sq.prepare(sql).all() : []);

  const nodos = leer('nodes', 'SELECT * FROM nodes ORDER BY id');
  const camaras = leer('cameras', 'SELECT * FROM cameras ORDER BY node_id, camera_id');
  const estados = leer('node_status', 'SELECT * FROM node_status');
  const alertas = leer('alerts', 'SELECT * FROM alerts ORDER BY id');
  const uplinks = leer('uplink_log', 'SELECT * FROM uplink_log ORDER BY id');
  const usuarios = leer('users', 'SELECT id, username, role FROM users');

  console.log('\n[import] origen : %s', DB_PATH);
  console.log('[import] destino: %s (%s)', tenant.name, tenant.slug);
  console.log('[import] %d nodos · %d camaras · %d estados · %d alertas · %d uplinks',
              nodos.length, camaras.length, estados.length, alertas.length, uplinks.length);
  if (usuarios.length) {
    console.log('[import] %d usuarios en el origen: NO se importan (ver cabecera del fichero)',
                usuarios.length);
    for (const u of usuarios) console.log('[import]   - %s (rol %s)', u.username, u.role);
  }
  if (DRY) {
    console.log('\n[import] --dry: no se escribe nada\n');
    await pg.close();
    return;
  }

  const resumen = await pg.withTenant(tenant.id, async (t) => {
    const red = await t.one('SELECT id FROM networks WHERE slug = $1', [RED]);
    if (!red) throw new Error(`el cliente ${SLUG} no tiene una red con slug ${RED}`);

    const perfiles = new Map(
      (await t.all(
        `SELECT id, slug FROM device_profiles WHERE tenant_id IS NULL OR tenant_id = $1`,
        [tenant.id]
      )).map((p) => [p.slug, p.id])
    );

    // Idempotencia: si ya hay nodos de esa red importados, se actualizan en
    // vez de duplicarse. Importar dos veces por un susto no debe crear una
    // red fantasma.
    const idPorAddr = new Map();
    for (const n of nodos) {
      const rol = ROL[n.role] || 'sensor';
      const fila = await t.one(
        `INSERT INTO nodes (tenant_id, network_id, node_addr, profile_id, name, role,
                            lat, lon, alt_m, tower_m, notes)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
         ON CONFLICT (network_id, node_addr) DO UPDATE SET
           name = EXCLUDED.name, role = EXCLUDED.role, lat = EXCLUDED.lat,
           lon = EXCLUDED.lon, alt_m = EXCLUDED.alt_m, tower_m = EXCLUDED.tower_m,
           notes = EXCLUDED.notes, profile_id = EXCLUDED.profile_id, updated_at = now()
         RETURNING id`,
        [tenant.id, red.id, n.id, perfiles.get(PERFIL[n.role]) || null,
         n.name || `nodo-${n.id}`, rol, n.lat, n.lon, n.alt_m ?? 0, n.tower_m ?? 10, n.notes]
      );
      idPorAddr.set(n.id, fila.id);
    }

    let nCam = 0;
    for (const c of camaras) {
      const nodeId = idPorAddr.get(c.node_id);
      if (!nodeId) continue;   // camara huerfana en el origen: no se inventa un nodo
      await t.query(
        `INSERT INTO cameras (tenant_id, node_id, camera_id, label, azimuth_deg, tilt_deg,
                              fov_h_deg, fov_v_deg, res_x, res_y, ground_alt_m,
                              calib_version, calibrated_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)
         ON CONFLICT (node_id, camera_id) DO UPDATE SET
           label = EXCLUDED.label, azimuth_deg = EXCLUDED.azimuth_deg,
           tilt_deg = EXCLUDED.tilt_deg, fov_h_deg = EXCLUDED.fov_h_deg,
           fov_v_deg = EXCLUDED.fov_v_deg, res_x = EXCLUDED.res_x, res_y = EXCLUDED.res_y,
           ground_alt_m = EXCLUDED.ground_alt_m, calib_version = EXCLUDED.calib_version,
           calibrated_at = EXCLUDED.calibrated_at`,
        [tenant.id, nodeId, c.camera_id, c.label, c.azimuth_deg, c.tilt_deg ?? 4,
         c.fov_h_deg, c.fov_v_deg, c.res_x, c.res_y, c.ground_alt_m,
         c.calib_version ?? 1, ts(c.calibrated_at)]
      );
      nCam++;
    }

    let nEst = 0;
    for (const s of estados) {
      const nodeId = idPorAddr.get(s.node_id);
      if (!nodeId) continue;
      // Lo que no es comun a todo perfil va a state (jsonb): las mascaras de
      // camara no significan nada en un nodo solar o en un rele, y en el
      // esquema viejo eran columnas de primer nivel para todos.
      const state = {
        battery_mv: s.battery_mv, camera_online_mask: s.camera_online_mask,
        camera_alarm_mask: s.camera_alarm_mask, uptime_min: s.uptime_min,
        rx_count: s.rx_count, reset_reason: s.reset_reason,
        access_iface: s.access_iface, access_left_min: s.access_left_min,
      };
      for (const k of Object.keys(state)) if (state[k] == null) delete state[k];
      await t.query(
        `INSERT INTO node_state (node_id, tenant_id, last_seen, last_telemetry, battery_pct,
                                 last_rssi_dbm, gateway_addr, last_msg_id, duty_remaining_s,
                                 duty_permille, state)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11::jsonb)
         ON CONFLICT (node_id) DO UPDATE SET
           last_seen = EXCLUDED.last_seen, last_telemetry = EXCLUDED.last_telemetry,
           battery_pct = EXCLUDED.battery_pct, last_rssi_dbm = EXCLUDED.last_rssi_dbm,
           gateway_addr = EXCLUDED.gateway_addr, last_msg_id = EXCLUDED.last_msg_id,
           duty_remaining_s = EXCLUDED.duty_remaining_s, duty_permille = EXCLUDED.duty_permille,
           state = EXCLUDED.state, updated_at = now()`,
        [nodeId, tenant.id, ts(s.last_seen), ts(s.last_telemetry), s.battery_pct,
         s.last_rssi_dbm, s.gateway_id, s.last_msg_id, s.duty_remaining_s,
         s.duty_permille, JSON.stringify(state)]
      );
      nEst++;
    }

    let nEv = 0;
    let sinNodo = 0;
    for (const a of alertas) {
      const nodeId = idPorAddr.get(a.origin_id);
      if (!nodeId) { sinNodo++; continue; }
      let gateways = [];
      try { gateways = JSON.parse(a.gateways || '[]').filter(Number.isInteger); } catch { /* '[]' */ }
      const kind = TIPO_ALARMA[a.alarm_type] || 'fire-alarm';
      const primera = ts(a.first_seen);
      const ev = await t.one(
        `INSERT INTO events (tenant_id, node_id, source_event_id, dedup_epoch, kind, severity,
                             status, simulated, flags, first_seen, last_seen, deliveries,
                             gateways, hops, rssi, snr, duty_remaining_s, payload)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18::jsonb)
         ON CONFLICT (node_id, source_event_id, dedup_epoch) DO UPDATE SET
           status = EXCLUDED.status, last_seen = EXCLUDED.last_seen,
           deliveries = EXCLUDED.deliveries, gateways = EXCLUDED.gateways,
           flags = EXCLUDED.flags
         RETURNING id`,
        [tenant.id, nodeId, a.event_id, ventanaDe(primera), kind,
         a.alarm_type === 4 ? 'info' : 'critical',
         a.status || 'active', !!a.simulated, a.flags ?? 0,
         primera, ts(a.last_seen), a.deliveries ?? 1, gateways,
         a.hops, a.rssi, a.snr, a.duty_remaining_s,
         JSON.stringify({ battery_pct: a.battery_pct ?? null })]
      );
      // La estimacion optica del foco es extension del perfil de camara
      // termica, no nucleo: no significa nada para otros perfiles.
      await t.query(
        `INSERT INTO fire_estimates (event_id, tenant_id, camera_id, alarm_type, pixel_x, pixel_y,
                                     max_temp_c, fire_lat, fire_lon, fire_dist_m, fire_bearing,
                                     fire_unc_m, calib_version)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)
         ON CONFLICT (event_id) DO UPDATE SET
           pixel_x = EXCLUDED.pixel_x, pixel_y = EXCLUDED.pixel_y,
           max_temp_c = EXCLUDED.max_temp_c, fire_lat = EXCLUDED.fire_lat,
           fire_lon = EXCLUDED.fire_lon, fire_dist_m = EXCLUDED.fire_dist_m,
           fire_bearing = EXCLUDED.fire_bearing, fire_unc_m = EXCLUDED.fire_unc_m,
           calib_version = EXCLUDED.calib_version`,
        [ev.id, tenant.id, a.camera_id, a.alarm_type, a.pixel_x, a.pixel_y, a.max_temp_c,
         a.fire_lat, a.fire_lon, a.fire_dist_m, a.fire_bearing, a.fire_unc_m, a.calib_version]
      );
      nEv++;
    }

    let nUp = 0;
    for (const u of uplinks) {
      let body = null;
      try { body = u.body ? JSON.parse(u.body) : null; } catch { body = { crudo: String(u.body) }; }
      await t.query(
        `INSERT INTO uplink_log (tenant_id, network_id, received_at, node_addr, gateway_addr,
                                 msg_type, msg_id, transport, body)
         VALUES ($1,$2,$3,$4,$5,$6,$7,'http',$8::jsonb)`,
        [tenant.id, red.id, ts(u.received_at), u.origin_id, u.gateway_id,
         u.msg_type, u.msg_id, body === null ? null : JSON.stringify(body)]
      );
      nUp++;
    }

    return { nodos: idPorAddr.size, camaras: nCam, estados: nEst, eventos: nEv,
             uplinks: nUp, alertasSinNodo: sinNodo };
  });

  await T.auditPlataforma({
    event: 'import_sqlite', tenantId: tenant.id,
    detail: { origen: DB_PATH, ...resumen },
  });

  console.log('\n[import] importado en %s:', tenant.slug);
  console.log('[import]   nodos    : %d', resumen.nodos);
  console.log('[import]   camaras  : %d', resumen.camaras);
  console.log('[import]   estados  : %d', resumen.estados);
  console.log('[import]   eventos  : %d', resumen.eventos);
  console.log('[import]   uplinks  : %d', resumen.uplinks);
  if (resumen.alertasSinNodo) {
    console.log('[import]   %d alertas del origen apuntaban a nodos que no existen en nodes:',
                resumen.alertasSinNodo);
    console.log('[import]   se han omitido. En el esquema viejo alerts.origin_id no tenia FK.');
  }
  console.log('');
  await pg.close();
})().catch(async (err) => {
  console.error('[import] error:', err.message);
  try { await pg.close(); } catch { /* nada */ }
  process.exit(1);
});
