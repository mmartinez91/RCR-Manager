'use strict';
// =====================================================================
// Migraciones de esquema con version.
//
// Sustituye al ensureColumn() de la epoca SQLite, que anyadia columnas
// sueltas al arrancar sin dejar constancia de en que version estaba la
// base. Eso funciono mientras hubo una sola instalacion; con clientes de
// pago hay que poder responder "que esquema tiene esta base" sin mirarla
// tabla por tabla.
//
//   node server/migrate.js           aplica lo que falte
//   node server/migrate.js --status  dice en que version esta y que falta
//
// Reglas:
//   - Los ficheros de migrations/ son inmutables una vez aplicados. Se
//     comprueba el hash: si uno cambia despues de aplicado, se aborta.
//     Editar una migracion ya aplicada hace que dos bases con el mismo
//     numero de version tengan esquemas distintos, y eso es indetectable
//     mas adelante.
//   - Cada migracion va en UNA transaccion. Si falla a medias, no queda
//     media migracion aplicada.
//   - Se usa el rol DUENO (DATABASE_ADMIN_URL): el rol de aplicacion no
//     puede crear ni alterar tablas, y es a proposito.
//   - Cerrojo de aviso (advisory lock): dos procesos migrando a la vez
//     sobre la misma base es una forma barata de corromper el esquema.
// =====================================================================
const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '..', '.env') });
const { Client } = require('pg');
const { ficheros } = require('./esquema');

const LOCK_KEY = 0x7263726d;   // 'rcrm'

const ADMIN = process.env.DATABASE_ADMIN_URL;
if (!ADMIN) {
  console.error('[migrate] falta DATABASE_ADMIN_URL en platform/.env');
  console.error('[migrate] Es la cadena del rol DUENO de la base. El rol de');
  console.error('[migrate] aplicacion (DATABASE_URL) no puede alterar el esquema.');
  process.exit(1);
}

async function tablaControl(client) {
  await client.query(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      version     integer      PRIMARY KEY,
      nombre      text         NOT NULL,
      hash        text         NOT NULL,
      aplicada_en timestamptz  NOT NULL DEFAULT now(),
      ms          integer
    )`);
}

async function main() {
  const soloEstado = process.argv.includes('--status');
  const client = new Client({ connectionString: ADMIN, application_name: 'rcr-migrate' });
  await client.connect();

  const quien = await client.query('SELECT current_database() AS bd, current_user AS u');
  console.log('[migrate] %s como %s', quien.rows[0].bd, quien.rows[0].u);

  await client.query('SELECT pg_advisory_lock($1)', [LOCK_KEY]);
  try {
    await tablaControl(client);
    const aplicadas = new Map(
      (await client.query('SELECT version, nombre, hash FROM schema_migrations')).rows
        .map((r) => [r.version, r])
    );
    const todas = ficheros();

    // Integridad: una migracion ya aplicada no puede haber cambiado.
    for (const m of todas) {
      const a = aplicadas.get(m.version);
      if (a && !m.hashesCompatibles.includes(a.hash)) {
        console.error('[migrate] ABORTADO: %s ya se aplico con otro contenido.', m.nombre);
        console.error('[migrate] hash en la base: %s · hash del fichero: %s', a.hash, m.hash);
        console.error('[migrate] Las migraciones aplicadas son inmutables: crea una nueva.');
        process.exit(1);
      }
    }

    const pendientes = todas.filter((m) => !aplicadas.has(m.version));
    const actual = todas.filter((m) => aplicadas.has(m.version)).pop();
    console.log('[migrate] version actual: %s · pendientes: %d',
                actual ? actual.version + ' (' + actual.nombre + ')' : 'ninguna',
                pendientes.length);

    if (soloEstado) {
      for (const m of pendientes) console.log('[migrate]   pendiente: %s', m.nombre);
      return;
    }

    for (const m of pendientes) {
      const t0 = process.hrtime.bigint();
      await client.query('BEGIN');
      try {
        await client.query(m.sql);
        const ms = Number((process.hrtime.bigint() - t0) / 1000000n);
        await client.query(
          'INSERT INTO schema_migrations (version, nombre, hash, ms) VALUES ($1,$2,$3,$4)',
          [m.version, m.nombre, m.hash, ms]
        );
        await client.query('COMMIT');
        console.log('[migrate] aplicada %s (%d ms)', m.nombre, ms);
      } catch (err) {
        await client.query('ROLLBACK');
        console.error('[migrate] FALLO en %s: %s', m.nombre, err.message);
        if (err.position) {
          const pos = Number(err.position);
          console.error('[migrate] cerca de: %s', m.sql.slice(Math.max(0, pos - 120), pos + 120));
        }
        process.exit(1);
      }
    }
    if (!pendientes.length) console.log('[migrate] nada que hacer');
  } finally {
    await client.query('SELECT pg_advisory_unlock($1)', [LOCK_KEY]);
    await client.end();
  }
}

if (require.main === module) {
  main().catch((err) => {
    console.error('[migrate] error:', err.message);
    process.exit(1);
  });
}
