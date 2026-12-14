'use strict';
// =====================================================================
// Prepara el cluster de PostgreSQL para la plataforma multi-tenant.
//
// Crea el ROL DE APLICACION (rcr_app), que es la pieza que hace real
// el aislamiento entre clientes: no es superusuario y no tiene BYPASSRLS,
// asi que las politicas de Row Level Security SI se le aplican. El rol
// dueno de la base (el de POSTGRES_USER) se queda solo para migrar.
//
//   node tools/pg-bootstrap.js            crea el rol si no existe
//   node tools/pg-bootstrap.js --rotate   genera contrasena nueva
//
// Necesita DATABASE_ADMIN_URL (rol dueno). Imprime la DATABASE_URL que hay
// que poner en .env; no la escribe el mismo, para no tocar un fichero de
// secretos por su cuenta.
// =====================================================================
const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '..', '.env') });
const crypto = require('crypto');
const { Client } = require('pg');

const APP_ROLE = process.env.PG_APP_ROLE || 'rcr_app';
const ROTATE = process.argv.includes('--rotate');

const ADMIN = process.env.DATABASE_ADMIN_URL;
if (!ADMIN) {
  console.error('[bootstrap] falta DATABASE_ADMIN_URL en platform/.env');
  console.error('[bootstrap] Es la cadena del rol DUENO de la base (el que creo la BD).');
  process.exit(1);
}

// Identificador SQL seguro: el nombre del rol se interpola en el DDL porque
// CREATE ROLE no admite parametros. Se restringe a lo que puede ser un
// identificador y se rechaza cualquier otra cosa en lugar de escaparla.
if (!/^[a-z_][a-z0-9_]{0,62}$/.test(APP_ROLE)) {
  console.error('[bootstrap] PG_APP_ROLE invalido: %s', APP_ROLE);
  process.exit(1);
}

function password() {
  return crypto.randomBytes(24).toString('base64url');
}

(async () => {
  const admin = new Client({ connectionString: ADMIN, application_name: 'rcr-bootstrap' });
  await admin.connect();

  const info = await admin.query(
    'SELECT current_database() AS bd, current_user AS usuario, version() AS v'
  );
  console.log('[bootstrap] %s en %s (dueno: %s)',
              String(info.rows[0].v).split(' ').slice(0, 2).join(' '),
              info.rows[0].bd, info.rows[0].usuario);

  const existe = (await admin.query('SELECT 1 FROM pg_roles WHERE rolname = $1', [APP_ROLE]))
    .rowCount > 0;

  let pass = null;
  if (!existe) {
    pass = password();
    // NOSUPERUSER + NOBYPASSRLS explicitos: son la razon de ser de este rol.
    // NOCREATEDB/NOCREATEROLE por principio de minimo privilegio.
    await admin.query(
      `CREATE ROLE ${APP_ROLE} LOGIN PASSWORD '${pass.replace(/'/g, "''")}'
         NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE NOINHERIT`
    );
    console.log('[bootstrap] rol %s creado', APP_ROLE);
  } else if (ROTATE) {
    pass = password();
    await admin.query(`ALTER ROLE ${APP_ROLE} PASSWORD '${pass.replace(/'/g, "''")}'`);
    console.log('[bootstrap] contrasena de %s rotada', APP_ROLE);
  } else {
    console.log('[bootstrap] el rol %s ya existe (--rotate para cambiar la contrasena)', APP_ROLE);
  }

  // Por si el rol se creo a mano en algun momento sin estos atributos: el
  // aislamiento depende de ellos, asi que se reafirman siempre.
  await admin.query(`ALTER ROLE ${APP_ROLE} NOSUPERUSER NOBYPASSRLS`);

  const bd = info.rows[0].bd;
  await admin.query(`GRANT CONNECT ON DATABASE "${bd.replace(/"/g, '""')}" TO ${APP_ROLE}`);
  await admin.query(`GRANT USAGE ON SCHEMA public TO ${APP_ROLE}`);

  // Datos si, estructura no: el rol de aplicacion puede leer y escribir
  // filas, pero no crear ni alterar tablas. Las migraciones son del dueno.
  await admin.query(
    `GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO ${APP_ROLE}`
  );
  await admin.query(`GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO ${APP_ROLE}`);

  // Y lo mismo para las tablas que creen las migraciones FUTURAS. Sin esto,
  // cada migracion nueva dejaria al servidor sin permisos sobre su tabla y
  // el fallo aparece en produccion, no al migrar.
  await admin.query(
    `ALTER DEFAULT PRIVILEGES IN SCHEMA public
       GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO ${APP_ROLE}`
  );
  await admin.query(
    `ALTER DEFAULT PRIVILEGES IN SCHEMA public
       GRANT USAGE, SELECT ON SEQUENCES TO ${APP_ROLE}`
  );

  const comp = await admin.query(
    'SELECT rolsuper, rolbypassrls FROM pg_roles WHERE rolname = $1', [APP_ROLE]
  );
  if (comp.rows[0].rolsuper || comp.rows[0].rolbypassrls) {
    console.error('[bootstrap] ERROR: %s sigue pudiendo saltarse RLS. Abortado.', APP_ROLE);
    process.exit(1);
  }
  console.log('[bootstrap] permisos aplicados. %s NO puede saltarse RLS.', APP_ROLE);

  if (pass) {
    const u = new URL(ADMIN);
    console.log('');
    console.log('[bootstrap] ==========================================================');
    console.log('[bootstrap]  Pon esto en platform/.env (sustituye DATABASE_URL):');
    console.log('');
    console.log('DATABASE_URL=postgres://%s:%s@%s%s%s',
                APP_ROLE, pass, u.hostname, u.port ? ':' + u.port : '', u.pathname);
    console.log('');
    console.log('[bootstrap]  La contrasena no se vuelve a mostrar. Si se pierde:');
    console.log('[bootstrap]    node tools/pg-bootstrap.js --rotate');
    console.log('[bootstrap] ==========================================================');
  }

  await admin.end();
})().catch((err) => {
  console.error('[bootstrap] fallo:', err.message);
  process.exit(1);
});
