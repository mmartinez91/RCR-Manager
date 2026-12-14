'use strict';
// =====================================================================
// Capa de datos PostgreSQL para la plataforma multi-tenant.
//
// El aislamiento entre clientes NO depende de que nadie se olvide de un
// WHERE. Depende de PostgreSQL:
//
//   1. Todas las tablas de datos de cliente llevan tenant_id y tienen
//      ROW LEVEL SECURITY con una politica
//         USING (tenant_id = current_setting('app.tenant_id', true)::uuid)
//   2. El servidor NO se conecta como dueno de la base. Se conecta con el
//      rol de aplicacion (rcr_app), que no es superusuario y por
//      tanto NO puede saltarse RLS. El dueno se usa solo para migrar.
//   3. Cada peticion abre una transaccion y fija app.tenant_id en ella.
//      Sin contexto de tenant, current_setting(...,true) devuelve NULL,
//      la politica no encaja y la consulta devuelve CERO filas.
//
// O sea que el modo de fallo por defecto es "no veo nada", no "veo lo de
// otro cliente". Una consulta a la que se le olvide el filtro devuelve
// vacio en lugar de filtrar datos de infraestructura de un tercero.
//
// Las tablas del plano de control (tenants, users, memberships,
// ingest_credentials) NO llevan RLS: son las que hay que consultar ANTES
// de saber de que tenant hablamos. Se acceden con control() / controlTx(),
// que dejan constancia en el nombre de que se sale del aislamiento.
// =====================================================================
const { Pool } = require('pg');

const URL = process.env.DATABASE_URL;
if (!URL) {
  console.error('[fatal] DATABASE_URL no configurado.');
  console.error('[fatal] Ver platform/.env.example (seccion PostgreSQL).');
  process.exit(1);
}

// El servidor no debe arrancar nunca con el rol dueno de la base: ese rol
// se salta RLS y convierte el aislamiento en decoracion. Es un fallo
// silencioso y catastrofico, asi que se comprueba al arrancar (checkRole).
const ADMIN_URL = process.env.DATABASE_ADMIN_URL || null;

const pool = new Pool({
  connectionString: URL,
  max: Number(process.env.PGPOOL_MAX || 10),
  application_name: 'rcr-platform',
  // Una consulta de panel que tarde mas de 15 s esta rota. Sin este techo,
  // un bloqueo deja clientes del pool colgados y detras de ellos la
  // ingesta de alarmas.
  statement_timeout: Number(process.env.PG_STATEMENT_TIMEOUT_MS || 15000),
  idle_in_transaction_session_timeout: 30000,
  connectionTimeoutMillis: 5000,
});

// Un error de un cliente ocioso del pool no debe tumbar el proceso.
pool.on('error', (err) => {
  console.error('[pg] error en cliente ocioso:', err.message);
});

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// ---------------------------------------------------------------------
// Plano de control: sin contexto de tenant. Se usa para resolver quien
// eres (login, credencial de ingesta) y para la vista del proveedor.
// El nombre es deliberadamente incomodo: cada llamada a control() es un
// sitio donde el aislamiento no aplica y hay que mirarlo dos veces.
// ---------------------------------------------------------------------
async function control(sql, params) {
  return pool.query(sql, params);
}

async function controlTx(fn) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const out = await fn(client);
    await client.query('COMMIT');
    return out;
  } catch (err) {
    try { await client.query('ROLLBACK'); } catch { /* la conexion ya no vale */ }
    throw err;
  } finally {
    client.release();
  }
}

// ---------------------------------------------------------------------
// Plano de tenant: TODO el acceso a datos de cliente pasa por aqui.
//
//   const filas = await withTenant(tenantId, async (t) => {
//     const r = await t.query('SELECT * FROM nodes ORDER BY node_addr');
//     return r.rows;                       // <- sin WHERE tenant_id: RLS lo pone
//   });
//
// readOnly marca la transaccion como READ ONLY en el propio Postgres. No
// es cosmetico: una ruta GET que por un error intente escribir falla en el
// motor, no en la revision de codigo.
// ---------------------------------------------------------------------
async function withTenant(tenantId, fn, { readOnly = false } = {}) {
  if (typeof tenantId !== 'string' || !UUID_RE.test(tenantId)) {
    // Sin esto, un tenantId undefined acabaria en set_config como cadena
    // vacia y la politica RLS lo trataria como "sin contexto": cero filas
    // en lugar de un error. Un bug de scoping debe verse, no devolver vacio.
    throw new Error('withTenant: tenantId no es un UUID valido');
  }
  const client = await pool.connect();
  try {
    await client.query(readOnly ? 'BEGIN READ ONLY' : 'BEGIN');
    // set_config con el tercer argumento en true = ambito de transaccion:
    // se deshace al terminar, asi que el cliente vuelve al pool SIN
    // contexto de tenant. Un SET normal se quedaria pegado a la conexion y
    // la siguiente peticion, de otro cliente, heredaria el tenant anterior.
    await client.query('SELECT set_config($1, $2, true)', ['app.tenant_id', tenantId]);
    const out = await fn(wrap(client, tenantId));
    await client.query('COMMIT');
    return out;
  } catch (err) {
    try { await client.query('ROLLBACK'); } catch { /* la conexion ya no vale */ }
    throw err;
  } finally {
    client.release();
  }
}

// Envoltura fina del cliente. Expone query() y el tenantId activo, y nada
// mas: no se devuelve el cliente crudo para que no se pueda hacer un
// RESET ni un SET SESSION que rompa el aislamiento desde una ruta.
function wrap(client, tenantId) {
  return {
    tenantId,
    query: (sql, params) => client.query(sql, params),
    // Azucar para el caso mayoritario: una fila o null.
    one: async (sql, params) => (await client.query(sql, params)).rows[0] || null,
    all: async (sql, params) => (await client.query(sql, params)).rows,
  };
}

// ---------------------------------------------------------------------
// Comprobacion de arranque. Tres cosas, y las tres son fallos que de otro
// modo no se ven hasta que ya hay datos de dos clientes mezclados.
// ---------------------------------------------------------------------
async function checkRole() {
  const r = await pool.query(
    `SELECT current_user AS usuario,
            current_database() AS bd,
            (SELECT rolsuper    FROM pg_roles WHERE rolname = current_user) AS es_superusuario,
            (SELECT rolbypassrls FROM pg_roles WHERE rolname = current_user) AS salta_rls,
            version() AS version`
  );
  const i = r.rows[0];
  if (i.es_superusuario || i.salta_rls) {
    console.error('[fatal] El servidor esta conectado como "%s", que %s.', i.usuario,
      i.es_superusuario ? 'es SUPERUSUARIO' : 'tiene BYPASSRLS');
    console.error('[fatal] Ese rol se salta Row Level Security: el aislamiento entre');
    console.error('[fatal] clientes no existiria y no habria ningun sintoma visible.');
    console.error('[fatal] Usa el rol de aplicacion en DATABASE_URL y reserva el rol');
    console.error('[fatal] dueno para DATABASE_ADMIN_URL (migraciones).');
    console.error('[fatal] Crealo con: node tools/pg-bootstrap.js');
    process.exit(1);
  }
  console.log('[pg] %s como %s (%s)', i.bd, i.usuario,
              String(i.version).split(' ').slice(0, 2).join(' '));
  return i;
}

// Tablas del plano de tenant: TODAS deben tener RLS activo y al menos una
// politica. La lista esta aqui a mano, y a proposito: una tabla nueva que
// alguien anada en una migracion futura sin politica no debe pasar
// desapercibida, tiene que romper el arranque hasta que se decida su ambito.
const TABLAS_TENANT = [
  'sites', 'networks', 'nodes', 'node_state', 'telemetry_samples',
  'events', 'fire_estimates', 'cameras', 'uplink_log', 'audit_log', 'usage_daily',
  'provision_packages', 'network_key_escrow', 'network_key_access',
  'notification_channels', 'alert_policies', 'alert_policy_steps',
  'notification_deliveries', 'notification_attempts',
];

// Prueba viva del aislamiento. Tres comprobaciones, y ninguna es decorativa:
// un fallo en cualquiera de ellas significa que el aislamiento entre clientes
// no existe y que NO habria ningun sintoma visible.
async function checkIsolation() {
  // 1. ¿Existe ya el esquema? Si no, no hay nada que comprobar todavia.
  try {
    await pool.query('SELECT 1 FROM nodes LIMIT 0');
  } catch (err) {
    if (err.code === '42P01') return;   // falta migrar
    throw err;
  }

  // 2. Toda tabla de datos de cliente con RLS activo y con politica.
  //
  // Se pregunta al CATALOGO por TODA tabla que tenga una columna tenant_id,
  // no solo por la lista de arriba. Es deliberado: una tabla nueva que
  // alguien anada en una migracion futura sin politica tiene que romper el
  // arranque, no pasar desapercibida por no estar en una lista que hay que
  // acordarse de actualizar. La lista se conserva para exigir que las
  // conocidas EXISTAN.
  //
  // Y se incluyen las PARTICIONES ('p' es la parent, 'r' las hojas): una
  // particion NO hereda la RLS del padre, y consultada por su nombre manda
  // la suya. Sondear solo el padre dejo pasar exactamente ese fallo en
  // telemetry_samples (ver migrations/006).
  const cat = await pool.query(
    `SELECT c.relname,
            c.relkind,
            c.relrowsecurity      AS rls,
            c.relforcerowsecurity AS force,
            (SELECT count(*) FROM pg_policy p WHERE p.polrelid = c.oid)::int AS politicas
       FROM pg_class c
      WHERE c.relnamespace = 'public'::regnamespace
        AND c.relkind IN ('r', 'p')
        AND EXISTS (SELECT 1 FROM pg_attribute a
                     WHERE a.attrelid = c.oid AND a.attname = 'tenant_id'
                       AND a.attnum > 0 AND NOT a.attisdropped)`
  );
  const porNombre = new Map(cat.rows.map((r) => [r.relname, r]));
  const problemas = [];
  for (const t of TABLAS_TENANT) {
    if (!porNombre.has(t)) problemas.push(`${t}: no existe o no tiene tenant_id`);
  }

  // Las particiones cuentan como tabla de tenant: heredan el requisito de su
  // padre, no su RLS (ver migrations/006).
  const hojas = await pool.query(
    `SELECT c.relname, padre.relname AS padre
       FROM pg_class c
       JOIN pg_inherits i ON i.inhrelid = c.oid
       JOIN pg_class padre ON padre.oid = i.inhparent
      WHERE padre.relname = ANY($1::text[])`, [TABLAS_TENANT]);
  const exigenForce = new Set([...TABLAS_TENANT, ...hojas.rows.map((h) => h.relname)]);

  for (const f of cat.rows) {
    // REGLA 1, sin excepciones: toda tabla con tenant_id tiene RLS y politica.
    // Es la que caza una tabla nueva que alguien anada sin protegerla.
    if (!f.rls) {
      problemas.push(`${f.relname}: tiene tenant_id y NO tiene Row Level Security`);
      continue;
    }
    if (!f.politicas) {
      problemas.push(`${f.relname}: RLS activo pero SIN ninguna politica`);
    }
    // REGLA 2: FORCE solo se exige al plano de TENANT y a sus particiones.
    //
    // El plano de control (tenants, users, memberships, ingest_credentials,
    // platform_audit, device_profiles) lo lleva desactivado a proposito: las
    // migraciones corren como DUENO e insertan ahi el catalogo global de
    // perfiles con tenant_id NULL, y con FORCE la politica de escritura lo
    // rechazaria. Su proteccion es la politica "con contexto solo lo tuyo,
    // sin contexto todo", que es lo que hace posible resolver un login por
    // correo antes de saber de que cliente hablamos.
    if (exigenForce.has(f.relname) && !f.force) {
      problemas.push(`${f.relname}: es tabla de cliente y le falta FORCE ROW LEVEL SECURITY`);
    }
  }
  if (problemas.length) {
    console.error('[fatal] El aislamiento entre clientes NO esta completo:');
    for (const p of problemas) console.error('[fatal]   · %s', p);
    console.error('[fatal] Arrancar asi seria mentir sobre el aislamiento. Revisa las');
    console.error('[fatal] migraciones: toda tabla de datos de cliente necesita RLS,');
    console.error('[fatal] FORCE y su politica por tenant_id.');
    process.exit(1);
  }

  // 3. Y la prueba empirica: sin contexto de tenant, cero filas. Es la que
  //    detecta que el rol pueda saltarse las politicas por cualquier via que
  //    las dos comprobaciones anteriores no hayan previsto.
  const r = await pool.query(
    `SELECT (SELECT count(*) FROM nodes)  AS nodos,
            (SELECT count(*) FROM events) AS eventos`);
  if (Number(r.rows[0].nodos) !== 0 || Number(r.rows[0].eventos) !== 0) {
    console.error('[fatal] Sin contexto de tenant se ven %s nodos y %s eventos.',
                  r.rows[0].nodos, r.rows[0].eventos);
    console.error('[fatal] Row Level Security no esta protegiendo las tablas de cliente.');
    process.exit(1);
  }
  // 4. Y la prueba empirica sobre una PARTICION, no solo sobre el padre:
  //    es el camino por el que se colo la fuga que arreglo la migracion 006.
  const hoja = await pool.query(
    `SELECT c.relname FROM pg_class c
      JOIN pg_inherits i ON i.inhrelid = c.oid
      JOIN pg_class padre ON padre.oid = i.inhparent
     WHERE padre.relname = 'telemetry_samples' LIMIT 1`);
  if (hoja.rowCount) {
    const nombre = hoja.rows[0].relname;
    const f = await pool.query(`SELECT count(*)::int AS n FROM ${nombre}`);
    if (f.rows[0].n !== 0) {
      console.error('[fatal] la particion %s devuelve %d filas sin contexto de tenant.',
                    nombre, f.rows[0].n);
      console.error('[fatal] Una particion no hereda la RLS del padre: ver migrations/006.');
      process.exit(1);
    }
  }

  console.log('[pg] aislamiento verificado: %d tablas con tenant_id (%d de cliente, ' +
              'particiones incluidas) y 0 filas sin contexto',
              cat.rowCount, exigenForce.size);
}

// Sonda de salud. Vive aqui, y no en el servidor, para que ninguna ruta
// necesite llamar a control() por su cuenta: cuantas menos llamadas fuera del
// aislamiento haya en el fichero de rutas, mas util es el portero de
// tools/test-frontera.js.
async function ping() {
  await pool.query('SELECT 1');
  return true;
}

// Version de esquema que tiene la BASE. La que trae el CODIGO la da
// server/esquema.js; compararlas es lo que hace el arranque fallo-cerrado.
// Devuelve null si no hay tabla de migraciones (base sin esquema).
async function versionEsquema() {
  const existe = await pool.query(
    `SELECT count(*)::int AS n FROM information_schema.tables
      WHERE table_schema = 'public' AND table_name = 'schema_migrations'`);
  if (!existe.rows[0].n) return null;
  const r = await pool.query('SELECT COALESCE(max(version), 0) AS v FROM schema_migrations');
  return Number(r.rows[0].v);
}

async function close() {
  await pool.end();
}

module.exports = { pool, control, controlTx, withTenant, checkRole, checkIsolation,
                   ping, versionEsquema, close, ADMIN_URL, UUID_RE, TABLAS_TENANT };
