'use strict';
// =====================================================================
// Regresion de la restauracion de UN cliente.
//
// La comprobacion que da sentido a todo el fichero es la del apartado [4]:
// restaurar un cliente NO puede tocar a los demas. Es exactamente lo que la
// base compartida no regala y lo que hay que poder demostrar antes de firmar
// un acuerdo de nivel de servicio.
//
// La suite monta una base DESECHABLE, le aplica las migraciones y siembra ahi
// un cliente: es el equivalente a haber restaurado el volcado nocturno con
// pg_restore, sin depender de que esta maquina tenga pg_dump instalado.
// =====================================================================
const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '..', '.env') });
const { execFileSync } = require('child_process');
const { Client } = require('pg');
const pg = require('../server/pg');
const T = require('../server/tenants');

const ADMIN = process.env.DATABASE_ADMIN_URL;
const COPIA = 'zzz_copia_restauracion';
const SLUG = 'zzz-restaura-victima';
const SLUG_VECINO = 'zzz-restaura-vecino';
let ok = 0;
let fallos = 0;

function comprueba(nombre, cond, detalle) {
  if (cond) { ok++; console.log('  ok   · %s', nombre); }
  else { fallos++; console.error('  FALLO· %s%s', nombre,
    detalle === undefined ? '' : ' → ' + detalle); }
}

function urlCon(base) {
  const u = new URL(ADMIN);
  u.pathname = '/' + base;
  return u.toString();
}

// La herramienta se ejecuta como la ejecutaria una persona: por linea de
// comandos. Probar la funcion por dentro no demostraria que --confirmo
// protege nada.
function restaura(args) {
  try {
    const salida = execFileSync(process.execPath,
      [path.join(__dirname, 'restaurar-cliente.js'), ...args],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    return { code: 0, salida };
  } catch (e) {
    return { code: e.status === undefined ? -1 : e.status,
             salida: (e.stdout || '') + (e.stderr || '') };
  }
}

async function conPostgres(fn) {
  const c = new Client({ connectionString: urlCon('postgres') });
  await c.connect();
  try { return await fn(c); } finally { await c.end(); }
}

async function limpia() {
  await pg.control('DELETE FROM tenants WHERE slug IN ($1,$2)', [SLUG, SLUG_VECINO]);
  await pg.control('DELETE FROM users WHERE email LIKE $1', ['%@zzz-restaura.invalid']);
  await conPostgres((c) => c.query(`DROP DATABASE IF EXISTS ${COPIA} WITH (FORCE)`));
}

// Siembra un cliente completo en la base que se le pase: emplazamiento, red,
// nodos, estado, un evento y telemetria. Se usa para la copia y para el vecino.
async function siembra(q, tenantId, slug) {
  const site = (await q(
    `INSERT INTO sites (tenant_id,slug,name,service_status)
     VALUES ($1,'monte','Monte','operational') RETURNING id`, [tenantId])).rows[0];
  const red = (await q(
    `INSERT INTO networks (tenant_id,site_id,slug,name,kind,protocol_version)
     VALUES ($1,$2,'malla','Malla','rcr-mesh',3) RETURNING id`, [tenantId, site.id])).rows[0];
  const perfil = (await q(
    `SELECT id FROM device_profiles WHERE tenant_id IS NULL AND slug='rcr-camara-termica'`
  )).rows[0];
  const nodos = [];
  for (const addr of [1, 2, 3]) {
    const n = (await q(
      `INSERT INTO nodes (tenant_id,network_id,node_addr,profile_id,name,role,status,lat,lon)
       VALUES ($1,$2,$3,$4,$5,'sensor','active',41.4,2.1) RETURNING id`,
      [tenantId, red.id, addr, perfil.id, `Poste ${addr} de ${slug}`])).rows[0];
    nodos.push(n.id);
    await q(
      `INSERT INTO node_state (tenant_id,node_id,last_seen,battery_pct,duty_remaining_s)
       VALUES ($1,$2,now(),77,300)`, [tenantId, n.id]);
    await q(
      `INSERT INTO telemetry_samples (tenant_id,node_id,ts,payload)
       VALUES ($1,$2,now(),'{"bat":77}'::jsonb)`, [tenantId, n.id]);
  }
  await q(
    `INSERT INTO events (tenant_id,node_id,source_event_id,dedup_epoch,kind,severity,
                         status,simulated)
     VALUES ($1,$2,42,1,'fire-alarm','critical','active',false)`, [tenantId, nodos[0]]);
  return { site: site.id, red: red.id, nodos };
}

(async () => {
  if (!ADMIN) {
    console.error('[test] falta DATABASE_ADMIN_URL en platform/.env');
    process.exit(1);
  }
  await limpia();
  // Se declara fuera del try para poder CERRARLA antes de que limpia() haga
  // DROP DATABASE ... WITH (FORCE): si la conexion sigue abierta, Postgres la
  // mata (57P01) y el cliente emite un 'error' que tumba el proceso con un
  // volcado de pila que no dice nada del fallo real.
  let copia = null;
  try {
    // -----------------------------------------------------------------
    console.log('\n[1] Una copia con el mismo esquema que la base viva');
    await conPostgres((c) => c.query(`CREATE DATABASE ${COPIA}`));
    execFileSync(process.execPath, [path.join(__dirname, '..', 'server', 'migrate.js')],
      { encoding: 'utf8', env: { ...process.env, DATABASE_ADMIN_URL: urlCon(COPIA) },
        stdio: ['ignore', 'pipe', 'pipe'] });
    copia = new Client({ connectionString: urlCon(COPIA) });
    copia.on('error', () => { /* la base desechable muere al final */ });
    await copia.connect();
    const qc = (sql, params) => copia.query(sql, params);
    // El catalogo GLOBAL de perfiles (device_profiles con tenant_id NULL) lo
    // crean las migraciones con uuid generado, asi que en dos bases distintas
    // sale distinto. Una copia de verdad es un volcado del MISMO cluster y
    // trae esos uuid identicos; aqui hay que igualarlos a mano o el fixture
    // estaria probando algo que no ocurre (y de hecho hace saltar la clave
    // ajena de nodes.profile_id, que es exactamente lo que debe pasar cuando
    // se restaura contra un catalogo que no corresponde).
    const globales = (await pg.control(
      'SELECT * FROM device_profiles WHERE tenant_id IS NULL ORDER BY slug')).rows;
    const tipos = Object.fromEntries((await pg.control(
      `SELECT column_name, udt_name FROM information_schema.columns
        WHERE table_schema='public' AND table_name='device_profiles'`))
      .rows.map((x) => [x.column_name, x.udt_name]));
    const colsPerfil = Object.keys(globales[0]);
    // capabilities y metrics son jsonb, y capabilities es un ARRAY jsonb: el
    // driver mandaria un literal de array de Postgres y Postgres lo rechazaria
    // como JSON invalido. Mismo cuidado que en tools/restaurar-cliente.js.
    const valor = (c, v) => (v === null || v === undefined ? null
      : (tipos[c] === 'jsonb' || tipos[c] === 'json') ? JSON.stringify(v) : v);
    await qc('DELETE FROM device_profiles WHERE tenant_id IS NULL');
    for (const g of globales) {
      await qc(
        `INSERT INTO device_profiles (${colsPerfil.map((c) => '"' + c + '"').join(',')})
         VALUES (${colsPerfil.map((_, i) => '$' + (i + 1)).join(',')})`,
        colsPerfil.map((c) => valor(c, g[c])));
    }

    const vCopia = (await qc('SELECT max(version)::int AS v FROM schema_migrations')).rows[0].v;
    const vVivo = (await pg.control('SELECT max(version)::int AS v FROM schema_migrations'))
      .rows[0].v;
    comprueba('la copia queda en la misma version de esquema que la viva',
              vCopia === vVivo && vCopia > 0, `${vCopia} vs ${vVivo}`);

    // El cliente "victima" existe SOLO en la copia: es el caso de haberlo
    // perdido entero en la base viva.
    const tCopia = (await qc(
      `INSERT INTO tenants (slug,name,contact_email) VALUES ($1,'Victima',$2) RETURNING id`,
      [SLUG, 'owner@zzz-restaura.invalid'])).rows[0];
    const uCopia = (await qc(
      `INSERT INTO users (email,password_hash,display_name)
       VALUES ($1,'$2b$12$copiaCopiaCopiaCopiaCopiaCopiaCopiaCopiaCopiaCopiaCopia','Owner')
       RETURNING id`, ['owner@zzz-restaura.invalid'])).rows[0];
    await qc(`INSERT INTO memberships (user_id,tenant_id,role) VALUES ($1,$2,'owner')`,
             [uCopia.id, tCopia.id]);
    const sembrado = await siembra(qc, tCopia.id, SLUG);
    comprueba('la copia trae el cliente perdido con sus nodos', sembrado.nodos.length === 3);

    // -----------------------------------------------------------------
    console.log('\n[2] El vecino que NO se puede tocar');
    const vecino = await T.crearTenant({ slug: SLUG_VECINO, name: 'Vecino' });
    const antes = await pg.withTenant(vecino.id, async (t) => {
      await siembra((sql, p) => t.query(sql, p), vecino.id, SLUG_VECINO);
      return t.one(`SELECT (SELECT count(*) FROM nodes)::int AS nodos,
                           (SELECT count(*) FROM events)::int AS eventos,
                           (SELECT count(*) FROM telemetry_samples)::int AS muestras`);
    });
    comprueba('el vecino queda con datos propios en la base viva',
              antes.nodos === 3 && antes.eventos === 1, JSON.stringify(antes));

    // -----------------------------------------------------------------
    console.log('\n[3] Sin --confirmo no se escribe nada');
    const ensayo = restaura([`--desde-bd=${COPIA}`, `--cliente=${SLUG}`]);
    comprueba('el ensayo termina bien y lo dice', ensayo.code === 0 &&
              /ENSAYO\. No se ha escrito nada/.test(ensayo.salida), ensayo.code);
    comprueba('y enumera lo que borraria e insertaria', /se BORRARAN \d+ filas/.test(ensayo.salida),
              ensayo.salida.slice(-200));
    const trasEnsayo = (await pg.control('SELECT count(*)::int AS n FROM tenants WHERE slug=$1',
                                         [SLUG])).rows[0].n;
    comprueba('el cliente sigue sin existir en la base viva', trasEnsayo === 0, trasEnsayo);

    // -----------------------------------------------------------------
    console.log('\n[4] Restauracion real: el cliente vuelve y el vecino no se mueve');
    const hecho = restaura([`--desde-bd=${COPIA}`, `--cliente=${SLUG}`, '--confirmo']);
    comprueba('la restauracion termina sin error', hecho.code === 0,
              (/ABORTADO[^\n]*/.exec(hecho.salida) || [hecho.salida.slice(0, 400)])[0]);
    const vuelto = (await pg.control('SELECT id, name FROM tenants WHERE slug=$1', [SLUG]))
      .rows[0];
    comprueba('el cliente existe otra vez, con su identificador original',
              vuelto && vuelto.id === tCopia.id, vuelto && vuelto.id);
    const recuperado = await pg.withTenant(tCopia.id, (t) => t.one(
      `SELECT (SELECT count(*) FROM sites)::int AS sitios,
              (SELECT count(*) FROM networks)::int AS redes,
              (SELECT count(*) FROM nodes)::int AS nodos,
              (SELECT count(*) FROM node_state)::int AS estados,
              (SELECT count(*) FROM events)::int AS eventos,
              (SELECT count(*) FROM telemetry_samples)::int AS muestras`), { readOnly: true });
    comprueba('vuelven emplazamiento, red, los tres nodos, su estado, el evento y la telemetria',
              recuperado.sitios === 1 && recuperado.redes === 1 && recuperado.nodos === 3 &&
              recuperado.estados === 3 && recuperado.eventos === 1 && recuperado.muestras === 3,
              JSON.stringify(recuperado));
    const nombres = await pg.withTenant(tCopia.id, (t) => t.all(
      'SELECT name FROM nodes ORDER BY node_addr'), { readOnly: true });
    comprueba('y las filas son las de la copia, no filas vacias',
              nombres.every((x) => x.name.includes(SLUG)), JSON.stringify(nombres));
    const cuenta = (await pg.control('SELECT id FROM users WHERE email=$1',
                                     ['owner@zzz-restaura.invalid'])).rows[0];
    comprueba('la cuenta del owner y su membresia vuelven con el cliente',
              !!cuenta && cuenta.id === uCopia.id, cuenta && cuenta.id);

    // LA comprobacion: el vecino tiene que estar intacto, fila a fila.
    const despues = await pg.withTenant(vecino.id, (t) => t.one(
      `SELECT (SELECT count(*) FROM nodes)::int AS nodos,
              (SELECT count(*) FROM events)::int AS eventos,
              (SELECT count(*) FROM telemetry_samples)::int AS muestras`), { readOnly: true });
    comprueba('EL VECINO NO SE HA TOCADO: mismos nodos, eventos y muestras',
              despues.nodos === antes.nodos && despues.eventos === antes.eventos &&
              despues.muestras === antes.muestras,
              `${JSON.stringify(antes)} -> ${JSON.stringify(despues)}`);
    const cruzados = await pg.withTenant(vecino.id, (t) => t.all(
      'SELECT name FROM nodes WHERE name LIKE $1', ['%' + SLUG + '%']), { readOnly: true });
    comprueba('ni ha heredado un solo nodo del cliente restaurado', cruzados.length === 0,
              JSON.stringify(cruzados));

    // -----------------------------------------------------------------
    console.log('\n[5] Repetir la restauracion es idempotente');
    const otraVez = restaura([`--desde-bd=${COPIA}`, `--cliente=${SLUG}`, '--confirmo']);
    const tras2 = await pg.withTenant(tCopia.id, (t) => t.one(
      'SELECT count(*)::int AS n FROM nodes'), { readOnly: true });
    comprueba('restaurar dos veces no duplica los nodos',
              otraVez.code === 0 && tras2.n === 3, `${otraVez.code} / ${tras2.n}`);

    // -----------------------------------------------------------------
    console.log('\n[6] Se niega ante una copia de otro esquema');
    await qc('INSERT INTO schema_migrations (version,nombre,hash) VALUES (9999,$1,$2)',
             ['zzz-falsa.sql', 'x']);
    const desfase = restaura([`--desde-bd=${COPIA}`, `--cliente=${SLUG}`, '--confirmo']);
    comprueba('una copia con otra version de esquema se rechaza sin escribir',
              desfase.code === 2 && /esquema/.test(desfase.salida), desfase.code);
    await qc('DELETE FROM schema_migrations WHERE version=9999');

    // -----------------------------------------------------------------
    console.log('\n[7] Se niega ante un cliente que no esta en la copia');
    const ausente = restaura([`--desde-bd=${COPIA}`, '--cliente=zzz-no-existe', '--confirmo']);
    comprueba('un cliente ausente de la copia se rechaza y lista los que hay',
              ausente.code === 2 && /no esta en la copia/.test(ausente.salida), ausente.code);

  } finally {
    if (copia) await copia.end().catch(() => {});
    await limpia();
    await pg.close();
  }
  console.log('\n%s restauracion por cliente  %d comprobaciones, %d fallos\n',
              fallos ? '✗' : '✓', ok + fallos, fallos);
  process.exit(fallos ? 1 : 0);
})().catch(async (err) => {
  console.error(err.stack || err.message);
  try { await limpia(); } catch { /* mejor esfuerzo */ }
  try { await pg.close(); } catch { /* ya cerrada */ }
  process.exit(1);
});
