'use strict';
// =====================================================================
// Plataforma LoRa multi-tenant (SaaS de comunicacion de nodos a distancia)
//
//   - login por correo, sesion atada a un cliente (auth.js)
//   - ingesta por cliente: POST /api/t/<slug>/ingest  (ingest.js)
//   - API del panel, siempre dentro del contexto del cliente de la sesion
//   - aislamiento garantizado por Row Level Security de PostgreSQL (pg.js)
//
// Ninguna consulta de este fichero escribe WHERE tenant_id: lo pone
// Postgres. Si a una se le olvidara el filtro, devolveria cero filas en
// lugar de las del vecino. El modo de fallo por defecto es no ver nada.
// =====================================================================
const path = require('path');
// Ruta ABSOLUTA al .env: por defecto dotenv resuelve desde process.cwd(),
// asi que arrancar el servidor desde otra carpeta dejaba JWT_SECRET sin
// definir en silencio.
require('dotenv').config({ path: path.join(__dirname, '..', '.env') });
const express = require('express');
const cookieParser = require('cookie-parser');

const pg = require('./pg');
const auth = require('./auth');
const T = require('./tenants');
const V = require('./validacion');
const { handleMessage } = require('./ingest');
const lorawan = require('./lorawan');
const limites = require('./limites');
const gestion = require('./gestion');
const escrow = require('./escrow');
const usuarios = require('./usuarios');
const alerting = require('./alerting');
// gestion.js declara el rol minimo de cada ruta, pero no importa auth.js
// para no crear un ciclo de requires: se lo pasamos aqui.
gestion.usarAuth(auth);
escrow.usarAuth(auth);
usuarios.usarAuth(auth);
alerting.usarAuth(auth);
const { startMqtt } = require('./mqtt');
const { triangulateActiveAlerts } = require('./triangulate');

// RED DE SEGURIDAD. Node 22 termina el proceso ante una promesa rechazada sin
// capturar, y Express 4 no encamina a next() el rechazo de una ruta async. Una
// ruta que olvide su ruta()/try no puede apagar la entrada de alarmas de todos
// los clientes: se registra entero, para que se vea y se arregle, y el proceso
// sigue. La peticion afectada se queda sin respuesta; las demas no.
process.on('unhandledRejection', (err) => {
  console.error('[critico] promesa rechazada sin capturar (el proceso sigue):',
                (err && err.stack) || err);
});

const PORT = Number(process.env.PORT || 8080);
// Umbral por defecto. El de verdad sale del perfil del nodo y, si no, de los
// ajustes del cliente: un cliente con nodos solares que reportan cada 30 min
// y otro a red que reporta cada 5 no pueden compartir umbral.
const OFFLINE_POR_DEFECTO_MS = Number(process.env.OFFLINE_AFTER_MS || 900000);

const app = express();
app.set('trust proxy', Number(process.env.TRUST_PROXY_HOPS || 0));

// ---------------------------------------------------------------------
// Cabeceras de seguridad, sin dependencias.
//
// La CSP no lleva 'unsafe-inline' a proposito: el panel no tiene
// manejadores inline. Si alguien vuelve a poner un onclick= en el HTML, la
// CSP lo bloqueara, y eso es lo que se quiere: 'unsafe-inline' anularia la
// CSP como mitigacion del XSS almacenado.
// ---------------------------------------------------------------------
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
  res.setHeader('Permissions-Policy', 'geolocation=(), microphone=(), camera=()');
  res.setHeader('Content-Security-Policy', [
    "default-src 'self'",
    "script-src 'self' https://unpkg.com",
    "style-src 'self' 'unsafe-inline' https://unpkg.com",
    // unpkg.com en img-src: los iconos del control de capas de Leaflet
    // (layers.png) vienen del mismo paquete con SRI que ya se confia en
    // script-src, que es una concesion mucho mayor que una imagen.
    "img-src 'self' data: https://unpkg.com https://*.tile.openstreetmap.org " +
      "https://*.tile.opentopomap.org https://server.arcgisonline.com",
    "connect-src 'self'",
    "frame-ancestors 'none'",
    "base-uri 'none'",
    "object-src 'none'",
  ].join('; '));
  if (process.env.NODE_ENV === 'production') {
    res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
  }
  next();
});

app.use(express.json({ limit: '64kb' }));
app.use(cookieParser());

// ---------------------------------------------------------------------
// Autenticacion
// ---------------------------------------------------------------------
app.use('/api/auth', auth.router);

// ---------------------------------------------------------------------
// Ingesta desde los nodos-router
//
// El cliente lo resuelve la credencial (X-RCR-Token), nunca el cuerpo. El
// slug de la ruta sirve para enrutar y para leer los logs: si no coincide
// con el de la credencial, auth.requireIngestCredential responde 403.
//
// /api/ingest sin slug se mantiene para los nodos ya provisionados con la
// URL antigua: la credencial basta para saber de quien es el mensaje.
// ---------------------------------------------------------------------
async function ingesta(req, res) {
  // Freno de caudal POR CLIENTE, con cubo aparte y mucho mayor para las
  // emergencias: un limite de plan no bloquea jamas un aviso de incendio.
  // Ver server/limites.js.
  const freno = limites.consume(req.ingest.tenantId,
                                req.body && req.body.msgType);
  if (freno) {
    console.warn('[ingest] %s: freno de caudal (%s) → %d',
                 req.ingest.tenantSlug, freno.body.clase, freno.status);
    return res.status(freno.status).json(freno.body);
  }

  const r = await handleMessage(req.body, {
    tenantId: req.ingest.tenantId,
    tenantSlug: req.ingest.tenantSlug,
    networkId: req.ingest.networkId,
    gatewayAddr: req.ingest.gatewayAddr,
    settings: req.ingest.settings,
    source: 'http',
    ip: req.ip,
  });
  res.status(r.status).json(r.body);
}

app.post('/api/t/:slug/ingest', auth.requireIngestCredential, ingesta);
app.post('/api/ingest', auth.requireIngestCredential, ingesta);

// Entrada LoRaWAN estandar: el webhook del servidor de red (ChirpStack o The
// Things Stack). Misma credencial y mismo freno de caudal que la malla; la
// credencial tiene que ser de una red de tipo 'lorawan'. Ver server/lorawan.js.
//
// Con try/catch: el proveedor y el cuerpo los elige quien tenga CUALQUIER
// credencial de ingesta, de cualquier cliente, y lo que lance handleUplink
// sin capturar tumbaba el proceso entero.
app.post('/api/t/:slug/lorawan/:proveedor', auth.requireIngestCredential, async (req, res, next) => {
  try {
    const freno = limites.consume(req.ingest.tenantId, undefined);
    if (freno) return res.status(freno.status).json(freno.body);
    const r = await lorawan.handleUplink(req.params.proveedor, req.body, req.query, {
      tenantId: req.ingest.tenantId,
      tenantSlug: req.ingest.tenantSlug,
      networkId: req.ingest.networkId,
      gatewayAddr: req.ingest.gatewayAddr,
      source: 'http',
      ip: req.ip,
    });
    res.status(r.status).json(r.body);
  } catch (err) { next(err); }
});

// =====================================================================
// API del panel. Todo lo de aqui exige sesion y va dentro del contexto del
// cliente de esa sesion.
// =====================================================================

// Umbral de "sin contacto" para un nodo: manda el perfil, luego el cliente,
// luego el valor del proceso.
function umbralOffline(nodo, tenant) {
  if (nodo.offline_after_ms) return Number(nodo.offline_after_ms);
  const s = tenant.settings || {};
  if (s.offline_after_ms) return Number(s.offline_after_ms);
  return OFFLINE_POR_DEFECTO_MS;
}

// Primer nivel de degradación: falta UN refresco. El umbral de caída de los
// perfiles RCR equivale a tres latidos perdidos (15 min con telemetría a 5),
// por eso el refresco esperado es un tercio. El cliente puede fijarlo de
// forma explícita cuando use otra cadencia.
function umbralRefresco(nodo, tenant) {
  const s = tenant.settings || {};
  if (s.refresh_after_ms) return Number(s.refresh_after_ms);
  return Math.max(1000, Math.floor(umbralOffline(nodo, tenant) / 3));
}

// Salud de un nodo: nivel (offline | alarm | warn | ok) y las razones
// concretas de mantenimiento preventivo cuando aplica.
function saludNodo(nodo, tenant, enAlarma) {
  const razones = [];
  const st = nodo.state || {};
  const vistoMs = nodo.last_seen ? new Date(nodo.last_seen).getTime() : 0;
  const umbral = umbralOffline(nodo, tenant);

  // PLANIFICADO NO ES CAIDO. Un poste dado de alta que todavia no se ha
  // instalado y uno instalado que ha dejado de responder se verian los dos
  // en gris, y para quien esta de guardia son dos cosas completamente
  // distintas: una es trabajo pendiente y la otra es una averia.
  if (nodo.lifecycle === 'planned') {
    return { level: 'planned',
             reasons: ['dado de alta, todavía sin instalar (nunca ha emitido)'] };
  }

  // En mantenimiento, "sin contacto" es lo esperado: alguien lo ha bajado del
  // poste a proposito. Se dice, pero no se pinta como averia.
  if (nodo.lifecycle === 'maintenance') {
    return { level: 'maintenance', reasons: ['en mantenimiento'] };
  }

  if (!vistoMs || Date.now() - vistoMs > umbral) {
    razones.push(
      vistoMs
        ? `sin contacto desde ${new Date(vistoMs).toISOString().slice(0, 16).replace('T', ' ')} UTC`
        : 'sin contacto registrado'
    );
    return { level: 'offline', reasons: razones };
  }

  // Umbral de bateria del PERFIL: "bateria baja" no significa lo mismo en un
  // nodo solar que en uno conectado a red.
  const umbralBat = (nodo.metrics && nodo.metrics.batteryPct &&
                     nodo.metrics.batteryPct.avisoBajo) || 20;
  if (nodo.battery_pct != null && nodo.battery_pct < umbralBat) {
    razones.push(`batería al ${nodo.battery_pct}%`);
  }

  // Camaras caidas: la mascara esperada se calcula con las camaras que este
  // nodo tiene DE VERDAD. Antes se memoizaba por id de nodo en un objeto de
  // modulo, asi que dos clientes con un nodo 1 compartian el conteo y se
  // reportaban camaras inexistentes como caidas (o se ocultaban las reales).
  if (nodo.camera_count > 0 && st.camera_online_mask != null) {
    const esperada = (1 << nodo.camera_count) - 1;
    const faltan = esperada & ~st.camera_online_mask;
    if (faltan) {
      const ids = [];
      for (let i = 0; i < 8; i++) if (faltan & (1 << i)) ids.push(i + 1);
      razones.push(`cámara(s) ${ids.join(', ')} sin conexión`);
    }
  }

  // Presupuesto de aire agotado. A 0, el nodo SOLO emitira emergencias:
  // dejara de mandar telemetria, bateria y salud. Sin esto, el panel no
  // puede distinguir "nodo callado" de "nodo sin presupuesto", que son dos
  // averias completamente distintas.
  if (nodo.duty_remaining_s != null && nodo.duty_remaining_s <= 60) {
    razones.push(nodo.duty_remaining_s <= 0
      ? 'sin presupuesto de emisión: solo emitirá emergencias'
      : `presupuesto de emisión casi agotado (${nodo.duty_remaining_s} s)`);
  }

  // Interfaz de configuracion abierta. Un AP o un BLE abierto sin
  // intervencion programada es la unica senal de que alguien ha abierto la
  // puerta de un poste desde el aire.
  if (st.access_iface) {
    razones.push(`interfaz de configuración abierta (${st.access_left_min ?? '?'} min)`);
  }

  if (enAlarma || st.camera_alarm_mask) return { level: 'alarm', reasons: razones };
  return { level: razones.length ? 'warn' : 'ok', reasons: razones };
}

// Forma de nodo que espera el panel. Se mantiene `id` = node_addr (el numero
// que el operador ve pintado en el poste y el que lleva el firmware) y se
// anade `uuid` para las referencias internas.
function nodoParaPanel(n, nivel, razones) {
  return {
    id: n.node_addr,
    uuid: n.id,
    network: n.network_slug,
    // El emplazamiento viaja en cada nodo y en cada alerta porque el panel
    // filtra el INVENTARIO por sitio pero NO las alarmas: una alarma de otro
    // emplazamiento se ensena igual, y hay que poder decir de cual es.
    site: n.site_slug,
    site_name: n.site_name,
    name: n.name,
    role: n.role,
    profile: n.profile_slug,
    lat: n.lat,
    lon: n.lon,
    alt_m: n.alt_m,
    tower_m: n.tower_m,
    level: nivel,
    lifecycle: n.lifecycle,
    position_source: n.position_source,
    maintenance: razones,
    status: {
      last_seen: n.last_seen,
      last_telemetry: n.last_telemetry,
      refresh_after_ms: n.refresh_after_ms_effective,
      offline_after_ms: n.offline_after_ms_effective,
      battery_pct: n.battery_pct,
      last_rssi_dbm: n.last_rssi_dbm,
      gateway_id: n.gateway_addr,
      duty_remaining_s: n.duty_remaining_s,
      duty_permille: n.duty_permille,
      ...(n.state || {}),
    },
    cameras: n.cameras || [],
  };
}

const SQL_NODOS = `
  SELECT n.id, n.node_addr, n.name, n.role, n.lat, n.lon, n.alt_m, n.tower_m, n.notes,
         n.status AS lifecycle, n.position_source,
         r.slug AS network_slug, r.id AS network_id,
         si.slug AS site_slug, si.name AS site_name,
         p.slug AS profile_slug, p.offline_after_ms, p.metrics,
         s.last_seen, s.last_telemetry, s.battery_pct, s.last_rssi_dbm, s.gateway_addr,
         s.duty_remaining_s, s.duty_permille, s.state,
         (SELECT count(*) FROM cameras c WHERE c.node_id = n.id)::int AS camera_count
    FROM nodes n
    JOIN networks r        ON r.id = n.network_id
    JOIN sites si          ON si.id = r.site_id
    LEFT JOIN device_profiles p ON p.id = n.profile_id
    LEFT JOIN node_state s ON s.node_id = n.id
   WHERE n.status <> 'retired'
     -- Una red archivada no pinta sus postes. Sin esto, archivar hacia que la
     -- red desapareciera del selector pero sus nodos siguieran en el mapa: el
     -- operador cree haber dado de baja un despliegue que sigue a la vista.
     AND r.archived_at IS NULL
   ORDER BY r.slug, n.node_addr`;

// Alertas en la forma que ya consume el panel (y la app): los campos del
// foco vienen de fire_estimates, que es la extension del perfil de camara
// termica, no del nucleo de eventos.
const SQL_EVENTOS = `
  SELECT e.id, e.tenant_id, e.source_event_id AS event_id, e.kind, e.severity, e.status, e.simulated,
         e.flags, e.first_seen, e.last_seen, e.deliveries, e.gateways, e.hops, e.rssi, e.snr,
         e.duty_remaining_s, e.payload, e.acked_at,
         -- Quien acuso, no solo cuando: el historial de alarmas es la prueba
         -- de trazabilidad que pide un pliego, y "acusada" sin nombre no
         -- responde a la pregunta que se hace en una revision de incidente.
         ack.email AS acked_por,
         n.id AS origin_uuid, n.node_addr AS origin_id,
         n.name AS node_name, n.lat AS node_lat, n.lon AS node_lon,
         r.id AS network_id, r.slug AS network_slug, si.slug AS site_slug, si.name AS site_name,
         f.camera_id, f.alarm_type, f.pixel_x, f.pixel_y, f.max_temp_c,
         f.fire_lat, f.fire_lon, f.fire_dist_m, f.fire_bearing, f.fire_unc_m,
         f.calib_version, f.optical_axis_only
    FROM events e
    JOIN nodes n    ON n.id = e.node_id
    JOIN networks r ON r.id = n.network_id
    JOIN sites si   ON si.id = r.site_id
    LEFT JOIN fire_estimates f ON f.event_id = e.id
    LEFT JOIN users ack ON ack.id = e.acked_by`;

function eventoParaPanel(e) {
  return {
    ...e,
    site: e.site_slug,
    site_name: e.site_name,
    // El panel espera booleanos como 0/1 en algun sitio y objeto node.
    simulated: e.simulated ? 1 : 0,
    node: e.node_lat == null ? null
        : { uuid: e.origin_uuid, name: e.node_name, lat: e.node_lat, lon: e.node_lon },
  };
}

// Vista consolidada del mapa. El panel la pide cada pocos segundos.
app.get('/api/overview', auth.requireAuth, async (req, res, next) => {
  try {
    const datos = await pg.withTenant(req.tenant.id, async (t) => {
      const nodos = await t.all(SQL_NODOS);
      const cams = await t.all(
        `SELECT node_id, camera_id, label, azimuth_deg, tilt_deg, fov_h_deg, fov_v_deg,
                res_x, res_y, calib_version
           FROM cameras ORDER BY node_id, camera_id`);
      // Limite explicito: sin el, un cliente con una tormenta de alarmas se
      // lleva la respuesta entera. Y el limite es POR CLIENTE, no global
      // como el LIMIT 200 de antes, que hacia que el cliente ruidoso
      // vaciase el historial del silencioso.
      const activos = await t.all(
        `${SQL_EVENTOS} WHERE e.status = 'active' ORDER BY e.last_seen DESC LIMIT 200`);
      return { nodos, cams, activos };
    }, { readOnly: true });

    const camsPorNodo = new Map();
    for (const c of datos.cams) {
      if (!camsPorNodo.has(c.node_id)) camsPorNodo.set(c.node_id, []);
      camsPorNodo.get(c.node_id).push(c);
    }

    // node_addr solo es unico DENTRO de una red. La UUID identifica el poste
    // real: si dos redes tienen ambas un nodo 1, la alarma de una no puede
    // pintar la otra en rojo.
    const enAlarma = new Set(datos.activos.map((a) => a.origin_uuid));
    const nodos = datos.nodos.map((n) => {
      n.cameras = camsPorNodo.get(n.id) || [];
      n.refresh_after_ms_effective = umbralRefresco(n, req.tenant);
      n.offline_after_ms_effective = umbralOffline(n, req.tenant);
      const s = saludNodo(n, req.tenant, enAlarma.has(n.id));
      return nodoParaPanel(n, s.level, s.reasons);
    });

    const alertas = datos.activos.map(eventoParaPanel);
    // La lista ya viene de una consulta con contexto de cliente, asi que el
    // cruce de vectores no puede mezclar alertas de dos clientes: RLS lo
    // impide antes de llegar aqui.
    const triangulaciones = triangulateActiveAlerts(alertas);

    res.json({
      now: new Date().toISOString(),
      tenant: { slug: req.tenant.slug, name: req.tenant.name },
      offlineAfterMs: (req.tenant.settings || {}).offline_after_ms || OFFLINE_POR_DEFECTO_MS,
      refreshAfterMs: (req.tenant.settings || {}).refresh_after_ms ||
        Math.floor(((req.tenant.settings || {}).offline_after_ms || OFFLINE_POR_DEFECTO_MS) / 3),
      nodes: nodos,
      alerts: alertas,
      triangulations: triangulaciones,
      maintenance: nodos.filter((n) => n.maintenance.length > 0)
        .map((n) => ({ id: n.id, name: n.name, level: n.level, reasons: n.maintenance })),
      counts: {
        activeAlerts: alertas.length,
        // Los planificados no cuentan ni como en linea ni como caidos: no
        // estan instalados todavia. Meterlos en "3 de 9 nodos en linea"
        // haria parecer averiada una red que simplemente no esta montada.
        online: nodos.filter((n) => n.level !== 'offline' && n.level !== 'planned').length,
        total: nodos.filter((n) => n.level !== 'planned').length,
        planned: nodos.filter((n) => n.level === 'planned').length,
      },
    });
  } catch (err) { next(err); }
});

// Historial de eventos. Paginado por cursor: el LIMIT fijo global anterior
// no era solo una fuga, es que con varios clientes el historial dejaba de
// funcionar para el que menos alarmas tenia.
app.get('/api/alerts', auth.requireAuth, async (req, res, next) => {
  try {
    const limite = Math.min(Number(req.query.limit) || 100, 500);
    const antes = req.query.before ? new Date(req.query.before) : null;
    const filas = await pg.withTenant(req.tenant.id, (t) => t.all(
      `${SQL_EVENTOS} WHERE ($1::timestamptz IS NULL OR e.last_seen < $1)
        ORDER BY e.last_seen DESC LIMIT $2`,
      [antes && !isNaN(antes) ? antes.toISOString() : null, limite]
    ), { readOnly: true });
    res.json({
      alerts: filas.map(eventoParaPanel),
      nextBefore: filas.length === limite ? filas[filas.length - 1].last_seen : null,
    });
  } catch (err) { next(err); }
});

// Acuse de una alerta.
//
// Un viewer es de solo lectura por diseno: podia acusar recibo de una alarma
// ACTIVA y sacarla de /api/overview, que filtra por status activo. O sea que
// el rol de solo lectura podia ocultar un incendio del panel.
//
// Y el id ya no es un entero global: era un IDOR entre clientes. Ahora es un
// uuid y, sobre todo, RLS impide que el UPDATE alcance la fila de otro
// cliente aunque se acierte el identificador.
app.post('/api/alerts/:id/ack', auth.requireAuth,
         auth.requireRole('owner', 'admin', 'operator'), async (req, res, next) => {
  try {
    if (!pg.UUID_RE.test(req.params.id)) {
      return res.status(400).json({ error: 'identificador de alerta invalido' });
    }
    const r = await pg.withTenant(req.tenant.id, async (t) => {
      const cambio = await t.query(
        `UPDATE events SET status = 'acknowledged', acked_at = now(), acked_by = $2
          WHERE id = $1 AND status = 'active'`,
        [req.params.id, req.user.id]
      );
      if (cambio.rowCount) {
        await alerting.suppressPending(t, req.tenant.id, req.params.id, 'acknowledged');
      }
      return cambio;
    });
    await T.auditTenant(req.tenant.id, {
      event: 'alerta_acuse', actorId: req.user.id, actorEmail: req.user.email, ip: req.ip,
      detail: { alerta: req.params.id, cambiada: r.rowCount > 0 },
    });
    // 404 y no 403 cuando no hay nada que cambiar: distinguir "no es tuya" de
    // "no existe" convertiria la ruta en un oraculo de enumeracion.
    if (!r.rowCount) return res.status(404).json({ ok: false, error: 'alerta no encontrada o ya acusada' });
    res.json({ ok: true });
  } catch (err) { next(err); }
});


// Auditoria del cliente. Es suya: en el esquema anterior security_log era
// una tabla global y el registro de accesos de un cliente quedaba en la
// misma vista que el de otro.
app.get('/api/audit', auth.requireAuth, auth.requireMinRole('admin'),
        async (req, res, next) => {
  try {
    const limite = Math.min(Number(req.query.limit) || 100, 500);
    const filas = await pg.withTenant(req.tenant.id, (t) => t.all(
      `SELECT ts, event, actor_email, ip, detail FROM audit_log
        ORDER BY ts DESC LIMIT $1`, [limite]), { readOnly: true });
    res.json({ entries: filas });
  } catch (err) { next(err); }
});

// Consumo del cliente: la base de la factura y del limite de plan.
app.get('/api/usage', auth.requireAuth, auth.requireMinRole('admin'), async (req, res, next) => {
  try {
    const dias = Math.min(Number(req.query.days) || 30, 365);
    const datos = await pg.withTenant(req.tenant.id, async (t) => ({
      diario: await t.all(
        `SELECT day, uplinks, events_new, rejected FROM usage_daily
          WHERE day > current_date - $1::int ORDER BY day`, [dias]),
      nodos: (await t.one(`SELECT count(*)::int AS n FROM nodes WHERE status <> 'retired'`)).n,
      almacen: await t.one(
        `SELECT (SELECT count(*) FROM telemetry_samples)::bigint AS muestras,
                (SELECT count(*) FROM events)::bigint AS eventos,
                (SELECT count(*) FROM uplink_log)::bigint AS uplinks`),
    }), { readOnly: true });
    res.json({ tenant: req.tenant.slug, days: dias, ...datos });
  } catch (err) { next(err); }
});

// ---------------------------------------------------------------------
// Vista del proveedor. El unico privilegio que cruza clientes, y por eso
// exige is_provider_staff y no un rol de cliente.
// ---------------------------------------------------------------------
app.get('/api/admin/tenants', auth.requireAuth, async (req, res, next) => {
  try {
    if (!req.user.staff) return res.status(403).json({ error: 'solo personal del proveedor' });
    res.json({ tenants: await T.listarTenants() });
  } catch (err) { next(err); }
});

app.post('/api/admin/tenants', auth.requireAuth, async (req, res, next) => {
  try {
    if (!req.user.staff) return res.status(403).json({ error: 'solo personal del proveedor' });
    const b = req.body || {};
    const slug = V.slug(b.slug, 40);
    const name = V.str(b.name, 120);
    const ownerEmail = V.str(b.ownerEmail, 200);
    const ownerName = b.ownerName ? V.str(b.ownerName, 80) : null;
    const siteName = V.str(b.siteName || 'Principal', 120);
    const deploymentProfile = V.uno(b.deploymentProfile || 'managed', ['managed','on_premise']);
    if (!slug || !name || !ownerEmail || !ownerEmail.includes('@') || !siteName || !deploymentProfile) {
      return res.status(400).json({ error: 'slug, nombre, owner, emplazamiento o perfil invalidos' });
    }
    const out = await T.altaGestionada({ slug, name, ownerEmail, ownerName, siteName,
      deploymentProfile, actorId: req.user.id, actorEmail: req.user.email, ip: req.ip });
    res.status(201).json({ tenant: out.tenant, owner: out.user,
      password: out.password, cuentaNueva: out.cuentaNueva });
  } catch (err) {
    if (err.code === '23505') return res.status(409).json({ error: 'el slug o la membresia ya existe' });
    next(err);
  }
});

app.patch('/api/admin/tenants/:slug/status', auth.requireAuth, async (req, res, next) => {
  try {
    if (!req.user.staff) return res.status(403).json({ error: 'solo personal del proveedor' });
    const slug = V.slug(req.params.slug, 40);
    const status = V.uno(req.body && req.body.status, ['active','suspended']);
    if (!slug || !status) return res.status(400).json({ error: 'cliente o estado invalido' });
    if (slug === req.tenant.slug && status === 'suspended') {
      return res.status(409).json({ error: 'cambia de cliente antes de suspender el contexto actual' });
    }
    const tenant = await T.cambiarEstadoTenant({ slug, status, actorId: req.user.id,
      actorEmail: req.user.email, ip: req.ip });
    if (!tenant) return res.status(404).json({ error: 'cliente no encontrado' });
    res.json({ tenant });
  } catch (err) { next(err); }
});

// ---------------------------------------------------------------------
// Gestion del inventario: sitios, redes, nodos, camaras y credenciales.
//
// Vive en server/gestion.js. Se monta bajo /api con la sesion ya exigida,
// asi que ninguna de sus rutas repite requireAuth, y cada una declara el rol
// minimo que necesita.
//
// Se monta DESPUES de las rutas sueltas del panel para que ninguna de ellas
// pase dos veces por requireAuth. Y las de ingesta y autenticacion estan
// registradas antes, asi que tampoco pasan por aqui.
//
// Los cuatro routers van EN LA MISMA capa: apilarlos en varios app.use haria
// correr requireAuth una vez por capa atravesada (cada pasada son tres
// consultas de plano de control). La custodia va antes de gestion.router
// para que sus rutas ganen: son mas especificas (/networks/:slug/escrow) y
// gestion tiene un /networks/:slug que podria comersela segun el orden.
// ---------------------------------------------------------------------
app.use('/api', auth.requireAuth, escrow.router, alerting.router,
        usuarios.router, gestion.router);

// ---------------------------------------------------------------------
// Estatico y paginas
// ---------------------------------------------------------------------
const PUBLIC_DIR = path.join(__dirname, '..', 'public');
const VIEWS_DIR = path.join(__dirname, '..', 'views');

app.use(express.static(PUBLIC_DIR, { index: false }));

// Se VERIFICA el token, no solo su presencia: antes bastaba tener una cookie
// con cualquier contenido para que se sirviera el armazon del panel.
// El panel entero es UNA pagina: mapa, dispositivos, redes, plantillas,
// credenciales y provision son secciones del mismo armazon (views/app.html).
// Antes eran dos paginas con la cabecera duplicada.
app.get('/', async (req, res) => {
  const token = req.cookies && req.cookies.rcr_token;
  if (!token || !(await auth.tokenValido(token))) return res.redirect('/login.html');
  res.sendFile(path.join(VIEWS_DIR, 'app.html'));
});

// Gestion del inventario. Se sirve desde views/, NO desde public/, y con la
// misma verificacion de token que el mapa: express.static entrega
// public/login.html sin sesion, asi que un gestion.html colocado alli se
// serviria a cualquiera que supiera la URL. La API seguiria devolviendo 401,
// pero entregar el armazon a quien no tiene sesion no aporta nada y confunde
// el diagnostico.
// /gestion fue pagina propia hasta que el panel se unifico. Se redirige en
// vez de devolver 404: hay enlaces guardados y marcadores que apuntan aqui,
// y romperlos no compra nada.
app.get('/gestion', (req, res) => res.redirect('/#/nodos'));

app.get('/healthz', async (req, res) => {
  try {
    await pg.ping();
    res.json({ ok: true });
  } catch {
    res.status(503).json({ ok: false, error: 'base de datos inalcanzable' });
  }
});

app.use((req, res) => res.status(404).json({ error: 'no encontrado' }));

// Manejador de errores: nunca se filtra el mensaje del motor al cliente (una
// traza de Postgres describe el esquema), pero si se registra completo.
app.use((err, req, res, _next) => {
  console.error('[error] %s %s → %s', req.method, req.originalUrl, err.stack || err.message);
  if (res.headersSent) return;

  // Los errores del motor se traducen a codigos HTTP con sentido, pero NUNCA
  // se reenvia su mensaje: una traza de Postgres describe el esquema (nombres
  // de tabla, de columna y de constraint) a quien la reciba.
  if (err.code === '23505') {
    return res.status(409).json({ error: 'ya existe algo con esa clave' });
  }
  // 22021: un NUL u otro byte que UTF8 no admite, siempre venido de fuera.
  if (err.code === '23514' || err.code === '22P02' || err.code === '22003' ||
      err.code === '22021') {
    return res.status(400).json({ error: 'algun valor esta fuera de lo permitido' });
  }
  if (err.code === '23503') {
    return res.status(409).json({ error: 'eso esta referenciado por otra cosa' });
  }
  if (err.code === '42501') {
    // Politica de RLS: alguien ha intentado escribir con el tenant de otro.
    // Es un 404 de cara afuera: confirmar la existencia seria un oraculo.
    return res.status(404).json({ error: 'no encontrado' });
  }
  res.status(500).json({ error: 'error interno' });
});

// =====================================================================
async function arranca() {
  await pg.checkRole();
  await pg.checkIsolation();

  // FALLO CERRADO POR VERSION DE ESQUEMA.
  //
  // migrate.js ya comprueba el hash inmutable al APLICAR, pero nada lo
  // comprobaba al ARRANCAR: desplegar codigo viejo contra una base ya
  // migrada arrancaba en silencio y escribia con el esquema equivocado, que
  // es de los fallos mas dificiles de diagnosticar despues.
  const enBase = await pg.versionEsquema();
  if (enBase === null) {
    console.error('[fatal] la base no tiene esquema. Ejecuta: npm run migrate');
    process.exit(1);
  }
  const enCodigo = require('./esquema').versionDelCodigo();

  if (enBase < enCodigo) {
    console.error('[fatal] la base esta en la version %d y este codigo trae la %d.',
                  enBase, enCodigo);
    console.error('[fatal] Faltan migraciones por aplicar: npm run migrate');
    process.exit(1);
  }
  if (enBase > enCodigo) {
    console.error('[fatal] la base esta en la version %d y este codigo solo conoce la %d.',
                  enBase, enCodigo);
    console.error('[fatal] Es codigo VIEJO contra una base ya migrada: servir asi');
    console.error('[fatal] escribiria con el esquema equivocado. Despliega la version');
    console.error('[fatal] de codigo correspondiente o revierte la migracion.');
    process.exit(1);
  }
  console.log('[pg] esquema en la version %d (la que espera el codigo)', enBase);

  const clientes = await T.listarTenants();
  if (!clientes.length) {
    console.warn('[aviso] no hay ningun cliente dado de alta.');
    console.warn('[aviso] Alta: node tools/tenant.js new --slug=... --name=... --admin=...');
  } else {
    console.log('[rcr] %d cliente(s): %s', clientes.length,
                clientes.map((c) => c.slug).join(', '));
  }

  const server = app.listen(PORT, () => {
    console.log('[rcr] plataforma escuchando en http://localhost:%d', PORT);
    if (process.env.NODE_ENV !== 'production') {
      console.warn('[aviso] SIN TLS. El login y el JWT viajan en claro.');
      console.warn('[aviso] En produccion: proxy inverso con TLS + NODE_ENV=production');
    }
    startMqtt().catch((err) => {
      // MQTT es opcional: un fallo de su configuracion no debe tumbar la via
      // HTTP que recibe las alarmas, pero tampoco puede quedar como rechazo
      // de promesa sin registrar.
      console.error('[mqtt] NO se pudo arrancar el puente:', err.message);
    });
  });

  // Cierre ordenado: se dejan de aceptar peticiones y se cierra el pool, para
  // no dejar transacciones abiertas colgando en el servidor de base de datos.
  for (const sig of ['SIGINT', 'SIGTERM']) {
    process.on(sig, () => {
      console.log('[rcr] cerrando por %s', sig);
      server.close(async () => {
        try { await pg.close(); } catch { /* ya da igual */ }
        process.exit(0);
      });
      setTimeout(() => process.exit(0), 5000).unref();
    });
  }
}

arranca().catch((err) => {
  console.error('[fatal] no se pudo arrancar:', err.message);
  process.exit(1);
});
