'use strict';
// =====================================================================
// Worker durable de avisos.
//
// Se ejecuta separado del servidor HTTP (`npm run worker:notifications`).
// Recorre clientes activos y reclama cada entrega dentro de SU contexto RLS.
// La red nunca se toca con una transaccion abierta: una caida de SMTP o de
// un webhook no ocupa el pool ni bloquea la ingesta de alarmas.
// =====================================================================
const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '..', '.env') });
const pg = require('../server/pg');
const { entregaPorCanal, esperaReintento } = require('../server/notification-transports');

const POLL_MS = Math.max(500, Number(process.env.NOTIFY_POLL_MS || 2000));
const BATCH = Math.max(1, Math.min(100, Number(process.env.NOTIFY_BATCH || 20)));
const MAX_ATTEMPTS = Math.max(1, Math.min(100, Number(process.env.NOTIFY_MAX_ATTEMPTS || 8)));
const STALE_SECONDS = Math.max(30, Number(process.env.NOTIFY_STALE_SECONDS || 300));
let parar = false;

async function preparaTenant(tenantId) {
  await pg.withTenant(tenantId, async (t) => {
    // Un proceso muerto puede dejar una entrega en sending. Solo vuelve a
    // pending si aun procede y conserva intentos; lo agotado queda failed.
    await t.query(
      `UPDATE notification_deliveries d
          SET status = CASE WHEN d.attempts >= $2 THEN 'failed' ELSE 'pending' END,
              scheduled_at = CASE WHEN d.attempts >= $2 THEN d.scheduled_at ELSE now() END,
              error_code = 'worker_stale', updated_at = now()
         FROM events e, alert_policies p
        WHERE d.event_id=e.id AND d.policy_id=p.id
          AND d.status='sending'
          AND d.last_attempt_at < now() - make_interval(secs => $1)
          AND (e.status='active' OR (e.status='acknowledged' AND NOT p.stop_on_ack))`,
      [STALE_SECONDS, MAX_ATTEMPTS]);
    await t.query(
      `UPDATE notification_deliveries d
          SET status='suppressed', suppressed_at=now(), updated_at=now(),
              error_code='event_closed'
         FROM events e, alert_policies p
        WHERE d.event_id=e.id AND d.policy_id=p.id
          AND d.status IN ('pending','sending')
          AND NOT (e.status='active' OR (e.status='acknowledged' AND NOT p.stop_on_ack))`);
  });
}

async function reclama(tenantId) {
  return pg.withTenant(tenantId, async (t) => {
    const d = await t.one(
      `WITH candidata AS (
         SELECT d.id
           FROM notification_deliveries d
           JOIN events e ON e.id=d.event_id
           JOIN alert_policies p ON p.id=d.policy_id
          WHERE d.status='pending' AND d.scheduled_at <= now()
            AND d.attempts < $1
            AND p.enabled AND p.archived_at IS NULL
            AND (e.status='active' OR (e.status='acknowledged' AND NOT p.stop_on_ack))
          ORDER BY d.scheduled_at, d.id
          FOR UPDATE OF d SKIP LOCKED LIMIT 1
       )
       UPDATE notification_deliveries d
          SET status='sending', attempts=d.attempts+1,
              last_attempt_at=now(), updated_at=now(), error_code=NULL, error_detail=NULL
         FROM candidata c WHERE d.id=c.id
       RETURNING d.id, d.event_id, d.channel_kind, d.target_snapshot, d.attempts`,
      [MAX_ATTEMPTS]);
    if (!d) return null;
    return t.one(
      `SELECT d.id, d.event_id, d.channel_kind, d.target_snapshot, d.attempts,
              e.kind AS event_kind, e.severity AS event_severity,
              e.status AS event_status, e.simulated, e.first_seen, e.last_seen,
              e.payload AS event_payload, n.lat, n.lon,
              p.name AS policy_name, n.node_addr, n.name AS node_name,
              nw.slug AS network_slug, si.slug AS site_slug, si.name AS site_name,
              $2::text AS tenant_slug
         FROM notification_deliveries d
         JOIN events e ON e.id=d.event_id
         JOIN alert_policies p ON p.id=d.policy_id
         JOIN nodes n ON n.id=e.node_id
         JOIN networks nw ON nw.id=n.network_id
         LEFT JOIN sites si ON si.id=nw.site_id
        WHERE d.id=$1`, [d.id, null]);
  });
}

async function completa(tenantId, d, resultado, error) {
  const reintenta = !!error && error.retryable !== false && d.attempts < MAX_ATTEMPTS;
  const estado = error ? (reintenta ? 'pending' : 'failed') : 'sent';
  const codigo = error ? String(error.code || 'transport_error').slice(0, 120)
                       : String(resultado.providerCode || 'sent').slice(0, 120);
  const detalle = error ? String(error.message || error).slice(0, 1000)
                        : String(resultado.detail || '').slice(0, 1000);
  const espera = reintenta ? esperaReintento(d.attempts) : 0;
  await pg.withTenant(tenantId, async (t) => {
    // La entrega pudo ser suprimida por un acuse mientras estaba en red.
    // En ese caso no se resucita; el intento se registra igualmente porque
    // el transporte pudo haber llegado a producirse.
    await t.query(
      `UPDATE notification_deliveries
          SET status=$3,
              scheduled_at=CASE WHEN $3='pending' THEN now()+make_interval(secs=>$4)
                                ELSE scheduled_at END,
              sent_at=CASE WHEN $3='sent' THEN now() ELSE sent_at END,
              error_code=CASE WHEN $3='sent' THEN NULL ELSE $5 END,
              error_detail=CASE WHEN $3='sent' THEN NULL ELSE $6 END,
              updated_at=now()
        WHERE id=$1 AND status='sending' AND attempts=$2`,
      [d.id, d.attempts, estado, espera, codigo, detalle || null]);
    await t.query(
      `INSERT INTO notification_attempts
         (tenant_id, delivery_id, attempt, completed_at, result, provider_code, detail)
       VALUES ($1,$2,$3,now(),$4,$5,$6)
       ON CONFLICT (delivery_id, attempt) DO NOTHING`,
      [tenantId, d.id, d.attempts,
       error ? (reintenta ? 'retry' : 'failed') : 'sent', codigo, detalle || null]);
  });
}

async function procesaTenant(tenant) {
  await preparaTenant(tenant.id);
  let procesadas = 0;
  for (; procesadas < BATCH && !parar; procesadas++) {
    const d = await reclama(tenant.id);
    if (!d) break;
    d.tenant_slug = tenant.slug;
    try {
      const resultado = await entregaPorCanal(d, process.env);
      await completa(tenant.id, d, resultado, null);
      console.log('[notify] %s %s -> sent (%s)', tenant.slug, d.id,
                  resultado.providerCode || d.channel_kind);
    } catch (err) {
      await completa(tenant.id, d, null, err);
      console.error('[notify] %s %s -> %s: %s', tenant.slug, d.id,
                    err.retryable === false || d.attempts >= MAX_ATTEMPTS ? 'failed' : 'retry',
                    err.message);
    }
  }
  return procesadas;
}

async function ciclo() {
  const r = await pg.control(
    `SELECT id, slug FROM tenants WHERE status='active' ORDER BY created_at`);
  let total = 0;
  for (const tenant of r.rows) {
    if (parar) break;
    total += await procesaTenant(tenant);
  }
  return total;
}

function espera(ms) { return new Promise((resolve) => setTimeout(resolve, ms)); }

async function main() {
  await pg.checkRole();
  await pg.checkIsolation();
  console.log('[notify] worker activo · lote %d · sondeo %d ms · max %d intentos',
              BATCH, POLL_MS, MAX_ATTEMPTS);
  while (!parar) {
    try {
      const n = await ciclo();
      if (!n) await espera(POLL_MS);
    } catch (err) {
      console.error('[notify] ciclo fallido:', err.message);
      await espera(Math.min(30000, Math.max(POLL_MS, 5000)));
    }
  }
  await pg.close();
}

for (const senal of ['SIGINT', 'SIGTERM']) {
  process.on(senal, () => { parar = true; });
}

if (require.main === module) {
  main().catch(async (err) => {
    console.error('[notify] fatal:', err.stack || err.message);
    try { await pg.close(); } catch { /* nada */ }
    process.exit(1);
  });
}

module.exports = { preparaTenant, reclama, completa, procesaTenant, ciclo };
