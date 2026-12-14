'use strict';
// =====================================================================
// Alta y gestion de clientes del SaaS. Alta GESTIONADA por el proveedor:
// no hay registro autoservicio, porque el hardware sale provisionado de
// fabrica y un cliente sin nodos no tiene nada que mirar.
//
//   node tools/tenant.js list
//   node tools/tenant.js new --slug=ajuntament-x --name="Ajuntament de X" \
//                            --admin=alguien@dominio.es [--deployment=managed|on_premise] \
//                            [--red=red-1] [--sitio="Monte Norte"]
//   node tools/tenant.js show --slug=ajuntament-x
//   node tools/tenant.js token issue --slug=ajuntament-x --red=red-1 --gateway=5 --label="Router 1"
//   node tools/tenant.js token revoke --id=<uuid>
//   node tools/tenant.js user add --slug=ajuntament-x --email=otro@dominio.es --rol=operator
//   node tools/tenant.js staff add --email=yo@example.org
//   node tools/tenant.js suspend --slug=ajuntament-x
//
// Las contrasenas y los tokens se ensenan UNA VEZ, aqui, y no se pueden
// recuperar. Se entregan al cliente por un canal por cliente: en el
// esquema anterior, retirarPasswordPorDefecto() imprimia contrasenas de
// TODOS los usuarios en el stdout compartido en cada arranque, o sea la
// contrasena de un cliente en el journald que ve el operador de todos.
// =====================================================================
const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '..', '.env') });
const crypto = require('crypto');
const fs = require('fs');
const pg = require('../server/pg');
const T = require('../server/tenants');

// --clave=valor y --bandera
const args = {};
for (const a of process.argv.slice(2)) {
  const m = /^--([a-zA-Z][\w-]*)(?:=(.*))?$/.exec(a);
  if (m) args[m[1]] = m[2] === undefined ? true : m[2];
}
const libres = process.argv.slice(2).filter((a) => !a.startsWith('--'));
const comando = libres[0] || 'help';
const sub = libres[1] || '';

function fin(msg) {
  console.error('[tenant] ' + msg);
  process.exit(1);
}

function passwordInicial() {
  // Larga y aleatoria. No hay contrasena por defecto en ninguna parte: la
  // anterior ('rcr') acabo escrita en el historial del repositorio.
  return crypto.randomBytes(15).toString('base64url');
}

function urlIngesta(slug) {
  const base = (process.env.PUBLIC_BASE_URL || `http://localhost:${process.env.PORT || 8080}`)
    .replace(/\/+$/, '');
  return `${base}/api/t/${slug}/ingest`;
}

// ---------------------------------------------------------------------
async function cmdList() {
  const filas = await T.listarTenants();
  if (!filas.length) return console.log('[tenant] no hay clientes dados de alta');
  console.log('');
  console.log('slug'.padEnd(26) + 'nombre'.padEnd(30) + 'estado'.padEnd(11) +
              'despliegue'.padEnd(13) + 'plan'.padEnd(10) + 'usuarios  credenciales');
  console.log('-'.repeat(109));
  for (const t of filas) {
    console.log(
      String(t.slug).padEnd(26) + String(t.name).slice(0, 29).padEnd(30) +
      String(t.status).padEnd(11) + String(t.deployment_profile).padEnd(13) +
      String(t.plan).padEnd(10) +
      String(t.usuarios).padStart(8) + String(t.credenciales).padStart(14)
    );
  }
  console.log('');
}

async function cmdNew() {
  const slug = args.slug;
  const name = args.name;
  const admin = args.admin;
  if (!slug || !name || !admin) {
    fin('hacen falta --slug, --name y --admin (correo del primer administrador)');
  }
  if (!/^[a-z0-9][a-z0-9-]{1,38}[a-z0-9]$/.test(slug)) {
    fin('slug invalido: minusculas, digitos y guiones, 3..40 caracteres.\n' +
        '         Va en la URL de ingesta provisionada en los nodos, asi que ' +
        'cambiarlo despues obliga a reprovisionar el hardware.');
  }
  if (await T.buscarTenant(slug)) fin(`ya existe un cliente con slug ${slug}`);

  const deploymentProfile = args.deployment || 'managed';
  if (!['managed', 'on_premise'].includes(deploymentProfile)) {
    fin('--deployment debe ser managed u on_premise');
  }

  const redSlug = args.red || 'red-1';
  const tenant = await T.crearTenant({
    slug, name,
    contactEmail: admin,
    plan: args.plan || 'piloto',
    deploymentProfile,
    // Ajustes operativos del cliente. offline_after_ms era global del
    // proceso (.env): un cliente con nodos solares que reportan cada 30 min
    // y otro a red que reporta cada 5 no pueden compartir umbral.
    settings: { offline_after_ms: Number(args['offline-ms'] || 900000) },
  });

  // Primer administrador. Si el correo ya existe como persona (un
  // instalador que trabaja para varios clientes), se le anade el rol en
  // lugar de crear una cuenta duplicada.
  let usuario = await T.usuarioPorEmail(admin);
  let pass = null;
  if (!usuario) {
    pass = passwordInicial();
    usuario = await T.crearUsuario({ email: admin, password: pass, displayName: args['admin-nombre'] || null });
  }
  await T.asignarRol({ userId: usuario.id, tenantId: tenant.id, role: 'owner' });

  // Sitio y red iniciales. Se crean DENTRO del contexto del cliente: las
  // tablas de datos de cliente rechazan una escritura sin tenant, y eso
  // vale tambien para el alta.
  // SIEMPRE se crea un emplazamiento, aunque no se pida: desde la migracion
  // 007 el sitio es el ambito de navegacion del panel y toda red tiene que
  // pertenecer a uno. Una red sin sitio seria una red cuyos postes no
  // aparecen bajo ningun emplazamiento, o sea invisibles en el panel.
  const nombreSitio = args.sitio || 'Emplazamiento principal';
  const slugSitio = String(nombreSitio).toLowerCase()
    .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 38) || 'principal';

  const dentro = await pg.withTenant(tenant.id, async (t) => {
    const sitio = await t.one(
      `INSERT INTO sites (tenant_id, slug, name, service_status)
       VALUES ($1,$2,$3,'commissioning') RETURNING id, slug, name`,
      [tenant.id, slugSitio, nombreSitio]);
    const red = await t.one(
      `INSERT INTO networks (tenant_id, site_id, slug, name, kind, protocol_version, region)
       VALUES ($1, $2, $3, $4, 'rcr-mesh', 3, $5) RETURNING id, slug`,
      [tenant.id, sitio.id, redSlug, args['red-nombre'] || 'Red 1', args.region || 'EU868']
    );
    return { sitioId: sitio.id, sitio, red };
  });

  // Credencial de ingesta POR GATEWAY. Con una credencial por router, la
  // credencial IDENTIFICA al emisor y la ingesta puede exigir que el
  // gatewayId del cuerpo coincida. Con un token compartido no se puede:
  // cualquiera que lo tenga habla en nombre de cualquier nodo, incluido
  // emitir el ALARM_CLEAR que apaga una alarma real.
  const gateways = String(args.gateways || '5,6')
    .split(',').map((s) => Number(s.trim())).filter((n) => Number.isInteger(n) && n > 0);
  const credenciales = [];
  for (const gw of gateways) {
    credenciales.push(await T.emitirCredencial({
      tenantId: tenant.id, networkId: dentro.red.id, nodeAddr: gw,
      label: `Router ${gw}`, byUserId: usuario.id,
    }));
  }

  await T.auditPlataforma({
    event: 'tenant_creado', tenantId: tenant.id, actorId: usuario.id, actorEmail: admin,
    detail: { slug, red: redSlug, gateways },
  });

  console.log('');
  console.log('='.repeat(74));
  console.log(' CLIENTE DADO DE ALTA');
  console.log('='.repeat(74));
  console.log(' nombre : %s', tenant.name);
  console.log(' slug   : %s', tenant.slug);
  console.log(' id     : %s', tenant.id);
  console.log(' red    : %s (%s)', dentro.red.slug, dentro.red.id);
  console.log(' sitio  : %s (%s)', dentro.sitio.name, dentro.sitio.slug);
  console.log('');
  console.log(' ACCESO AL PANEL');
  console.log('   usuario     : %s  (rol owner)', admin);
  if (pass) {
    console.log('   contrasena  : %s', pass);
    console.log('   * no se vuelve a mostrar; entregala por un canal privado');
  } else {
    console.log('   * esa persona ya tenia cuenta: se le ha dado el rol owner,');
    console.log('     su contrasena no cambia');
  }
  console.log('');
  console.log(' PROVISION DE LOS NODOS-ROUTER (set:prov desde la app, o el flasher)');
  console.log('   httpPostUrl : %s', urlIngesta(slug));
  for (const c of credenciales) {
    console.log('   ingestToken (gateway %d) : %s', c.node_addr, c.token);
  }
  console.log('   * un token por router: la credencial identifica al emisor.');
  console.log('   * no se vuelven a mostrar. Si se pierden: token issue / revoke.');
  console.log('='.repeat(74));
  console.log('');
}

async function cmdShow() {
  const t = await T.buscarTenant(args.slug || '');
  if (!t) fin('cliente no encontrado: usa --slug');
  const usuarios = await pg.control(
    `SELECT u.email, u.display_name, m.role, u.last_login_at, u.disabled_at
       FROM memberships m JOIN users u ON u.id = m.user_id
      WHERE m.tenant_id = $1 ORDER BY m.role, u.email`, [t.id]);
  const creds = await T.listarCredenciales(t.id);
  const dentro = await pg.withTenant(t.id, async (c) => ({
    redes: await c.all('SELECT slug, name, kind, protocol_version FROM networks ORDER BY slug'),
    nodos: await c.all(`SELECT n.node_addr, n.name, n.role, r.slug AS red,
                               s.last_seen, s.battery_pct
                          FROM nodes n JOIN networks r ON r.id = n.network_id
                          LEFT JOIN node_state s ON s.node_id = n.id
                         ORDER BY r.slug, n.node_addr`),
    eventos: await c.one(`SELECT count(*) FILTER (WHERE status = 'active') AS activos,
                                 count(*) AS total FROM events`),
  }), { readOnly: true });

  console.log('\n%s  (%s)\n  id %s · estado %s · plan %s', t.name, t.slug, t.id, t.status, t.plan);
  console.log('  ajustes: %s', JSON.stringify(t.settings));
  console.log('\n  PERSONAS');
  for (const u of usuarios.rows) {
    console.log('    %s  %s%s', String(u.role).padEnd(10), u.email,
                u.disabled_at ? '  [deshabilitado]' : '');
  }
  console.log('\n  REDES');
  for (const r of dentro.redes) console.log('    %s  %s  (%s v%s)', r.slug, r.name, r.kind, r.protocol_version);
  console.log('\n  NODOS (%d)', dentro.nodos.length);
  for (const n of dentro.nodos) {
    console.log('    %s/%s  %s  %s  bat %s  visto %s',
                n.red, String(n.node_addr).padEnd(3), String(n.role).padEnd(8),
                String(n.name).slice(0, 28).padEnd(29),
                n.battery_pct == null ? ' — ' : String(n.battery_pct).padStart(3),
                n.last_seen ? new Date(n.last_seen).toISOString().slice(0, 16).replace('T', ' ') : '—');
  }
  console.log('\n  EVENTOS: %s activos de %s en total', dentro.eventos.activos, dentro.eventos.total);
  console.log('\n  CREDENCIALES DE INGESTA');
  for (const c of creds) {
    console.log('    %s  gw %s  %s…  %s  usada %s', c.id,
                c.node_addr == null ? '—' : String(c.node_addr).padEnd(2),
                c.token_prefix, c.revoked_at ? 'REVOCADA' : 'activa  ',
                c.last_used_at ? new Date(c.last_used_at).toISOString().slice(0, 16).replace('T', ' ') : 'nunca');
  }
  console.log('\n  URL de ingesta: %s\n', urlIngesta(t.slug));
}

async function cmdToken() {
  if (sub === 'issue') {
    const t = await T.buscarTenant(args.slug || '');
    if (!t) fin('cliente no encontrado: usa --slug');
    const red = await pg.withTenant(t.id, (c) =>
      c.one('SELECT id FROM networks WHERE slug = $1', [args.red || 'red-1']), { readOnly: true });
    if (!red) fin(`ese cliente no tiene una red con slug ${args.red || 'red-1'}`);
    const gw = args.gateway ? Number(args.gateway) : null;
    if (args.gateway && !Number.isInteger(gw)) fin('--gateway debe ser el NODE_ID del router');
    const c = await T.emitirCredencial({
      tenantId: t.id, networkId: red.id, nodeAddr: gw,
      label: args.label || (gw ? `Router ${gw}` : 'credencial compartida'),
    });
    await T.auditPlataforma({ event: 'credencial_emitida', tenantId: t.id,
                              detail: { id: c.id, nodeAddr: gw, label: c.label } });
    console.log('\n  id          : %s', c.id);
    console.log('  httpPostUrl : %s', urlIngesta(t.slug));
    console.log('  ingestToken : %s', c.token);
    if (!gw) {
      console.log('\n  AVISO: sin --gateway la credencial NO identifica al emisor. Cualquiera');
      console.log('  que la tenga habla en nombre de cualquier nodo del cliente, incluido');
      console.log('  emitir el rearme que apaga una alarma real. Usa una por router.');
    }
    console.log('  * el token no se vuelve a mostrar\n');
    return;
  }
  if (sub === 'revoke') {
    if (!args.id) fin('hace falta --id (mira "show" para ver los ids)');
    // Revocar exige decir de que cliente es: sin ese filtro bastaba acertar un
    // uuid para dejar sin subida al despliegue de otro cliente.
    const deQuien = await T.tenantDeCredencial(args.id);
    if (!deQuien) fin('no existe ninguna credencial con ese id');
    const ok = await T.revocarCredencial(args.id, deQuien);
    await T.auditPlataforma({ event: 'credencial_revocada', detail: { id: args.id, ok } });
    console.log(ok ? '[tenant] credencial revocada' : '[tenant] no habia credencial activa con ese id');
    return;
  }
  fin('token issue | token revoke');
}

async function cmdUser() {
  if (sub !== 'add') fin('user add --slug=<cliente> --email=<correo> --rol=<rol>');
  const t = await T.buscarTenant(args.slug || '');
  if (!t) fin('cliente no encontrado: usa --slug');
  const rol = args.rol || 'viewer';
  if (!['owner', 'admin', 'operator', 'installer', 'viewer'].includes(rol)) {
    fin('rol invalido: owner | admin | operator | installer | viewer');
  }
  if (!args.email) fin('hace falta --email');
  let u = await T.usuarioPorEmail(args.email);
  let pass = null;
  if (!u) {
    pass = passwordInicial();
    u = await T.crearUsuario({ email: args.email, password: pass, displayName: args.nombre || null });
  }
  await T.asignarRol({ userId: u.id, tenantId: t.id, role: rol });
  await T.auditPlataforma({ event: 'rol_asignado', tenantId: t.id, actorEmail: args.email,
                            detail: { rol } });
  console.log('[tenant] %s es ahora %s en %s', u.email, rol, t.slug);
  if (pass) console.log('[tenant] contrasena inicial: %s  (no se vuelve a mostrar)', pass);
}

async function cmdStaff() {
  if (sub !== 'add') fin('staff add --email=<correo>');
  if (!args.email) fin('hace falta --email');
  let u = await T.usuarioPorEmail(args.email);
  let pass = null;
  if (!u) {
    pass = passwordInicial();
    u = await T.crearUsuario({ email: args.email, password: pass,
                               displayName: args.nombre || null, isProviderStaff: true });
  } else {
    await pg.control('UPDATE users SET is_provider_staff = true WHERE id = $1', [u.id]);
  }
  await T.auditPlataforma({ event: 'staff_proveedor', actorEmail: args.email, actorId: u.id });
  console.log('[tenant] %s es personal del proveedor', u.email);
  console.log('[tenant] Es el UNICO privilegio que cruza clientes: no lo reparta.');
  if (pass) console.log('[tenant] contrasena inicial: %s  (no se vuelve a mostrar)', pass);
}

async function cmdSuspend(activar) {
  const t = await T.buscarTenant(args.slug || '');
  if (!t) fin('cliente no encontrado: usa --slug');
  await pg.control(
    activar
      ? `UPDATE tenants SET status = 'active', suspended_at = NULL WHERE id = $1`
      : `UPDATE tenants SET status = 'suspended', suspended_at = now() WHERE id = $1`,
    [t.id]
  );
  await T.auditPlataforma({ event: activar ? 'tenant_reactivado' : 'tenant_suspendido',
                            tenantId: t.id });
  console.log('[tenant] %s: %s', t.slug, activar ? 'reactivado' : 'suspendido');
  if (!activar) {
    console.log('[tenant] Sus credenciales de ingesta dejan de resolver: los nodos');
    console.log('[tenant] recibiran 401 y NO se guardaran sus alarmas. Sus datos siguen ahi.');
  }
}

// ---------------------------------------------------------------------
// Export de UN cliente.
//
// Tres cosas que no son un lujo:
//
//  1. PORTABILIDAD. Un cliente que protege monte ajeno pregunta pronto si
//     puede llevarse lo suyo. Con base compartida la respuesta no puede ser
//     "copia tu fichero", asi que hay que escribir el export.
//  2. DERECHO DE SUPRESION. Antes de borrar un cliente hay que poder
//     entregarle lo que era suyo.
//  3. PROCEDENCIA. El fichero va SELLADO con el uuid y el slug del cliente:
//     un volcado suelto en un disco o en un correo sin dueno declarado es un
//     incidente esperando fecha.
//
// No se exportan secretos: ni hash de contrasena, ni hash de token de
// ingesta. De las credenciales sale su metadato (etiqueta, gateway, prefijo,
// fechas), que es lo que sirve para reconstruir el inventario.
// ---------------------------------------------------------------------
async function cmdExport() {
  const t = await T.buscarTenant(args.slug || '');
  if (!t) fin('cliente no encontrado: usa --slug');

  const conTelemetria = !args['sin-telemetria'];
  const conLog = !args['sin-log'];
  const version = await pg.versionEsquema();

  const personas = await pg.control(
    `SELECT u.email, u.display_name, m.role, m.created_at
       FROM memberships m JOIN users u ON u.id = m.user_id
      WHERE m.tenant_id = $1 ORDER BY u.email`, [t.id]);
  const credenciales = (await T.listarCredenciales(t.id)).map((c) => ({
    label: c.label, node_addr: c.node_addr, token_prefix: c.token_prefix,
    created_at: c.created_at, last_used_at: c.last_used_at, revoked_at: c.revoked_at,
  }));

  const datos = await pg.withTenant(t.id, async (c) => ({
    sites: await c.all('SELECT name, notes, created_at FROM sites ORDER BY name'),
    networks: await c.all(
      `SELECT r.slug, r.name, r.kind, r.protocol_version, r.region, r.settings,
              s.name AS site, r.created_at
         FROM networks r LEFT JOIN sites s ON s.id = r.site_id ORDER BY r.slug`),
    nodes: await c.all(
      `SELECT r.slug AS network, n.node_addr, n.name, n.role, p.slug AS profile,
              n.lat, n.lon, n.alt_m, n.tower_m, n.notes, n.status, n.created_at
         FROM nodes n JOIN networks r ON r.id = n.network_id
         LEFT JOIN device_profiles p ON p.id = n.profile_id
        ORDER BY r.slug, n.node_addr`),
    cameras: await c.all(
      `SELECT r.slug AS network, n.node_addr, cam.camera_id, cam.label, cam.azimuth_deg,
              cam.tilt_deg, cam.fov_h_deg, cam.fov_v_deg, cam.res_x, cam.res_y,
              cam.ground_alt_m, cam.calib_version, cam.calibrated_at
         FROM cameras cam JOIN nodes n ON n.id = cam.node_id
         JOIN networks r ON r.id = n.network_id
        ORDER BY r.slug, n.node_addr, cam.camera_id`),
    node_state: await c.all(
      `SELECT r.slug AS network, n.node_addr, s.last_seen, s.last_telemetry, s.battery_pct,
              s.last_rssi_dbm, s.gateway_addr, s.duty_remaining_s, s.duty_permille, s.state
         FROM node_state s JOIN nodes n ON n.id = s.node_id
         JOIN networks r ON r.id = n.network_id
        ORDER BY r.slug, n.node_addr`),
    events: await c.all(
      `SELECT r.slug AS network, n.node_addr, e.source_event_id, e.dedup_epoch, e.kind,
              e.severity, e.status, e.simulated, e.flags, e.first_seen, e.last_seen,
              e.deliveries, e.gateways, e.hops, e.rssi, e.snr, e.duty_remaining_s, e.payload,
              f.camera_id, f.alarm_type, f.pixel_x, f.pixel_y, f.max_temp_c,
              f.fire_lat, f.fire_lon, f.fire_dist_m, f.fire_bearing, f.fire_unc_m,
              f.calib_version, f.optical_axis_only
         FROM events e JOIN nodes n ON n.id = e.node_id
         JOIN networks r ON r.id = n.network_id
         LEFT JOIN fire_estimates f ON f.event_id = e.id
        ORDER BY e.first_seen`),
    usage_daily: await c.all(
      'SELECT day, uplinks, events_new, rejected FROM usage_daily ORDER BY day'),
    audit_log: await c.all(
      'SELECT ts, event, actor_email, ip, detail FROM audit_log ORDER BY ts'),
    telemetry_samples: conTelemetria ? await c.all(
      `SELECT r.slug AS network, n.node_addr, s.ts, s.gateway_addr, s.rssi, s.snr, s.payload
         FROM telemetry_samples s JOIN nodes n ON n.id = s.node_id
         JOIN networks r ON r.id = n.network_id
        ORDER BY s.ts`) : '(omitida con --sin-telemetria)',
    uplink_log: conLog ? await c.all(
      `SELECT received_at, node_addr, gateway_addr, msg_type, msg_id, transport,
              accepted, reject_reason, body
         FROM uplink_log ORDER BY received_at`) : '(omitido con --sin-log)',
  }), { readOnly: true });

  const sello = {
    tenant_id: t.id,
    tenant_slug: t.slug,
    tenant_name: t.name,
    plan: t.plan,
    settings: t.settings,
    exportado_en: new Date().toISOString(),
    version_esquema: version,
    herramienta: 'tools/tenant.js export',
    aviso: 'Datos de UN cliente de la plataforma LoRa. No contiene secretos ' +
           '(ni contrasenas ni tokens de ingesta). Es informacion de ' +
           'infraestructura de un tercero: tratala como tal.',
  };

  const nombre = args.salida ||
    `export-${t.slug}-${new Date().toISOString().slice(0, 10)}.json`;
  const destino = path.resolve(nombre);
  fs.writeFileSync(destino, JSON.stringify({
    meta: sello,
    personas: personas.rows,
    credenciales_de_ingesta: credenciales,
    datos,
  }, null, 1) + '\n');

  await T.auditPlataforma({
    event: 'tenant_exportado', tenantId: t.id,
    detail: { fichero: path.basename(destino), conTelemetria, conLog },
  });

  const cuenta = (v) => (Array.isArray(v) ? v.length : v);
  console.log('\n[tenant] exportado %s -> %s', t.slug, destino);
  console.log('[tenant]   sitios %s · redes %s · nodos %s · camaras %s',
              cuenta(datos.sites), cuenta(datos.networks), cuenta(datos.nodes),
              cuenta(datos.cameras));
  console.log('[tenant]   eventos %s · muestras %s · uplinks %s · auditoria %s',
              cuenta(datos.events), cuenta(datos.telemetry_samples),
              cuenta(datos.uplink_log), cuenta(datos.audit_log));
  console.log('[tenant]   personas %d · credenciales %d (sin secretos)',
              personas.rowCount, credenciales.length);
  console.log('[tenant]   sellado con el uuid del cliente: %s', t.id);
  console.log('[tenant] Es un fichero de datos de infraestructura de un tercero:');
  console.log('[tenant] entregalo por un canal privado y no lo dejes en un disco suelto.\n');
}

function ayuda() {
  console.log(`
Gestion de clientes del SaaS LoRa (alta gestionada por el proveedor).

  list                                    clientes dados de alta
  new    --slug= --name= --admin=         alta completa: cliente + owner + red + tokens
         [--red=red-1] [--sitio=]  [--gateways=5,6] [--plan=] [--offline-ms=]
  show   --slug=                          ficha completa de un cliente
  token  issue  --slug= [--red=] [--gateway=] [--label=]
  token  revoke --id=
  user   add    --slug= --email= [--rol=viewer]
  staff  add    --email=                  personal del proveedor (cruza clientes)
  export --slug= [--salida=fichero.json] [--sin-telemetria] [--sin-log]
  suspend --slug=   /   resume --slug=

Las contrasenas y los tokens se muestran UNA vez y no se pueden recuperar.
`);
}

(async () => {
  await pg.checkRole();
  switch (comando) {
    case 'list':    await cmdList(); break;
    case 'new':     await cmdNew(); break;
    case 'show':    await cmdShow(); break;
    case 'token':   await cmdToken(); break;
    case 'user':    await cmdUser(); break;
    case 'staff':   await cmdStaff(); break;
    case 'export':  await cmdExport(); break;
    case 'suspend': await cmdSuspend(false); break;
    case 'resume':  await cmdSuspend(true); break;
    default:        ayuda();
  }
  await pg.close();
})().catch(async (err) => {
  console.error('[tenant] error:', err.message);
  if (err.code === '23505') console.error('[tenant] (ya existe algo con esa clave)');
  try { await pg.close(); } catch { /* nada */ }
  process.exit(1);
});
