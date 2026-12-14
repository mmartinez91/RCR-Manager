'use strict';
// =====================================================================
// Mantenimiento del almacen: particiones de telemetria y retencion.
//
// Pensado para correr una vez al dia (cron / tarea programada). Sin esto,
// la promesa de "retencion = DROP de particion" es una intencion escrita en
// un comentario, que es como no tenerla.
//
//   node tools/retencion.js               informa, NO borra nada
//   node tools/retencion.js --aplica      crea particiones y borra lo caducado
//   node tools/retencion.js --meses=18    cuantos meses de telemetria guardar
//
// Dos horizontes distintos a proposito:
//
//   · TELEMETRIA (telemetry_samples): particionada por mes. Se crean las
//     particiones de los proximos meses y se sueltan las mas antiguas fuera
//     del horizonte. Un DROP de particion es instantaneo.
//
//   · LOG DE RADIO (uplink_log): NO esta particionada, y es deliberado (ver
//     migrations/001): es el camino critico de una alarma y un mes sin
//     particion creada haria fallar el INSERT. Se limpia con DELETE acotado,
//     que a este volumen cuesta milisegundos.
//
// El horizonte por cliente puede acortarse con tenants.settings.retention_days;
// nunca alargarse por encima del global, porque las particiones son comunes.
// =====================================================================
const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '..', '.env') });
const { Client } = require('pg');

const args = {};
for (const a of process.argv.slice(2)) {
  const m = /^--([a-zA-Z][\w-]*)(?:=(.*))?$/.exec(a);
  if (m) args[m[1]] = m[2] === undefined ? true : m[2];
}
const APLICA = !!args.aplica;
const MESES_TELEMETRIA = Number(args.meses || process.env.RETENCION_MESES || 18);
const MESES_ADELANTO = Number(args.adelanto || 6);
const DIAS_UPLINK = Number(args['dias-uplink'] || process.env.RETENCION_UPLINK_DIAS || 90);

// Se usa el rol DUENO: crear y soltar particiones es DDL, y el rol de
// aplicacion no puede (ni debe) alterar el esquema.
const ADMIN = process.env.DATABASE_ADMIN_URL;
if (!ADMIN) {
  console.error('[retencion] falta DATABASE_ADMIN_URL en platform/.env');
  console.error('[retencion] Crear y soltar particiones es DDL: hace falta el rol dueno.');
  process.exit(1);
}

(async () => {
  const c = new Client({ connectionString: ADMIN, application_name: 'rcr-retencion' });
  await c.connect();

  console.log('\n[retencion] %s · telemetria %d meses · uplink_log %d dias',
              APLICA ? 'APLICANDO' : 'solo informe (usa --aplica para actuar)',
              MESES_TELEMETRIA, DIAS_UPLINK);

  // --- 1. particiones por delante -------------------------------------
  if (APLICA) {
    const r = await c.query(
      `SELECT crear_particiones_mes('telemetry_samples', current_date::date, $1) AS n`,
      [MESES_ADELANTO]);
    console.log('[retencion] particiones creadas por delante: %d', r.rows[0].n);
  } else {
    const faltan = [];
    for (let i = 0; i < MESES_ADELANTO; i++) {
      const d = new Date();
      d.setUTCDate(1);
      d.setUTCMonth(d.getUTCMonth() + i);
      const nombre = `telemetry_samples_${d.getUTCFullYear()}${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
      const hay = await c.query('SELECT 1 FROM pg_class WHERE relname = $1', [nombre]);
      if (!hay.rowCount) faltan.push(nombre);
    }
    console.log('[retencion] particiones que faltarian por delante: %d %s',
                faltan.length, faltan.length ? '(' + faltan.join(', ') + ')' : '');
  }

  // --- 2. el cajon de sastre no deberia tener nada --------------------
  // Si tiene filas, es que se paso un mes sin particion. No se pierde nada,
  // pero deja de poder adjuntarse la particion de ese mes, asi que hay que
  // saberlo en vez de descubrirlo el dia que falle un ALTER TABLE.
  const cajon = await c.query(
    `SELECT count(*)::bigint AS n, min(ts) AS desde, max(ts) AS hasta
       FROM telemetry_samples_default`);
  if (Number(cajon.rows[0].n) > 0) {
    console.warn('[retencion] AVISO: la particion por defecto tiene %s filas (%s → %s).',
                 cajon.rows[0].n, cajon.rows[0].desde, cajon.rows[0].hasta);
    console.warn('[retencion] Significa que se paso un mes sin crear su particion. No se');
    console.warn('[retencion] ha perdido nada, pero hay que mover esas filas a mano antes');
    console.warn('[retencion] de poder adjuntar la particion de ese mes.');
  } else {
    console.log('[retencion] particion por defecto vacia (correcto)');
  }

  // --- 3. soltar particiones fuera del horizonte ----------------------
  const viejas = await c.query(
    `SELECT c.relname,
            pg_get_expr(c.relpartbound, c.oid) AS rango,
            pg_total_relation_size(c.oid) AS bytes
       FROM pg_class c
       JOIN pg_inherits i ON i.inhrelid = c.oid
       JOIN pg_class p ON p.oid = i.inhparent
      WHERE p.relname = 'telemetry_samples'
        AND c.relname ~ '_[0-9]{6}$'
        AND to_date(right(c.relname, 6), 'YYYYMM') < (current_date - ($1 || ' months')::interval)
      ORDER BY c.relname`,
    [String(MESES_TELEMETRIA)]);

  if (!viejas.rowCount) {
    console.log('[retencion] no hay particiones de telemetria fuera del horizonte');
  }
  for (const v of viejas.rows) {
    const mb = (Number(v.bytes) / 1048576).toFixed(1);
    if (APLICA) {
      await c.query(`DROP TABLE ${v.relname}`);
      console.log('[retencion] soltada %s (%s MB)', v.relname, mb);
    } else {
      console.log('[retencion] se soltaria %s (%s MB) %s', v.relname, mb, v.rango);
    }
  }

  // --- 4. log de radio: DELETE acotado --------------------------------
  // Se hace por lotes para no coger un bloqueo largo sobre la tabla en la
  // que se escribe cada alarma.
  const cuantos = await c.query(
    `SELECT count(*)::bigint AS n FROM uplink_log
      WHERE received_at < now() - ($1 || ' days')::interval`, [String(DIAS_UPLINK)]);
  console.log('[retencion] uplink_log con mas de %d dias: %s filas',
              DIAS_UPLINK, cuantos.rows[0].n);
  if (APLICA && Number(cuantos.rows[0].n) > 0) {
    let total = 0;
    for (;;) {
      const r = await c.query(
        `DELETE FROM uplink_log WHERE id IN (
           SELECT id FROM uplink_log
            WHERE received_at < now() - ($1 || ' days')::interval
            LIMIT 5000)`, [String(DIAS_UPLINK)]);
      total += r.rowCount;
      if (r.rowCount < 5000) break;
    }
    console.log('[retencion] borradas %d filas de uplink_log', total);
  }

  // --- 5. retencion mas corta pedida por un cliente -------------------
  const cortos = await c.query(
    `SELECT id, slug, (settings->>'retention_days')::int AS dias
       FROM tenants
      WHERE (settings->>'retention_days') IS NOT NULL`);
  for (const t of cortos.rows) {
    if (!t.dias || t.dias <= 0) continue;
    const n = await c.query(
      `SELECT count(*)::bigint AS n FROM telemetry_samples
        WHERE tenant_id = $1 AND ts < now() - ($2 || ' days')::interval`,
      [t.id, String(t.dias)]);
    console.log('[retencion] %s pide %d dias: %s muestras por encima',
                t.slug, t.dias, n.rows[0].n);
    if (APLICA && Number(n.rows[0].n) > 0) {
      const r = await c.query(
        `DELETE FROM telemetry_samples
          WHERE tenant_id = $1 AND ts < now() - ($2 || ' days')::interval`,
        [t.id, String(t.dias)]);
      console.log('[retencion]   borradas %d muestras de %s', r.rowCount, t.slug);
    }
  }

  // --- 6. tamano actual, para saber si esto sirve de algo --------------
  const tam = await c.query(
    `SELECT relname, pg_size_pretty(pg_total_relation_size(oid)) AS tam
       FROM pg_class
      WHERE relnamespace = 'public'::regnamespace AND relkind IN ('r','p')
        AND relname IN ('telemetry_samples','uplink_log','events','node_state')
      ORDER BY pg_total_relation_size(oid) DESC`);
  console.log('[retencion] tamanos:');
  for (const r of tam.rows) console.log('[retencion]   %s  %s', r.relname.padEnd(20), r.tam);

  console.log('');
  await c.end();
})().catch((err) => {
  console.error('[retencion] error:', err.message);
  process.exit(1);
});
