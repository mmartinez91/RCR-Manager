'use strict';
// =====================================================================
// Prueba de regresion del aislamiento entre clientes.
//
// Siembra DOS clientes con los datos que colisionan de verdad: los dos con
// una red 'red-1', los dos con un nodo 1, los dos con un evento 42. Es el
// caso exacto que en el esquema mono-instalacion hacia que la alarma de
// incendio del segundo cliente se "deduplicase" hasta desaparecer de su
// panel, sin dar error en ningun sitio.
//
// Cada comprobacion esta escrita como la escribiria un descuido: consultas
// SIN filtro de tenant. Si alguna devuelve datos del otro cliente, la
// prueba falla. Es la unica forma de que esto no se degrade con el tiempo.
//
//   node tools/test-aislamiento.js
//
// Trabaja sobre la base de DATABASE_URL y limpia lo que siembra (los dos
// clientes de prueba y nada mas). No toca datos de clientes reales.
// =====================================================================
const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '..', '.env') });
const crypto = require('crypto');
const pg = require('../server/pg');

const SLUG_A = 'zzz-prueba-aislamiento-a';
const SLUG_B = 'zzz-prueba-aislamiento-b';

let ok = 0;
let fallos = 0;

function comprueba(nombre, condicion, detalle) {
  if (condicion) {
    ok++;
    console.log('  ok   · %s', nombre);
  } else {
    fallos++;
    console.error('  FALLO· %s%s', nombre, detalle ? ' → ' + detalle : '');
  }
}

async function esperaError(nombre, fn, codigoEsperado) {
  try {
    await fn();
    fallos++;
    console.error('  FALLO· %s → la operacion NO fue rechazada', nombre);
  } catch (err) {
    const bien = !codigoEsperado || err.code === codigoEsperado;
    if (bien) {
      ok++;
      console.log('  ok   · %s (rechazada: %s)', nombre, err.code || err.message.slice(0, 40));
    } else {
      fallos++;
      console.error('  FALLO· %s → rechazada por el motivo equivocado: %s %s',
                    nombre, err.code, err.message.slice(0, 80));
    }
  }
}

// Siembra un cliente completo. El reparto entre control() y withTenant() no
// es un detalle del test: es como tiene que hacerlo el alta de verdad.
//
//   plano de control  -> crear el cliente y sus credenciales de ingesta
//   contexto de tenant-> todo lo que es dato del cliente (red, nodos, eventos)
//
// Que las tablas de cliente RECHACEN una escritura desde el plano de control
// es la mitad de la proteccion: no basta con que un cliente no pueda leer lo
// de otro, hace falta que ningun camino escriba datos de cliente sin decir
// de que cliente son.
async function siembra(slug, nombreNodo) {
  const t = (await pg.control(
    `INSERT INTO tenants (slug, name, settings)
     VALUES ($1, $2, '{"offline_after_ms":900000}'::jsonb) RETURNING id`,
    [slug, 'Cliente de prueba ' + slug]
  )).rows[0];

  const dentro = await pg.withTenant(t.id, async (c) => {
    // Desde la migracion 007 toda red pertenece a un emplazamiento: el sitio
    // es el ambito de navegacion del panel.
    const sitio = (await c.query(
      `INSERT INTO sites (tenant_id, slug, name) VALUES ($1,'principal','Principal')
       RETURNING id`, [t.id]
    )).rows[0];
    const red = (await c.query(
      `INSERT INTO networks (tenant_id, site_id, slug, name, kind, protocol_version)
       VALUES ($1, $2, 'red-1', 'Red 1', 'rcr-mesh', 3) RETURNING id`,
      [t.id, sitio.id]
    )).rows[0];

    // node_addr = 1 en LOS DOS clientes: la colision que importa.
    const nodo = (await c.query(
      `INSERT INTO nodes (tenant_id, network_id, node_addr, name, role, lat, lon, alt_m, tower_m)
       VALUES ($1, $2, 1, $3, 'sensor', 41.4312, 2.0980, 350, 15) RETURNING id`,
      [t.id, red.id, nombreNodo]
    )).rows[0];

    await c.query(
      `INSERT INTO node_state (node_id, tenant_id, last_seen, battery_pct)
       VALUES ($1, $2, now(), 87)`,
      [nodo.id, t.id]
    );

    // source_event_id = 42 en LOS DOS: la clave que antes los fusionaba.
    const ev = (await c.query(
      `INSERT INTO events (tenant_id, node_id, source_event_id, kind, severity, gateways)
       VALUES ($1, $2, 42, 'fire-alarm', 'critical', '{5,6}') RETURNING id`,
      [t.id, nodo.id]
    )).rows[0];

    await c.query(
      `INSERT INTO fire_estimates (event_id, tenant_id, camera_id, pixel_x, pixel_y,
                                   max_temp_c, fire_lat, fire_lon, calib_version)
       VALUES ($1, $2, 3, 220, 170, 87.5, 41.4290, 2.1010, 1)`,
      [ev.id, t.id]
    );

    return { sitio: sitio.id, red: red.id, nodo: nodo.id, evento: ev.id };
  });

  const token = crypto.randomBytes(32).toString('base64url');
  await pg.control(
    `INSERT INTO ingest_credentials (tenant_id, network_id, node_addr, label,
                                     token_prefix, token_hash)
     VALUES ($1, $2, 5, 'router 5', $3, $4)`,
    [t.id, dentro.red, token.slice(0, 8),
     crypto.createHash('sha256').update(token).digest()]
  );

  return { tenant: t.id, ...dentro, token };
}

async function limpia() {
  await pg.control('DELETE FROM tenants WHERE slug IN ($1, $2)', [SLUG_A, SLUG_B]);
}

(async () => {
  await pg.checkRole();
  await limpia();

  console.log('\n[1] Siembra de dos clientes con nodo 1 y evento 42 en ambos');
  const A = await siembra(SLUG_A, 'Poste del cliente A');
  const B = await siembra(SLUG_B, 'Poste del cliente B');
  comprueba('los dos clientes admiten un nodo con node_addr = 1', A.nodo !== B.nodo);
  comprueba('los dos clientes admiten un evento con source_event_id = 42', A.evento !== B.evento);

  console.log('\n[2] Lectura SIN contexto de tenant (el modo de fallo por defecto)');
  const sinCtx = await pg.control(
    'SELECT (SELECT count(*) FROM nodes) AS n, (SELECT count(*) FROM events) AS e'
  );
  comprueba('SELECT * FROM nodes sin contexto devuelve 0 filas',
            Number(sinCtx.rows[0].n) === 0, `devolvio ${sinCtx.rows[0].n}`);
  comprueba('SELECT * FROM events sin contexto devuelve 0 filas',
            Number(sinCtx.rows[0].e) === 0, `devolvio ${sinCtx.rows[0].e}`);

  // La telemetria esta PARTICIONADA por mes, y una particion no hereda la
  // RLS del padre: consultada por su nombre manda la suya. Sondear solo el
  // padre dejo pasar una fuga real (migrations/006), asi que aqui se sondea
  // la hoja.
  console.log('\n[2b] Las PARTICIONES de telemetria, una por una');
  await pg.withTenant(A.tenant, (t) => t.query(
    `INSERT INTO telemetry_samples (tenant_id, node_id, payload)
     VALUES ($1, $2, '{"battery_pct":50}'::jsonb)`, [A.tenant, A.nodo]));
  const hojas = await pg.control(
    `SELECT c.relname FROM pg_class c
       JOIN pg_inherits i ON i.inhrelid = c.oid
       JOIN pg_class padre ON padre.oid = i.inhparent
      WHERE padre.relname = 'telemetry_samples' ORDER BY c.relname`);
  let fugas = 0;
  for (const h of hojas.rows) {
    const r = await pg.control(`SELECT count(*)::int AS n FROM ${h.relname}`);
    if (r.rows[0].n !== 0) fugas++;
  }
  comprueba(`ninguna de las ${hojas.rowCount} particiones se lee sin contexto`,
            fugas === 0, `${fugas} particion(es) con fuga`);
  const porElPadre = await pg.control('SELECT count(*)::int AS n FROM telemetry_samples');
  comprueba('ni el padre', porElPadre.rows[0].n === 0, String(porElPadre.rows[0].n));
  const suya = await pg.withTenant(A.tenant, (t) =>
    t.one('SELECT count(*)::int AS n FROM telemetry_samples'), { readOnly: true });
  comprueba('pero el cliente si ve la suya', suya.n === 1, String(suya.n));

  console.log('\n[3] Consultas escritas como un descuido: sin WHERE tenant_id');
  const vistoPorA = await pg.withTenant(A.tenant, async (t) => ({
    nodos: await t.all('SELECT node_addr, name FROM nodes ORDER BY node_addr'),
    eventos: await t.all('SELECT id, source_event_id FROM events'),
    focos: await t.all('SELECT fire_lat, fire_lon FROM fire_estimates'),
    estados: await t.all('SELECT battery_pct FROM node_state'),
    redes: await t.all('SELECT slug FROM networks'),
    ficha: await t.one('SELECT slug, name FROM tenants'),
  }), { readOnly: true });

  comprueba('el cliente A ve UN nodo, el suyo', vistoPorA.nodos.length === 1,
            JSON.stringify(vistoPorA.nodos));
  comprueba('y es el suyo, no el de B', vistoPorA.nodos[0].name === 'Poste del cliente A',
            vistoPorA.nodos[0].name);
  comprueba('el cliente A ve UN evento', vistoPorA.eventos.length === 1);
  comprueba('el evento que ve es el suyo', vistoPorA.eventos[0].id === A.evento);
  comprueba('ve UN foco estimado', vistoPorA.focos.length === 1);
  comprueba('ve UN estado de nodo', vistoPorA.estados.length === 1);
  comprueba('ve UNA red', vistoPorA.redes.length === 1);
  comprueba('SELECT sobre tenants devuelve solo su propia ficha',
            vistoPorA.ficha && vistoPorA.ficha.slug === SLUG_A,
            JSON.stringify(vistoPorA.ficha));

  console.log('\n[4] Escritura sin filtro: el UPDATE masivo solo alcanza lo propio');
  const cambiados = await pg.withTenant(A.tenant, async (t) =>
    (await t.query("UPDATE events SET status = 'acknowledged', acked_at = now()")).rowCount
  );
  comprueba('UPDATE events sin WHERE afecta a 1 fila, no a 2', cambiados === 1,
            `afecto a ${cambiados}`);
  // Se comprueba desde el contexto de B: el plano de control NO puede leer
  // tablas de cliente (su politica exige tenant), y eso tambien es parte de
  // lo que se esta verificando.
  const desdeControl = await pg.control('SELECT status FROM events WHERE id = $1', [B.evento]);
  comprueba('el plano de control no puede leer eventos de cliente', desdeControl.rowCount === 0,
            `devolvio ${desdeControl.rowCount} filas`);
  const estadoB = await pg.withTenant(B.tenant,
    (t) => t.one('SELECT status FROM events WHERE id = $1', [B.evento]), { readOnly: true });
  comprueba('el evento del cliente B sigue activo', estadoB && estadoB.status === 'active',
            estadoB ? estadoB.status : 'no encontrado');

  // Los dos clientes tienen una muestra (A la puso el paso [2b]); B la pone
  // aqui. Un DELETE sin WHERE en el contexto de A tiene que llevarse SOLO la
  // de A: si se llevara las dos, un descuido vaciaria el historico de
  // telemetria de todos los clientes de golpe.
  await pg.withTenant(B.tenant, (t) => t.query(
    `INSERT INTO telemetry_samples (tenant_id, node_id, payload)
     VALUES ($1, $2, '{"battery_pct":77}'::jsonb)`, [B.tenant, B.nodo]));

  const borradas = await pg.withTenant(A.tenant, async (t) =>
    (await t.query('DELETE FROM telemetry_samples')).rowCount
  );
  comprueba('DELETE sin WHERE se lleva 1 muestra (la propia), no las 2',
            borradas === 1, `borro ${borradas}`);
  const quedaB = await pg.withTenant(B.tenant, (t) =>
    t.one('SELECT count(*)::int AS n FROM telemetry_samples'), { readOnly: true });
  comprueba('y la telemetria del cliente B sigue intacta', quedaB.n === 1,
            `le quedan ${quedaB.n}`);

  console.log('\n[5] Intentos de cruzar la frontera a proposito');
  await esperaError('INSERT de un nodo con el tenant_id de OTRO cliente',
    () => pg.withTenant(A.tenant, (t) => t.query(
      `INSERT INTO nodes (tenant_id, network_id, node_addr, name, role)
       VALUES ($1, $2, 99, 'intruso', 'sensor')`, [B.tenant, B.red])),
    '42501');   // new row violates row-level security policy

  await esperaError('INSERT de un nodo propio colgado de la red de OTRO cliente',
    () => pg.withTenant(A.tenant, (t) => t.query(
      `INSERT INTO nodes (tenant_id, network_id, node_addr, name, role)
       VALUES ($1, $2, 98, 'red ajena', 'sensor')`, [A.tenant, B.red])),
    '23503');   // foreign key violation: (tenant_id, network_id) no existe

  await esperaError('INSERT de una red propia colgada del sitio de OTRO cliente',
    () => pg.withTenant(A.tenant, (t) => t.query(
      `INSERT INTO networks (tenant_id, site_id, slug, name)
       VALUES ($1, $2, 'sitio-ajeno', 'Sitio ajeno')`, [A.tenant, B.sitio])),
    '23503');   // FK compuesta (tenant_id, site_id), migracion 007

  await esperaError('UPDATE del evento de otro cliente por su uuid exacto (IDOR)',
    async () => {
      const n = await pg.withTenant(A.tenant, async (t) =>
        (await t.query("UPDATE events SET status = 'cleared' WHERE id = $1", [B.evento])).rowCount);
      if (n === 0) throw Object.assign(new Error('0 filas'), { code: 'SIN_EFECTO' });
    },
    'SIN_EFECTO');

  await esperaError('withTenant con un tenantId que no es UUID',
    () => pg.withTenant('../../etc/passwd', (t) => t.all('SELECT 1')));

  console.log('\n[6] Lo que SI debe funcionar');
  // Dos redes del mismo cliente pueden repetir node_addr: el ambito de
  // unicidad es la red, no el cliente. Si esto falla, un cliente con dos
  // instalaciones no puede numerar sus nodos desde 1 en cada una.
  const dosRedes = await pg.withTenant(A.tenant, async (t) => {
    const s2 = (await t.query(
      `INSERT INTO sites (tenant_id, slug, name) VALUES ($1,'segundo','Segundo') RETURNING id`,
      [A.tenant])).rows[0];
    const r2 = (await t.query(
      `INSERT INTO networks (tenant_id, site_id, slug, name)
       VALUES ($1, $2, 'red-2', 'Red 2') RETURNING id`,
      [A.tenant, s2.id])).rows[0];
    await t.query(
      `INSERT INTO nodes (tenant_id, network_id, node_addr, name, role)
       VALUES ($1, $2, 1, 'Poste de la segunda red', 'sensor')`, [A.tenant, r2.id]);
    return (await t.all('SELECT node_addr FROM nodes WHERE node_addr = 1')).length;
  });
  comprueba('dos redes del mismo cliente pueden tener las dos un nodo 1', dosRedes === 2,
            `nodos con addr 1: ${dosRedes}`);

  await esperaError('pero DOS nodos 1 en la MISMA red se rechazan',
    () => pg.withTenant(A.tenant, (t) => t.query(
      `INSERT INTO nodes (tenant_id, network_id, node_addr, name, role)
       VALUES ($1, $2, 1, 'duplicado', 'sensor')`, [A.tenant, A.red])),
    '23505');   // unique violation

  const perfiles = await pg.withTenant(A.tenant, async (t) => {
    await t.query(
      `INSERT INTO device_profiles (tenant_id, slug, name) VALUES ($1, 'propio', 'Perfil propio')`,
      [A.tenant]);
    return t.all('SELECT slug, tenant_id FROM device_profiles ORDER BY slug');
  });
  comprueba('el cliente ve su perfil propio', perfiles.some((p) => p.slug === 'propio'));
  comprueba('y no ve los perfiles propios de otros clientes',
            perfiles.every((p) => p.tenant_id === null || p.tenant_id === A.tenant));

  console.log('\n[7] Limpieza');
  await limpia();
  const resto = await pg.control(
    'SELECT count(*)::int AS n FROM tenants WHERE slug IN ($1,$2)', [SLUG_A, SLUG_B]);
  comprueba('los clientes de prueba y todo lo suyo se han borrado en cascada',
            resto.rows[0].n === 0);

  console.log('\n%s  %d comprobaciones, %d fallos\n',
              fallos ? '✗ AISLAMIENTO ROTO' : '✓ aislamiento verificado', ok + fallos, fallos);
  await pg.close();
  process.exit(fallos ? 1 : 0);
})().catch(async (err) => {
  console.error('\n[test] error inesperado:', err.message);
  console.error(err.stack);
  try { await limpia(); await pg.close(); } catch { /* nada que hacer */ }
  process.exit(1);
});
