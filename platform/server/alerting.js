'use strict';
// =====================================================================
// Configuracion y cola durable de avisos.
//
// La deteccion sigue en ingest.js. Este modulo NO decide si hay incendio:
// decide a quien se informa una vez que el evento ya existe. La separacion
// evita que un fallo del proveedor de correo/webhook pueda rechazar la
// ingesta de una alarma. Ingesta solo ENCOLA en PostgreSQL; un worker
// posterior transportara las filas pending y registrara cada intento.
// =====================================================================
const crypto = require('crypto');
const express = require('express');
const pg = require('./pg');
const T = require('./tenants');
const V = require('./validacion');
const { enviaPrueba } = require('./notification-transports');

const router = express.Router();
let auth = null;
function usarAuth(a) { auth = a; }

const administra = () => auth.requireMinRole('admin');
const soloLectura = () => auth.requireMinRole('viewer');

function ruta(fn) {
  return (req, res, next) => fn(req, res, next).catch(next);
}

async function audita(req, event, detail) {
  await T.auditTenant(req.tenant.id, {
    event,
    actorId: req.user.id,
    actorEmail: req.user.email,
    ip: req.ip,
    detail,
  });
}

// ---------------------------------------------------------------------
// Freno del boton de prueba.
//
// A PROPOSITO no reutiliza server/limites.js: ese cubo esta indexado por tipo
// de mensaje de NODO (claseDe(msgType)) y reparte presupuesto de ingesta, que
// es otro problema. Aqui el riesgo es concreto: un boton que manda correo de
// verdad es, sin freno, un generador de correo gratis apuntado al buzon de la
// persona de guardia; y con un webhook, un peticionador contra un tercero.
//
// Dos limites: uno por canal (no tiene sentido probar el mismo canal dos veces
// en el mismo minuto) y uno por cliente y hora (para que nadie recorra sus
// veinte canales en bucle).
// ---------------------------------------------------------------------
const PRUEBA_MIN_MS = Number(process.env.NOTIFY_TEST_MIN_MS || 60000);
const PRUEBA_POR_HORA = Number(process.env.NOTIFY_TEST_PER_HOUR || 10);
const pruebas = new Map();   // clave -> array de marcas de tiempo

function frenoPrueba(tenantId, channelId) {
  const ahora = Date.now();
  // Poda perezosa: sin esto el Map crece con cada cliente que haya pasado por
  // aqui alguna vez y no se vacia nunca.
  for (const [k, marcas] of pruebas) {
    const vivas = marcas.filter((t) => ahora - t < 3600000);
    if (vivas.length) pruebas.set(k, vivas); else pruebas.delete(k);
  }
  const porCliente = pruebas.get('t|' + tenantId) || [];
  const porCanal = pruebas.get('c|' + channelId) || [];
  if (porCanal.length && ahora - porCanal[porCanal.length - 1] < PRUEBA_MIN_MS) {
    const espera = Math.ceil((PRUEBA_MIN_MS - (ahora - porCanal[porCanal.length - 1])) / 1000);
    return { error: `espera ${espera} s antes de volver a probar este canal`,
             code: 'test_throttled' };
  }
  if (porCliente.length >= PRUEBA_POR_HORA) {
    return { error: `limite de ${PRUEBA_POR_HORA} pruebas por hora alcanzado`,
             code: 'test_quota' };
  }
  pruebas.set('t|' + tenantId, porCliente.concat(ahora));
  pruebas.set('c|' + channelId, porCanal.concat(ahora));
  return null;
}

function canalValido(kind, target) {
  if (kind === 'email') {
    const s = V.str(target, 320);
    return s && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(s) ? s.toLowerCase() : null;
  }
  if (kind === 'webhook') {
    const s = V.str(target, 1000);
    if (!s) return null;
    try {
      const u = new URL(s);
      // Las credenciales del transporte viven en el worker. No se aceptan
      // secretos incrustados en URL, query o fragmento que luego saldrian en
      // logs, auditoria y volcados de base de datos.
      if (u.protocol !== 'https:' || u.username || u.password || u.search || u.hash) return null;
      return u.toString();
    } catch {
      return null;
    }
  }
  return null;
}

function clasesEvento(v) {
  if (v === undefined) return [];
  if (!Array.isArray(v) || v.length > 20) return null;
  const out = [];
  for (const x of v) {
    const s = V.str(x, 60);
    if (!s || !/^[a-z0-9][a-z0-9_.-]*$/i.test(s)) return null;
    if (!out.includes(s)) out.push(s);
  }
  return out;
}

// ---------------------------------------------------------------------
// Motor de encolado. Se llama DENTRO de la transaccion de ingesta.
// ---------------------------------------------------------------------
async function enqueueEvent(t, tenantId, eventId) {
  const r = await t.query(
    `INSERT INTO notification_deliveries
       (tenant_id, event_id, policy_id, step_id, channel_id, channel_kind,
        target_snapshot, status, scheduled_at)
     SELECT e.tenant_id, e.id, p.id, s.id, c.id, c.kind, c.target,
            'pending', e.first_seen + make_interval(secs => s.delay_seconds)
       FROM events e
       JOIN nodes n ON n.id = e.node_id
       JOIN networks nw ON nw.id = n.network_id
       JOIN alert_policies p ON p.tenant_id = e.tenant_id
       JOIN alert_policy_steps s ON s.tenant_id = p.tenant_id AND s.policy_id = p.id
       JOIN notification_channels c
         ON c.tenant_id = s.tenant_id AND c.id = s.channel_id
      WHERE e.id = $1 AND e.tenant_id = $2
        AND e.status = 'active'
        AND p.enabled AND p.archived_at IS NULL
        AND c.enabled AND c.archived_at IS NULL
        AND (p.site_id IS NULL OR p.site_id = nw.site_id)
        AND (cardinality(p.event_kinds) = 0 OR e.kind = ANY(p.event_kinds))
        AND (p.include_simulated OR NOT e.simulated)
        AND (CASE e.severity WHEN 'critical' THEN 3 WHEN 'warning' THEN 2 ELSE 1 END)
            >=
            (CASE p.min_severity WHEN 'critical' THEN 3 WHEN 'warning' THEN 2 ELSE 1 END)
     ON CONFLICT (event_id, step_id) DO NOTHING
     RETURNING id`,
    [eventId, tenantId]
  );
  return r.rows;
}

async function suppressPending(t, tenantId, eventId, reason, respectStopOnAck = true) {
  const r = await t.query(
    `UPDATE notification_deliveries d
        SET status = 'suppressed', suppressed_at = now(), updated_at = now(),
            error_code = $3
       FROM alert_policies p
      WHERE d.tenant_id = $1 AND d.event_id = $2
        AND d.status IN ('pending','sending')
        AND p.tenant_id = d.tenant_id AND p.id = d.policy_id
        AND ($4::boolean = false OR p.stop_on_ack)`,
    [tenantId, eventId, reason, respectStopOnAck]
  );
  return r.rowCount;
}

// ---------------------------------------------------------------------
// API de configuracion. Admin configura; viewer puede ver el resumen para
// saber si la vigilancia de su cliente tiene escalado o no.
// ---------------------------------------------------------------------
router.get('/alerting', (req, res, next) => soloLectura()(req, res, () => ruta(async () => {
  const data = await pg.withTenant(req.tenant.id, async (t) => ({
    channels: await t.all(
      `SELECT id, name, kind,
              CASE WHEN kind='email'
                   THEN regexp_replace(target, '(^.).*(@.*$)', '\\1***\\2')
                   ELSE regexp_replace(target, '^(https://[^/]+).*$', '\\1/…') END AS target,
              enabled, verified_at, archived_at
         FROM notification_channels ORDER BY archived_at NULLS FIRST, name`),
    policies: await t.all(
      `SELECT p.id, p.name, p.enabled, p.event_kinds, p.min_severity,
              p.include_simulated, p.stop_on_ack, p.archived_at,
              si.slug AS site, si.name AS site_name,
              COALESCE(jsonb_agg(jsonb_build_object(
                'id', s.id, 'order', s.step_order, 'delaySeconds', s.delay_seconds,
                'channelId', c.id, 'channelName', c.name, 'channelKind', c.kind
              ) ORDER BY s.step_order, c.name) FILTER (WHERE s.id IS NOT NULL), '[]') AS steps
         FROM alert_policies p
         LEFT JOIN sites si ON si.id = p.site_id
         LEFT JOIN alert_policy_steps s ON s.policy_id = p.id
         LEFT JOIN notification_channels c ON c.id = s.channel_id
        GROUP BY p.id, si.slug, si.name
        ORDER BY p.archived_at NULLS FIRST, p.name`),
  }), { readOnly: true });
  res.json(data);
})(req, res, next)));

router.post('/notification-channels', (req, res, next) => administra()(req, res, () => ruta(async () => {
  const b = req.body || {};
  const name = V.str(b.name, 120);
  const kind = V.uno(b.kind, ['email', 'webhook']);
  const target = canalValido(kind, b.target);
  if (!name || !kind || !target) {
    return res.status(400).json({
      error: 'canal invalido: indica nombre y un correo o URL HTTPS sin credenciales ni query',
    });
  }
  const row = await pg.withTenant(req.tenant.id, (t) => t.one(
    `INSERT INTO notification_channels
       (tenant_id, name, kind, target, created_by)
     VALUES ($1,$2,$3,$4,$5)
     RETURNING id, name, kind, enabled, verified_at`,
    [req.tenant.id, name, kind, target, req.user.id]
  ));
  await audita(req, 'canal_notificacion_creado', {
    channelId: row.id, name: row.name, kind: row.kind,
  });
  res.status(201).json({ channel: row });
})(req, res, next)));

router.post('/notification-channels/:id/archive', (req, res, next) => administra()(req, res, () => ruta(async () => {
  if (!pg.UUID_RE.test(req.params.id)) {
    return res.status(400).json({ error: 'identificador de canal invalido' });
  }
  const n = await pg.withTenant(req.tenant.id, async (t) => {
    const r = await t.query(
      `UPDATE notification_channels
          SET enabled=false, archived_at=now(), updated_at=now()
        WHERE id=$1 AND archived_at IS NULL`, [req.params.id]);
    if (r.rowCount) {
      await t.query(
        `UPDATE notification_deliveries
            SET status='cancelled', updated_at=now(), error_code='channel_archived'
          WHERE channel_id=$1 AND status='pending'`, [req.params.id]);
    }
    return r.rowCount;
  });
  if (!n) return res.status(404).json({ error: 'canal no encontrado' });
  await audita(req, 'canal_notificacion_archivado', { channelId: req.params.id });
  res.json({ ok: true });
})(req, res, next)));

// Prueba de un canal.
//
// Por que existe: verified_at solo se LEIA para pintar una etiqueta ambar
// «pendiente», y nada la escribia nunca. Todos los canales decian pendiente
// para siempre aunque entregaran, asi que la etiqueta no significaba nada. En
// una instalacion de deteccion de incendios hay que poder demostrar que el
// canal de guardia acepta mensajes ANTES del primer incendio, no durante.
//
// NO escribe en notification_attempts: esa tabla es insert-only y su clave
// exige un delivery_id, o sea una fila en la cola de entregas de ALARMAS.
// Meter ahi una prueba obligaria a inventar una entrega falsa y ensuciaria el
// rastro con el que se demuestra que un aviso real salio. La prueba deja su
// huella en la auditoria del cliente, que es donde corresponde.
router.post('/notification-channels/:id/test', (req, res, next) => administra()(req, res, () => ruta(async () => {
  if (!pg.UUID_RE.test(req.params.id)) {
    return res.status(400).json({ error: 'identificador de canal invalido' });
  }
  const filas = await pg.withTenant(req.tenant.id, (t) => t.all(
    `SELECT id, name, kind, target, enabled, archived_at
       FROM notification_channels WHERE id=$1`, [req.params.id]), { readOnly: true });
  const canal = filas[0];
  if (!canal || canal.archived_at) {
    return res.status(404).json({ error: 'canal no encontrado' });
  }

  const freno = frenoPrueba(req.tenant.id, canal.id);
  if (freno) return res.status(429).json(freno);

  try {
    const r = await enviaPrueba({
      kind: canal.kind,
      target: canal.target,
      tenantSlug: req.tenant.slug,
      channelName: canal.name,
      actorEmail: req.user.email,
    });
    const verificado = await pg.withTenant(req.tenant.id, (t) => t.all(
      `UPDATE notification_channels SET verified_at=now(), updated_at=now()
        WHERE id=$1 RETURNING verified_at`, [canal.id]));
    await audita(req, 'canal_notificacion_probado', {
      channelId: canal.id, kind: canal.kind, providerCode: (r && r.providerCode) || null });
    return res.json({ ok: true, verified_at: verificado[0].verified_at,
                      providerCode: (r && r.providerCode) || null });
  } catch (err) {
    // El motivo se guarda y se devuelve, pero recortado: el detalle de un
    // transporte puede traer la URL completa del webhook o la respuesta del
    // servidor de correo, y ni la auditoria ni el panel son sitio para un
    // volcado. El codigo es lo accionable.
    const detalle = String(err.message || '').slice(0, 300);
    await audita(req, 'canal_notificacion_prueba_fallida', {
      channelId: canal.id, kind: canal.kind, code: err.code || 'transport_error', detalle });
    return res.status(502).json({
      error: 'el canal no ha aceptado el aviso de prueba: ' + detalle,
      code: err.code || 'transport_error' });
  }
})(req, res, next)));

router.post('/alert-policies', (req, res, next) => administra()(req, res, () => ruta(async () => {
  const b = req.body || {};
  const name = V.str(b.name, 120);
  const eventKinds = clasesEvento(b.eventKinds);
  const minSeverity = V.uno(b.minSeverity || 'critical', ['critical', 'warning', 'info']);
  const includeSimulated = b.includeSimulated === undefined ? false : V.bool(b.includeSimulated);
  const stopOnAck = b.stopOnAck === undefined ? true : V.bool(b.stopOnAck);
  const steps = Array.isArray(b.steps) ? b.steps : null;
  if (!name || eventKinds === null || !minSeverity || includeSimulated === null ||
      stopOnAck === null || !steps || !steps.length || steps.length > 20) {
    return res.status(400).json({ error: 'politica de alerta invalida' });
  }
  const limpios = [];
  for (let i = 0; i < steps.length; i++) {
    const s = steps[i] || {};
    const delay = V.ent(s.delaySeconds, 0, 604800);
    if (!pg.UUID_RE.test(String(s.channelId || '')) || delay === null) {
      return res.status(400).json({ error: `paso ${i + 1} invalido` });
    }
    limpios.push({ channelId: s.channelId, delay, order: i + 1 });
  }

  const policy = await pg.withTenant(req.tenant.id, async (t) => {
    let siteId = null;
    if (b.site) {
      const site = await t.one(
        'SELECT id FROM sites WHERE slug=$1 AND archived_at IS NULL', [V.slug(b.site)]);
      if (!site) return null;
      siteId = site.id;
    }
    const ids = [...new Set(limpios.map((s) => s.channelId))];
    const canales = await t.all(
      `SELECT id FROM notification_channels
        WHERE id = ANY($1::uuid[]) AND enabled AND archived_at IS NULL`, [ids]);
    if (canales.length !== ids.length) return null;

    const p = await t.one(
      `INSERT INTO alert_policies
         (tenant_id, site_id, name, event_kinds, min_severity,
          include_simulated, stop_on_ack, created_by)
       VALUES ($1,$2,$3,$4::text[],$5,$6,$7,$8)
       RETURNING id, name, enabled`,
      [req.tenant.id, siteId, name, eventKinds, minSeverity,
       includeSimulated, stopOnAck, req.user.id]);
    for (const s of limpios) {
      await t.query(
        `INSERT INTO alert_policy_steps
           (tenant_id, policy_id, channel_id, step_order, delay_seconds)
         VALUES ($1,$2,$3,$4,$5)`,
        [req.tenant.id, p.id, s.channelId, s.order, s.delay]);
    }
    return p;
  });
  if (!policy) return res.status(400).json({ error: 'sitio o canal no encontrado' });
  await audita(req, 'politica_alerta_creada', {
    policyId: policy.id, name: policy.name, site: b.site || null,
    eventKinds, minSeverity, includeSimulated, stopOnAck,
    steps: limpios.map((s) => ({ channelId: s.channelId, delaySeconds: s.delay })),
  });
  res.status(201).json({ policy });
})(req, res, next)));

router.post('/alert-policies/:id/archive', (req, res, next) => administra()(req, res, () => ruta(async () => {
  if (!pg.UUID_RE.test(req.params.id)) {
    return res.status(400).json({ error: 'identificador de politica invalido' });
  }
  const n = await pg.withTenant(req.tenant.id, async (t) => {
    const r = await t.query(
      `UPDATE alert_policies SET enabled=false, archived_at=now(), updated_at=now()
        WHERE id=$1 AND archived_at IS NULL`, [req.params.id]);
    if (r.rowCount) {
      await t.query(
        `UPDATE notification_deliveries SET status='cancelled', updated_at=now()
          WHERE policy_id=$1 AND status='pending'`, [req.params.id]);
    }
    return r.rowCount;
  });
  if (!n) return res.status(404).json({ error: 'politica no encontrada' });
  await audita(req, 'politica_alerta_archivada', { policyId: req.params.id });
  res.json({ ok: true });
})(req, res, next)));

router.get('/notification-deliveries', (req, res, next) => administra()(req, res, () => ruta(async () => {
  const status = req.query.status
    ? V.uno(req.query.status, ['pending','sending','sent','failed','suppressed','cancelled'])
    : null;
  if (req.query.status && !status) return res.status(400).json({ error: 'estado invalido' });
  // Filtro por evento: es el rastro de UNA alarma, lo que se ensena en su
  // ficha y lo que se lleva a un pliego para demostrar que el aviso salio.
  const event = req.query.event ? String(req.query.event) : null;
  if (event && !pg.UUID_RE.test(event)) {
    return res.status(400).json({ error: 'identificador de evento invalido' });
  }
  const limit = Math.min(Number(req.query.limit) || 100, 500);
  // El rastro de un evento se lee en orden cronologico (paso 1, paso 2, ...);
  // el listado general, con lo ultimo arriba. Son dos clausulas literales
  // elegidas aqui, nunca texto que venga de la peticion.
  const orden = event ? 'd.scheduled_at ASC, d.created_at ASC' : 'd.created_at DESC';
  const rows = await pg.withTenant(req.tenant.id, (t) => t.all(
    `SELECT d.id, d.event_id, d.channel_kind, d.target_snapshot, d.status,
            d.scheduled_at, d.attempts, d.last_attempt_at, d.sent_at,
            d.suppressed_at, d.error_code, d.error_detail, d.created_at,
            p.name AS policy, c.name AS channel, s.step_order, s.delay_seconds
       FROM notification_deliveries d
       JOIN alert_policies p ON p.id=d.policy_id
       JOIN notification_channels c ON c.id=d.channel_id
       JOIN alert_policy_steps s ON s.id=d.step_id
      WHERE ($1::text IS NULL OR d.status=$1)
        AND ($3::uuid IS NULL OR d.event_id=$3)
      ORDER BY ${orden} LIMIT $2`, [status, limit, event]), { readOnly: true });
  res.json({ deliveries: rows });
})(req, res, next)));

module.exports = { router, usarAuth, enqueueEvent, suppressPending, canalValido, clasesEvento };
