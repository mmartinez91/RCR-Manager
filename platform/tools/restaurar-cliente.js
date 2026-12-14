'use strict';
// =====================================================================
// Restaurar UN cliente sin retroceder a los demas.
//
// Por que existe: la copia nocturna (deploy/backup.sh) es un volcado del
// CLUSTER entero y el ensayo (deploy/restore-drill.sh) lo restaura completo en
// una base desechable. Eso sirve para demostrar que la copia es legible, pero
// no resuelve el caso real: un cliente pierde datos y hay que devolverselos
// SIN retroceder a los otros cuatro, que llevan un dia entero operando desde
// que se hizo esa copia. La base compartida con RLS no regala esa operacion:
// hay que hacerla fila a fila y con cuidado.
//
// Como encaja con el procedimiento (deploy/README.md):
//   1. pg_restore del volcado en una base DESECHABLE (no en la viva).
//   2. este script copia las filas de UN cliente de esa base a la viva.
//
// Dos garantias que no dependen de que este script este bien escrito:
//   · La escritura ocurre dentro de UNA transaccion con app.tenant_id fijado,
//     asi que la politica RLS (WITH CHECK) RECHAZA cualquier fila cuyo
//     tenant_id no sea el del cliente restaurado. Un error de programacion
//     aqui no puede contaminar a otro cliente: aborta la transaccion.
//   · Si algo falla a mitad, la transaccion se deshace y el cliente se queda
//     exactamente como estaba.
//
// Uso:
//   node tools/restaurar-cliente.js --desde-bd=<base> --cliente=<slug>
//   node tools/restaurar-cliente.js --desde-bd=<base> --cliente=<slug> --confirmo
//   ... --solo-anadir     (no borra nada: solo reinserta lo que falte)
// =====================================================================
const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '..', '.env') });
const { Client } = require('pg');
const pg = require('../server/pg');

const args = {};
for (const a of process.argv.slice(2)) {
  const m = /^--([^=]+)(?:=(.*))?$/.exec(a);
  if (m) args[m[1]] = m[2] === undefined ? true : m[2];
}

function fin(msg) { console.error('[restaurar] ' + msg); process.exit(2); }

// Tablas de historia: NUNCA se borran, solo se rellena lo que falte.
//
// Un restore no puede llevarse por delante el rastro de auditoria, los
// intentos de aviso, el registro de accesos a la clave custodiada, el log de
// uplinks ni la telemetria posterior a la copia: precisamente cuando se
// restaura es cuando esa evidencia hace falta, porque documenta el incidente
// que ha obligado a restaurar. Aqui se MEZCLA (insertar lo que falte) en vez
// de reemplazar.
const HISTORIA = new Set([
  'audit_log', 'platform_audit', 'notification_attempts', 'network_key_access',
  'uplink_log', 'telemetry_samples',
]);

// Tablas cuyas politicas RLS solo permiten escribir SIN contexto de cliente.
//
// No es un detalle: `tenants_gestion` y `platform_audit_solo_proveedor` exigen
// app_tenant() IS NULL (crear un cliente o escribir la auditoria del proveedor
// es del proveedor, no de dentro de un cliente), y `users_ambito` exige que la
// cuenta YA tenga membresia en el cliente activo, lo que es imposible en el
// mismo instante en que se esta restaurando. Asi que la transaccion trabaja en
// dos fases: primero sin contexto (plano de control) y luego con el contexto
// del cliente fijado (sus datos). Ver migrations/001, politicas al final.
const SIN_CONTEXTO = new Set(['platform_audit']);

// Postgres admite 65535 parametros por sentencia. Se trocea por numero de
// columnas para que una tabla ancha no reviente en el ultimo lote.
const paramsPorLote = (ncols) => Math.max(1, Math.floor(60000 / ncols));

async function versionEsquema(q) {
  const r = await q('SELECT COALESCE(max(version),0)::int AS v FROM schema_migrations');
  return r.rows[0].v;
}

// Orden de dependencias descubierto del CATALOGO, no escrito a mano: una
// lista fija envejeceria en la primera migracion nueva y el fallo seria un
// error de clave ajena a mitad de un restore, que es el peor momento.
async function ordenTablas(q) {
  const tablas = (await q(`
    SELECT c.relname AS t
      FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE n.nspname = 'public' AND c.relkind IN ('r','p')
       AND NOT c.relispartition
       AND EXISTS (SELECT 1 FROM pg_attribute a
                    WHERE a.attrelid = c.oid AND a.attname = 'tenant_id'
                      AND a.attnum > 0 AND NOT a.attisdropped)
     ORDER BY c.relname`)).rows.map((x) => x.t)
    // memberships y platform_audit se restauran en la fase sin contexto.
    .filter((t) => t !== 'memberships' && !SIN_CONTEXTO.has(t));
  const set = new Set(tablas);

  // Aristas solo entre las tablas que vamos a mover. Las que apuntan a
  // tenants y users se resuelven aparte, antes de todo lo demas.
  const aristas = (await q(`
    SELECT DISTINCT src.relname AS hijo, tgt.relname AS padre
      FROM pg_constraint c
      JOIN pg_class src ON src.oid = c.conrelid
      JOIN pg_class tgt ON tgt.oid = c.confrelid
     WHERE c.contype = 'f' AND src.relnamespace = 'public'::regnamespace
       AND NOT src.relispartition AND src.relname <> tgt.relname`)).rows
    .filter((e) => set.has(e.hijo) && set.has(e.padre));

  const pendientes = new Set(tablas);
  const orden = [];
  while (pendientes.size) {
    const listas = [...pendientes].filter((t) =>
      !aristas.some((e) => e.hijo === t && pendientes.has(e.padre)));
    if (!listas.length) {
      // Un ciclo de claves ajenas entre tablas de cliente seria un problema de
      // esquema, no de este script. Se dice cual, en vez de colgarse.
      fin('ciclo de claves ajenas entre: ' + [...pendientes].join(', '));
    }
    for (const t of listas) { orden.push(t); pendientes.delete(t); }
  }
  return orden;
}

// Nombre Y tipo de cada columna: la conversion de vuelta depende del tipo y
// equivocarse no da error, da datos corruptos.
//
//   · jsonb/json: el driver serializa un OBJETO de JavaScript a JSON, pero un
//     ARRAY lo manda como literal de array de Postgres ({a,b}), que no es JSON
//     valido. device_profiles.capabilities es precisamente un array jsonb, asi
//     que hay que serializar a mano.
//   · bytea: llega como Buffer y el driver lo manda bien. Serializarlo a JSON
//     lo convertiria en {"type":"Buffer","data":[...]} y guardaria basura
//     donde estan el sobre cifrado de la clave de malla y el hash del token de
//     ingesta. Es la razon por la que aqui NO se puede usar el atajo de
//     convertir la fila entera a JSON.
//   · text[]/int[]: llegan como array de JavaScript y el driver los manda bien.
async function columnas(q, tabla) {
  const r = await q(
    `SELECT column_name, udt_name FROM information_schema.columns
      WHERE table_schema='public' AND table_name=$1
      ORDER BY ordinal_position`, [tabla]);
  return r.rows.map((x) => ({ nombre: x.column_name, tipo: x.udt_name }));
}

function valorPara(col, v) {
  if (v === null || v === undefined) return null;
  if (col.tipo === 'jsonb' || col.tipo === 'json') return JSON.stringify(v);
  return v;
}

function inserta(cliente, tabla, cols, filas, conflicto) {
  const lote = paramsPorLote(cols.length);
  const lista = cols.map((c) => '"' + c.nombre + '"').join(',');
  const tareas = [];
  for (let i = 0; i < filas.length; i += lote) {
    const trozo = filas.slice(i, i + lote);
    const valores = [];
    const params = [];
    for (const f of trozo) {
      const marcas = cols.map((c) => {
        params.push(valorPara(c, f[c.nombre]));
        return '$' + params.length;
      });
      valores.push('(' + marcas.join(',') + ')');
    }
    tareas.push(cliente.query(
      `INSERT INTO "${tabla}" (${lista}) VALUES ${valores.join(',')}` +
      (conflicto ? ' ON CONFLICT DO NOTHING' : ''), params));
  }
  return tareas.reduce((p, t) => p.then(() => t), Promise.resolve());
}

(async () => {
  const baseOrigen = args['desde-bd'];
  const slug = args.cliente;
  if (!baseOrigen || typeof baseOrigen !== 'string') {
    fin('falta --desde-bd=<base restaurada del volcado>');
  }
  if (!slug || typeof slug !== 'string') fin('falta --cliente=<slug>');
  if (!/^[a-z0-9_]+$/i.test(baseOrigen)) fin('nombre de base invalido: ' + baseOrigen);
  const soloAnadir = !!args['solo-anadir'];

  const adminUrl = process.env.DATABASE_ADMIN_URL;
  if (!adminUrl) fin('falta DATABASE_ADMIN_URL en platform/.env (rol dueno)');
  // La base desechable se restaura con --no-owner --no-privileges, asi que el
  // rol de aplicacion no tiene ni un SELECT ahi: la lectura va con el rol
  // dueno. Es de solo lectura y sobre una copia, no sobre produccion.
  const urlOrigen = new URL(adminUrl);
  urlOrigen.pathname = '/' + baseOrigen;
  const origen = new Client({ connectionString: urlOrigen.toString() });

  try {
    await origen.connect();
  } catch (e) {
    fin(`no se puede leer la base "${baseOrigen}": ${e.message}`);
  }
  const qo = (sql, params) => origen.query(sql, params);

  try {
    // ---------------------------------------------------------------
    // 1. El esquema de la copia tiene que ser el mismo que el vivo.
    //
    // Restaurar filas de un esquema viejo no recupera datos: los corrompe en
    // silencio (columnas que ya no existen, restricciones nuevas que esas
    // filas no cumplen). Es la comprobacion mas importante del script.
    // ---------------------------------------------------------------
    const vOrigen = await versionEsquema(qo);
    const vVivo = await versionEsquema((sql, p) => pg.control(sql, p));
    if (vOrigen !== vVivo) {
      fin(`la copia esta en el esquema ${vOrigen} y la base viva en el ${vVivo}. ` +
          'Restaurar entre esquemas distintos corrompe datos: migra la copia ' +
          'a la version viva antes de continuar.');
    }

    const tOrigen = (await qo('SELECT * FROM tenants WHERE slug=$1', [slug])).rows[0];
    if (!tOrigen) {
      fin(`el cliente "${slug}" no esta en la copia. Clientes en la copia: ` +
          (await qo('SELECT slug FROM tenants ORDER BY slug')).rows
            .map((x) => x.slug).join(', '));
    }
    const tVivo = (await pg.control('SELECT id, slug FROM tenants WHERE slug=$1', [slug])).rows[0];
    if (tVivo && tVivo.id !== tOrigen.id) {
      fin(`el cliente "${slug}" existe en la base viva con OTRO identificador ` +
          `(${tVivo.id} vs ${tOrigen.id}). Son dos clientes distintos con el mismo ` +
          'slug: renombra uno antes de restaurar.');
    }

    const orden = await ordenTablas(qo);
    const cols = {};
    for (const t of orden) cols[t] = await columnas(qo, t);

    // ---------------------------------------------------------------
    // 2. Plan: exactamente que se va a escribir y que se va a borrar.
    // ---------------------------------------------------------------
    const usuarios = (await qo(
      `SELECT u.* FROM users u JOIN memberships m ON m.user_id = u.id
        WHERE m.tenant_id = $1`, [tOrigen.id])).rows;
    const membresias = (await qo(
      'SELECT * FROM memberships WHERE tenant_id=$1', [tOrigen.id])).rows;

    console.log('\n[restaurar] cliente ......: %s (%s)', tOrigen.name, slug);
    console.log('[restaurar] copia leida de: %s (esquema %d)', baseOrigen, vOrigen);
    console.log('[restaurar] en la base viva: %s', tVivo ? 'ya existe' : 'NO existe, se creara');
    console.log('[restaurar] modo ..........: %s',
      soloAnadir ? 'SOLO ANADIR (no se borra nada)' : 'REEMPLAZAR el estado del cliente');
    console.log('\n  %-26s %8s %8s  %s', 'tabla', 'copia', 'viva', 'accion');

    // OJO: las filas vivas se cuentan DENTRO del contexto del cliente. Con
    // pg.control (sin contexto) la politica RLS las esconde y el plan diria
    // "0 filas vivas" para un cliente lleno de datos, o sea que el operador
    // aprobaria un borrado creyendo que no borra nada.
    const cuentaViva = async (t) => (tVivo
      ? Number((await pg.withTenant(tOrigen.id, (c) => c.one(
          `SELECT count(*)::int AS n FROM "${t}" WHERE tenant_id=$1`, [tOrigen.id]),
          { readOnly: true })).n)
      : 0);

    const plan = [];
    for (const t of orden) {
      const nOrigen = Number((await qo(
        `SELECT count(*)::int AS n FROM "${t}" WHERE tenant_id=$1`, [tOrigen.id])).rows[0].n);
      const nVivo = await cuentaViva(t);
      const historia = HISTORIA.has(t);
      const borra = !soloAnadir && !historia && nVivo > 0;
      if (nOrigen === 0 && nVivo === 0) continue;
      plan.push({ tabla: t, nOrigen, nVivo, borra, historia });
      console.log('  %-26s %8d %8d  %s', t, nOrigen, nVivo,
        borra ? `BORRA ${nVivo} e inserta ${nOrigen}`
              : historia ? `historia: anade lo que falte (${nOrigen})`
                         : `inserta lo que falte (${nOrigen})`);
    }
    console.log('\n  %-26s %8d %8d  %s', 'users (cuentas)', usuarios.length, 0,
      'anade las que falten, sin tocar contrasenas actuales');
    console.log('  %-26s %8d %8d  %s', 'memberships', membresias.length, 0,
      'anade las que falten');

    const aBorrar = plan.filter((x) => x.borra).reduce((a, x) => a + x.nVivo, 0);
    console.log('\n[restaurar] se BORRARAN %d filas del cliente %s y se insertaran %d.',
      aBorrar, slug, plan.reduce((a, x) => a + x.nOrigen, 0));
    console.log('[restaurar] ningun otro cliente se toca: la politica RLS rechaza');
    console.log('[restaurar] cualquier fila que no sea de %s.', slug);

    if (!args.confirmo) {
      console.log('\n[restaurar] ENSAYO. No se ha escrito nada.');
      console.log('[restaurar] Vuelve a ejecutarlo con --confirmo para aplicarlo.\n');
      return;
    }

    // ---------------------------------------------------------------
    // 3. Una sola transaccion.
    //
    // controlTx da la transaccion sobre el rol de APLICACION (no el dueno) y
    // dentro se fija app.tenant_id: a partir de ahi RLS vigila cada INSERT.
    // Es lo que convierte "confio en que el script filtre bien" en "el motor
    // no me deja escribir en otro cliente".
    // ---------------------------------------------------------------
    const escritas = await pg.controlTx(async (c) => {
      const contexto = (v) => c.query('SELECT set_config($1,$2,true)', ['app.tenant_id', v]);

      // --- FASE 1: plano de control, SIN contexto de cliente -----------
      // Las politicas de tenants, users y platform_audit exigen
      // app_tenant() IS NULL. Con el contexto puesto, estos INSERT fallarian.
      await contexto('');

      // 1a. El cliente. Tiene que existir antes que sus datos (clave ajena).
      const colsTenant = await columnas(qo, 'tenants');
      const lista = colsTenant.map((x) => '"' + x.nombre + '"').join(',');
      const marcas = colsTenant.map((_, i) => '$' + (i + 1)).join(',');
      const actualiza = colsTenant.filter((x) => x.nombre !== 'id')
        .map((x) => `"${x.nombre}"=EXCLUDED."${x.nombre}"`).join(',');
      await c.query(
        `INSERT INTO tenants (${lista}) VALUES (${marcas})
         ON CONFLICT (id) DO UPDATE SET ${actualiza}`,
        colsTenant.map((x) => valorPara(x, tOrigen[x.nombre])));

      // 1b. Cuentas y membresias. Las cuentas se anaden solo si FALTAN: una
      // persona puede pertenecer a varios clientes y su contrasena actual es
      // mas nueva que la de la copia. Restaurar un cliente no puede devolver
      // a nadie una contrasena vieja ni resucitar una cuenta desactivada.
      if (usuarios.length) {
        await inserta(c, 'users', await columnas(qo, 'users'), usuarios, true);
      }
      if (membresias.length) {
        await inserta(c, 'memberships', await columnas(qo, 'memberships'), membresias, true);
      }

      // 1c. Auditoria del proveedor sobre este cliente: historia, se anade.
      let filas = 0;
      for (const t of SIN_CONTEXTO) {
        const datos = (await qo(
          `SELECT * FROM "${t}" WHERE tenant_id=$1`, [tOrigen.id])).rows;
        if (!datos.length) continue;
        await inserta(c, t, await columnas(qo, t), datos, true);
        filas += datos.length;
      }

      // --- FASE 2: datos del cliente, CON su contexto ------------------
      // A partir de aqui RLS vigila cada fila: un tenant_id que no sea el de
      // este cliente hace saltar el WITH CHECK y aborta la transaccion.
      await contexto(tOrigen.id);

      // 2a. Borrado en orden INVERSO al de dependencias (los hijos primero).
      for (const x of [...plan].reverse()) {
        if (!x.borra) continue;
        await c.query(`DELETE FROM "${x.tabla}" WHERE tenant_id=$1`, [tOrigen.id]);
      }

      // 2b. Insercion en orden de dependencias (los padres primero).
      for (const x of plan) {
        if (!x.nOrigen) continue;
        const datos = (await qo(
          `SELECT * FROM "${x.tabla}" WHERE tenant_id=$1`, [tOrigen.id])).rows;
        await inserta(c, x.tabla, cols[x.tabla], datos, soloAnadir || x.historia);
        filas += datos.length;
      }
      return filas;
    });

    console.log('\n[restaurar] hecho: %d filas escritas para %s.', escritas, slug);
    console.log('[restaurar] Comprueba el cliente en el panel antes de dar por buena');
    console.log('[restaurar] la restauracion, y deja constancia de la fecha de la copia.\n');
  } finally {
    await origen.end().catch(() => {});
    await pg.close().catch(() => {});
  }
})().catch((e) => {
  console.error('\n[restaurar] ABORTADO sin escribir nada a medias: %s', e.message);
  console.error(e.stack);
  process.exit(1);
});
