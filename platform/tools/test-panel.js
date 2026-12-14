'use strict';
// =====================================================================
// Prueba de regresion del API del panel y de la MATRIZ DE ROLES.
//
// Habla HTTP como lo haria el navegador (y la app de campo): se autentica,
// pide /api/overview, acusa una alerta, escribe la ficha de un nodo. Crea
// sus propias cuentas de usar y tirar en clientes de usar y tirar, y las
// borra al terminar: no toca ninguna cuenta ni ningun cliente real.
//
// Cubre lo que las otras dos suites no ven:
//
//  · que la sesion esta ATADA A UN CLIENTE, y que con el token de un
//    cliente no se ve nada del otro aunque las tablas sean compartidas
//  · la matriz de roles: quien puede acusar una alarma y quien puede mover
//    un poste de sitio. Mover un poste sube calib_version de todas sus
//    camaras, o sea que cambia DONDE cree la plataforma que estan los
//    fuegos: no puede poder hacerlo un rol de solo lectura
//  · que el cambio de cliente emite OTRO token y no reutiliza el anterior
//  · la forma del payload que consume public/js/dashboard.js
//
// Requiere el servidor arrancado (npm start).
// =====================================================================
const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '..', '.env') });
const crypto = require('crypto');
const pg = require('../server/pg');
const T = require('../server/tenants');

const PORT = process.env.PORT || 8080;
const BASE = `http://localhost:${PORT}`;
const SLUG_A = 'zzz-prueba-panel-a';
const SLUG_B = 'zzz-prueba-panel-b';
const DOMINIO = 'zzz-prueba-panel.invalid';

let ok = 0;
let fallos = 0;

function comprueba(nombre, cond, detalle) {
  if (cond) { ok++; console.log('  ok   · %s', nombre); }
  else { fallos++; console.error('  FALLO· %s%s', nombre, detalle !== undefined ? ' → ' + detalle : ''); }
}

// --- cliente HTTP con token de sesion --------------------------------
async function api(metodo, ruta, { token = null, cuerpo = null } = {}) {
  const h = { 'Content-Type': 'application/json' };
  if (token) h.Authorization = 'Bearer ' + token;
  const res = await fetch(BASE + ruta, {
    method: metodo, headers: h,
    body: cuerpo === null ? undefined : JSON.stringify(cuerpo),
  });
  let body = null;
  try { body = await res.json(); } catch { /* sin cuerpo */ }
  return { status: res.status, body };
}

async function login(email, password, tenant) {
  const r = await api('POST', '/api/auth/login', { cuerpo: { email, password, tenant } });
  return r;
}

// --- siembra ---------------------------------------------------------
// Contrasena aleatoria por ejecucion, y solo vive en memoria de esta
// prueba: no se escribe en ningun fichero ni se reutiliza.
function pass() { return crypto.randomBytes(18).toString('base64url'); }

async function siembra(slug, roles) {
  const t = await T.crearTenant({ slug, name: 'Cliente de prueba ' + slug });
  const cuentas = {};
  for (const rol of roles) {
    const email = `${rol}@${slug}.${DOMINIO}`;
    const clave = pass();
    const u = await T.crearUsuario({ email, password: clave });
    await T.asignarRol({ userId: u.id, tenantId: t.id, role: rol });
    cuentas[rol] = { email, clave, id: u.id };
  }

  const dentro = await pg.withTenant(t.id, async (c) => {
    // Desde la migracion 007 toda red pertenece a un emplazamiento.
    const sitio = await c.one(
      `INSERT INTO sites (tenant_id, slug, name) VALUES ($1,'principal','Principal')
       RETURNING id`, [t.id]);
    const red = await c.one(
      `INSERT INTO networks (tenant_id, site_id, slug, name, kind, protocol_version)
       VALUES ($1,$2,'red-1','Red 1','rcr-mesh',3) RETURNING id`, [t.id, sitio.id]);
    const perfil = await c.one(
      `SELECT id FROM device_profiles WHERE slug='rcr-camara-termica' AND tenant_id IS NULL`);
    const nodo = await c.one(
      `INSERT INTO nodes (tenant_id, network_id, node_addr, profile_id, name, role,
                          lat, lon, alt_m, tower_m)
       VALUES ($1,$2,2,$3,$4,'sensor',41.4240,2.1125,380,15) RETURNING id`,
      [t.id, red.id, perfil.id, 'Poste de ' + slug]);
    await c.query(
      `INSERT INTO cameras (tenant_id, node_id, camera_id, label, azimuth_deg, tilt_deg,
                            fov_h_deg, fov_v_deg, res_x, res_y)
       VALUES ($1,$2,3,'Cam 3',180,4,37.5,28.1,384,288)`, [t.id, nodo.id]);
    await c.query(
      `INSERT INTO node_state (node_id, tenant_id, last_seen, battery_pct, duty_remaining_s)
       VALUES ($1,$2,now(),91,316)`, [nodo.id, t.id]);
    // Alerta activa, para tener algo que acusar.
    const ev = await c.one(
      `INSERT INTO events (tenant_id, node_id, source_event_id, dedup_epoch, kind, severity,
                           gateways, flags)
       VALUES ($1,$2,42,0,'fire-alarm','critical','{5,6}',33) RETURNING id`, [t.id, nodo.id]);
    await c.query(
      `INSERT INTO fire_estimates (event_id, tenant_id, camera_id, alarm_type, pixel_x, pixel_y,
                                   max_temp_c, fire_lat, fire_lon, fire_dist_m, fire_bearing,
                                   fire_unc_m, calib_version)
       VALUES ($1,$2,3,1,220,170,87.5,41.4130,2.1120,1200,180,95,1)`, [ev.id, t.id]);
    return { red: red.id, nodo: nodo.id, evento: ev.id };
  });
  return { id: t.id, slug, cuentas, ...dentro };
}

async function limpia() {
  await pg.control('DELETE FROM tenants WHERE slug IN ($1,$2)', [SLUG_A, SLUG_B]);
  await pg.control('DELETE FROM users WHERE email LIKE $1', ['%' + DOMINIO]);
}

(async () => {
  try {
    const s = await fetch(`${BASE}/healthz`);
    if (!s.ok) throw new Error('healthz ' + s.status);
  } catch (err) {
    console.error('[test] el servidor no responde en %s (%s). Arrancalo con npm start.',
                  BASE, err.message);
    process.exit(1);
  }
  await pg.checkRole();
  await limpia();

  console.log('\n[1] Siembra: dos clientes, cinco roles en el primero');
  const A = await siembra(SLUG_A, ['owner', 'admin', 'operator', 'installer', 'viewer']);
  const B = await siembra(SLUG_B, ['owner']);
  comprueba('los dos clientes tienen su nodo 2 y su evento 42', A.nodo !== B.nodo);

  // -------------------------------------------------------------------
  console.log('\n[2] Login y sesion atada a un cliente');
  const rOwner = await login(A.cuentas.owner.email, A.cuentas.owner.clave);
  comprueba('login con un solo cliente entra directo y devuelve token',
            rOwner.status === 200 && !!rOwner.body.token, String(rOwner.status));
  comprueba('la respuesta dice de que cliente es la sesion',
            rOwner.body.tenant && rOwner.body.tenant.slug === SLUG_A,
            JSON.stringify(rOwner.body.tenant));
  const tokenA = rOwner.body.token;

  const mal = await login(A.cuentas.owner.email, 'contrasena-que-no-es');
  comprueba('contrasena incorrecta → 401', mal.status === 401, String(mal.status));

  const cruzado = await login(A.cuentas.owner.email, A.cuentas.owner.clave, SLUG_B);
  comprueba('pedir un cliente del que no eres miembro → 403', cruzado.status === 403,
            String(cruzado.status));

  const me = await api('GET', '/api/auth/me', { token: tokenA });
  comprueba('/api/auth/me devuelve el cliente y el rol',
            me.body.tenant.slug === SLUG_A && me.body.role === 'owner',
            JSON.stringify({ t: me.body.tenant, r: me.body.role }));
  const carteraA = await api('GET', '/api/auth/portfolio', { token: tokenA });
  comprueba('la cartera solo enumera clientes a los que la persona tiene acceso',
            carteraA.status === 200 && carteraA.body.clients.length === 1 &&
            carteraA.body.clients[0].slug === SLUG_A,
            JSON.stringify(carteraA.body));
  comprueba('la cartera trae los emplazamientos resumidos sin mezclar tenants',
            carteraA.body.clients[0].counts.sites === 1 &&
            carteraA.body.clients[0].sites[0].slug === 'principal',
            JSON.stringify(carteraA.body.clients[0]));

  // -------------------------------------------------------------------
  console.log('\n[3] El panel solo ve lo de su cliente');
  const ov = await api('GET', '/api/overview', { token: tokenA });
  comprueba('/api/overview responde 200', ov.status === 200, String(ov.status));
  comprueba('ve UN nodo, el suyo', ov.body.nodes.length === 1,
            JSON.stringify(ov.body.nodes.map((n) => n.name)));
  comprueba('y es el suyo, no el del otro cliente',
            ov.body.nodes[0].name === 'Poste de ' + SLUG_A, ov.body.nodes[0].name);
  comprueba('ve UNA alerta activa', ov.body.alerts.length === 1);
  comprueba('la respuesta dice de que cliente es',
            ov.body.tenant && ov.body.tenant.slug === SLUG_A);

  // Forma del payload: es el contrato con public/js/dashboard.js.
  const n = ov.body.nodes[0];
  comprueba('el nodo trae el NODE_ID como id (lo que ve el operador)', n.id === 2, String(n.id));
  comprueba('y su uuid aparte', pg.UUID_RE.test(n.uuid || ''), String(n.uuid));
  comprueba('el rol del nodo es texto, no un entero del firmware', n.role === 'sensor', n.role);
  comprueba('trae el perfil de dispositivo', n.profile === 'rcr-camara-termica', n.profile);
  comprueba('trae la red a la que pertenece', n.network === 'red-1', n.network);
  comprueba('trae el presupuesto de emision restante', n.status.duty_remaining_s === 316,
            String(n.status.duty_remaining_s));
  comprueba('trae sus camaras con la calibracion', n.cameras.length === 1 &&
            n.cameras[0].azimuth_deg === 180, JSON.stringify(n.cameras));
  const a = ov.body.alerts[0];
  comprueba('la alerta trae el id como uuid (no un entero enumerable)',
            pg.UUID_RE.test(a.id), String(a.id));
  comprueba('trae el nodo de origen resuelto', a.node && a.node.name === 'Poste de ' + SLUG_A);
  comprueba('y el foco estimado', a.fire_lat != null && a.fire_unc_m != null,
            `${a.fire_lat} ±${a.fire_unc_m}`);

  // Umbrales de contacto: la app Android depende de ESTOS nombres exactos
  // (deriva su estado DELAYED de ellos). Sin ajuste explicito del cliente,
  // el refresco esperado es un tercio del umbral de caida.
  comprueba('el payload trae el umbral de refresco global (contrato con la app)',
            typeof ov.body.refreshAfterMs === 'number' &&
            ov.body.refreshAfterMs === Math.floor(ov.body.offlineAfterMs / 3),
            `${ov.body.refreshAfterMs} vs ${ov.body.offlineAfterMs}/3`);
  comprueba('cada nodo trae sus umbrales efectivos',
            n.status.offline_after_ms > 0 &&
            n.status.refresh_after_ms === Math.floor(n.status.offline_after_ms / 3),
            `${n.status.refresh_after_ms} vs ${n.status.offline_after_ms}/3`);

  const nodos = await api('GET', '/api/nodes', { token: tokenA });
  comprueba('/api/nodes tambien esta acotado al cliente', nodos.body.length === 1);
  const redes = await api('GET', '/api/networks', { token: tokenA });
  comprueba('/api/networks devuelve solo sus redes', redes.body.networks.length === 1);

  // node_addr solo es unico dentro de la red. Se crea fugazmente otra red
  // con otro nodo 2 para comprobar que la alarma del primero no pinta ambos
  // postes en rojo. Antes /api/overview indexaba por el entero origin_id.
  const colision = await pg.withTenant(A.id, async (c) => {
    // La siembra general deja el nodo como planificado. Para esta regresion
    // concreta debe estar activo: saludNodo muestra "planificado" antes que
    // "alarma", porque un evento insertado a mano no equivale a un uplink.
    await c.query(
      `UPDATE nodes SET status = 'active', activated_at = now() WHERE id = $1`,
      [A.nodo]);
    const sitio = await c.one(
      `INSERT INTO sites (tenant_id, slug, name)
       VALUES ($1,'colision','Colision') RETURNING id`, [A.id]);
    const red = await c.one(
      `INSERT INTO networks (tenant_id, site_id, slug, name, kind, protocol_version)
       VALUES ($1,$2,'red-colision','Red colision','rcr-mesh',3) RETURNING id`,
      [A.id, sitio.id]);
    const nodo = await c.one(
      `INSERT INTO nodes (tenant_id, network_id, node_addr, name, role, status,
                          activated_at, lat, lon)
       VALUES ($1,$2,2,'Nodo 2 sin alarma','sensor','active',now(),41.425,2.113)
       RETURNING id`, [A.id, red.id]);
    await c.query(
      `INSERT INTO node_state (node_id, tenant_id, last_seen, battery_pct)
       VALUES ($1,$2,now(),90)`, [nodo.id, A.id]);
    return { sitio: sitio.id, red: red.id };
  });
  const ovColision = await api('GET', '/api/overview', { token: tokenA });
  const original = ovColision.body.nodes.find((x) => x.network === 'red-1' && x.id === 2);
  const repetido = ovColision.body.nodes.find((x) => x.network === 'red-colision' && x.id === 2);
  comprueba('una alarma identifica el poste por UUID, no solo por node_addr',
            original && original.level === 'alarm' && repetido && repetido.level !== 'alarm',
            JSON.stringify((ovColision.body.nodes || []).map((x) =>
              ({ network: x.network, id: x.id, level: x.level }))));
  await pg.withTenant(A.id, async (c) => {
    await c.query('DELETE FROM networks WHERE id = $1', [colision.red]);
    await c.query('DELETE FROM sites WHERE id = $1', [colision.sitio]);
  });

  // -------------------------------------------------------------------
  console.log('\n[4] Matriz de roles');
  const tokens = { owner: tokenA };
  for (const rol of ['admin', 'operator', 'installer', 'viewer']) {
    const r = await login(A.cuentas[rol].email, A.cuentas[rol].clave);
    tokens[rol] = r.body.token;
    if (!r.body.token) comprueba(`login de ${rol}`, false, String(r.status));
  }

  // Acusar una alarma: la saca del panel (overview filtra por activa), asi
  // que un rol de solo lectura no puede poder hacerlo.
  const puedeAcusar = { owner: true, admin: true, operator: true,
                        installer: false, viewer: false };
  for (const [rol, deberia] of Object.entries(puedeAcusar)) {
    const r = await api('POST', `/api/alerts/${A.evento}/ack`, { token: tokens[rol] });
    // 404 = la alerta ya no estaba activa (la acuso un rol anterior): eso
    // tambien cuenta como "se le permitio intentarlo".
    const permitido = r.status !== 403;
    comprueba(`${rol.padEnd(9)} ${deberia ? 'PUEDE' : 'no puede'} acusar una alarma`,
              permitido === deberia, `${r.status}`);
  }

  // Mover un poste sube calib_version de TODAS sus camaras: cambia donde
  // cree la plataforma que estan los fuegos.
  const puedeFicha = { owner: true, admin: true, operator: true,
                       installer: true, viewer: false };
  for (const [rol, deberia] of Object.entries(puedeFicha)) {
    const r = await api('PUT', '/api/nodes/2', {
      token: tokens[rol],
      cuerpo: { name: 'Poste de ' + SLUG_A, lat: 41.4240, lon: 2.1125, altM: 380, towerM: 15 },
    });
    comprueba(`${rol.padEnd(9)} ${deberia ? 'PUEDE' : 'no puede'} escribir la ficha de un nodo`,
              (r.status !== 403) === deberia, `${r.status}`);
  }

  // La app manda como name el "nombre del emplazamiento" de la placa: no
  // puede renombrar en el inventario un nodo que ya existe.
  const r = await api('PUT', '/api/nodes/2', {
    token: tokens.installer,
    cuerpo: { name: 'Caseta', lat: 41.4241, lon: 2.1126, altM: 380, towerM: 15 },
  });
  const ficha = await pg.withTenant(A.id, (c) =>
    c.one('SELECT name, lat FROM nodes WHERE node_addr = 2'), { readOnly: true });
  comprueba('la ficha desde la app mueve el nodo pero NO le cambia el nombre',
            r.status === 200 && ficha.name === 'Poste de ' + SLUG_A && ficha.lat === 41.4241,
            JSON.stringify(ficha));

  const aud = await api('GET', '/api/audit', { token: tokens.viewer });
  comprueba('un viewer no puede leer la auditoria del cliente', aud.status === 403,
            String(aud.status));
  const cred = await api('GET', '/api/ingest-credentials', { token: tokens.operator });
  comprueba('un operator no puede listar las credenciales de ingesta', cred.status === 403,
            String(cred.status));
  const credAdmin = await api('GET', '/api/ingest-credentials', { token: tokens.admin });
  comprueba('un admin si puede, y NUNCA sale el token en claro',
            credAdmin.status === 200 &&
            credAdmin.body.credentials.every((c) => !('token' in c) && !('token_hash' in c)),
            JSON.stringify(credAdmin.body).slice(0, 80));
  const prov = await api('GET', '/api/admin/tenants', { token: tokens.owner });
  comprueba('ni el owner de un cliente ve la lista de clientes del proveedor',
            prov.status === 403, String(prov.status));

  // -------------------------------------------------------------------
  console.log('\n[5] El IDOR entre clientes, por HTTP');
  const idor = await api('POST', `/api/alerts/${B.evento}/ack`, { token: tokens.owner });
  comprueba('acusar por su uuid exacto la alerta del OTRO cliente → 404, no 200',
            idor.status === 404, String(idor.status));
  const sigue = await pg.withTenant(B.id, (c) =>
    c.one('SELECT status FROM events WHERE id = $1', [B.evento]), { readOnly: true });
  comprueba('y la alerta del otro cliente sigue activa', sigue.status === 'active',
            sigue.status);

  // -------------------------------------------------------------------
  console.log('\n[6] Una persona en dos clientes: eleccion y cambio');
  const clave = pass();
  const doble = await T.crearUsuario({ email: 'doble@' + DOMINIO, password: clave });
  await T.asignarRol({ userId: doble.id, tenantId: A.id, role: 'operator' });
  await T.asignarRol({ userId: doble.id, tenantId: B.id, role: 'viewer' });

  const sinElegir = await login('doble@' + DOMINIO, clave);
  comprueba('con acceso a dos clientes, el login NO entrega token',
            sinElegir.status === 200 && sinElegir.body.needsTenant === true &&
            !sinElegir.body.token, JSON.stringify(sinElegir.body).slice(0, 90));
  comprueba('y devuelve la lista de clientes con su rol en cada uno',
            (sinElegir.body.tenants || []).length === 2,
            JSON.stringify(sinElegir.body.tenants));

  const eligeA = await login('doble@' + DOMINIO, clave, SLUG_A);
  comprueba('eligiendo cliente si entrega token', !!eligeA.body.token);
  comprueba('con el rol de ESE cliente (operator)', eligeA.body.role === 'operator',
            eligeA.body.role);

  const carteraDoble = await api('GET', '/api/auth/portfolio', { token: eligeA.body.token });
  comprueba('un gestor ve en la cartera sus dos clientes, cada uno con sus sitios',
            carteraDoble.status === 200 && carteraDoble.body.clients.length === 2 &&
            carteraDoble.body.clients.every((c) => c.sites.length === 1),
            JSON.stringify(carteraDoble.body));

  const cambio = await api('POST', '/api/auth/switch',
                           { token: eligeA.body.token, cuerpo: { tenant: SLUG_B } });
  comprueba('cambiar de cliente emite OTRO token', cambio.status === 200 &&
            cambio.body.token && cambio.body.token !== eligeA.body.token);
  comprueba('y con el rol del cliente nuevo (viewer)', cambio.body.role === 'viewer',
            cambio.body.role);

  const enB = await api('GET', '/api/overview', { token: cambio.body.token });
  comprueba('el token nuevo ve los datos de B', enB.body.nodes.length === 1 &&
            enB.body.nodes[0].name === 'Poste de ' + SLUG_B, enB.body.nodes[0].name);
  const enAViejo = await api('GET', '/api/overview', { token: eligeA.body.token });
  comprueba('el token viejo sigue viendo A (esta atado a su cliente)',
            enAViejo.body.nodes[0].name === 'Poste de ' + SLUG_A,
            enAViejo.body.nodes[0].name);

  // -------------------------------------------------------------------
  console.log('\n[7] Revocacion de sesion');
  const salir = await api('POST', '/api/auth/logout', { token: tokens.admin });
  comprueba('el logout responde ok', salir.status === 200);
  const tras = await api('GET', '/api/overview', { token: tokens.admin });
  comprueba('y el token deja de valer YA (no dentro de 12 h)', tras.status === 401,
            String(tras.status));

  await T.quitarRol({ userId: A.cuentas.operator.id, tenantId: A.id });
  const sinRol = await api('GET', '/api/overview', { token: tokens.operator });
  comprueba('quitar el rol tiene efecto inmediato sobre la sesion abierta',
            sinRol.status === 403, String(sinRol.status));

  await pg.control(`UPDATE tenants SET status = 'suspended' WHERE id = $1`, [A.id]);
  const suspendido = await api('GET', '/api/overview', { token: tokens.owner });
  comprueba('suspender el cliente corta el acceso a su panel', suspendido.status === 403,
            String(suspendido.status));

  console.log('\n[8] Limpieza');
  await limpia();
  const resto = await pg.control(
    `SELECT (SELECT count(*) FROM tenants WHERE slug IN ($1,$2))::int AS t,
            (SELECT count(*) FROM users WHERE email LIKE $3)::int AS u`,
    [SLUG_A, SLUG_B, '%' + DOMINIO]);
  comprueba('clientes y cuentas de prueba borrados',
            resto.rows[0].t === 0 && resto.rows[0].u === 0, JSON.stringify(resto.rows[0]));

  console.log('\n%s  %d comprobaciones, %d fallos\n',
              fallos ? '✗ EL PANEL O LOS ROLES HAN CAMBIADO' : '✓ panel y roles verificados',
              ok + fallos, fallos);
  await pg.close();
  process.exit(fallos ? 1 : 0);
})().catch(async (err) => {
  console.error('\n[test] error inesperado:', err.message);
  console.error(err.stack);
  try { await limpia(); await pg.close(); } catch { /* nada */ }
  process.exit(1);
});
