'use strict';
// =====================================================================
// Regresion del modelo de avisos y escalado.
//
// Comprueba configuracion por roles, aislamiento entre clientes, encolado
// idempotente y supresion al acusar. El transporte externo no se simula:
// esta suite verifica la parte que no puede perderse aunque el worker caiga,
// que es la cola durable dentro de la transaccion de la alarma.
// =====================================================================
const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '..', '.env') });
const crypto = require('crypto');
const pg = require('../server/pg');
const T = require('../server/tenants');
const alerting = require('../server/alerting');

const BASE = `http://localhost:${process.env.PORT || 8080}`;
const SLUG_A = 'zzz-prueba-alerting-a';
const SLUG_B = 'zzz-prueba-alerting-b';
const DOMINIO = 'zzz-prueba-alerting.invalid';
let ok = 0;
let fallos = 0;

function comprueba(nombre, cond, detalle) {
  if (cond) { ok++; console.log('  ok   · %s', nombre); }
  else { fallos++; console.error('  FALLO· %s%s', nombre,
    detalle === undefined ? '' : ' → ' + detalle); }
}

async function api(method, route, { token, body } = {}) {
  const headers = {};
  if (token) headers.Authorization = 'Bearer ' + token;
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  const res = await fetch(BASE + route, {
    method, headers, body: body === undefined ? undefined : JSON.stringify(body),
  });
  let json = null;
  try { json = await res.json(); } catch { /* sin cuerpo */ }
  return { status: res.status, body: json };
}

function pass() { return crypto.randomBytes(18).toString('base64url'); }

async function alta(slug) {
  const tenant = await T.crearTenant({ slug, name: 'Cliente avisos ' + slug });
  const cuentas = {};
  for (const role of ['admin', 'viewer']) {
    const email = `${role}@${slug}.${DOMINIO}`;
    const password = pass();
    const user = await T.crearUsuario({ email, password });
    await T.asignarRol({ userId: user.id, tenantId: tenant.id, role });
    const login = await api('POST', '/api/auth/login', { body: { email, password } });
    cuentas[role] = { id: user.id, token: login.body && login.body.token };
  }
  const data = await pg.withTenant(tenant.id, async (t) => {
    const site = await t.one(
      `INSERT INTO sites (tenant_id,slug,name,service_status)
       VALUES ($1,'principal','Principal','operational') RETURNING id`, [tenant.id]);
    const network = await t.one(
      `INSERT INTO networks (tenant_id,site_id,slug,name,kind,protocol_version)
       VALUES ($1,$2,'red-1','Red 1','rcr-mesh',3) RETURNING id`, [tenant.id, site.id]);
    const profile = await t.one(
      `SELECT id FROM device_profiles WHERE tenant_id IS NULL AND slug='rcr-camara-termica'`);
    const node = await t.one(
      `INSERT INTO nodes (tenant_id,network_id,node_addr,profile_id,name,role,status)
       VALUES ($1,$2,1,$3,'Poste 1','sensor','active') RETURNING id`,
      [tenant.id, network.id, profile.id]);
    return { site: site.id, node: node.id };
  });
  return { ...tenant, cuentas, ...data };
}

async function limpia() {
  await pg.control('DELETE FROM tenants WHERE slug IN ($1,$2)', [SLUG_A, SLUG_B]);
  await pg.control('DELETE FROM users WHERE email LIKE $1', ['%' + DOMINIO]);
}

(async () => {
  try {
    const h = await fetch(BASE + '/healthz');
    if (!h.ok) throw new Error('healthz ' + h.status);
  } catch (err) {
    console.error('[test] el servidor no responde en %s (%s)', BASE, err.message);
    process.exit(1);
  }
  await limpia();
  try {
    console.log('\n[1] Clientes, roles y perfil de despliegue');
    const A = await alta(SLUG_A);
    const B = await alta(SLUG_B);
    comprueba('los clientes nuevos nacen como servicio gestionado',
              A.deployment_profile === 'managed' && B.deployment_profile === 'managed');

    console.log('\n[2] Canales: validacion y permisos');
    const denegado = await api('POST', '/api/notification-channels', {
      token: A.cuentas.viewer.token,
      body: { name: 'Guardia', kind: 'email', target: 'guardia@example.invalid' },
    });
    comprueba('viewer no configura canales', denegado.status === 403, denegado.status);
    const inseguro = await api('POST', '/api/notification-channels', {
      token: A.cuentas.admin.token,
      body: { name: 'Webhook', kind: 'webhook', target: 'http://example.invalid/a?token=x' },
    });
    comprueba('webhook sin HTTPS o con secreto en query se rechaza', inseguro.status === 400,
              inseguro.status);
    const canalA = await api('POST', '/api/notification-channels', {
      token: A.cuentas.admin.token,
      body: { name: 'Guardia forestal', kind: 'email', target: 'guardia@example.invalid' },
    });
    const canalB = await api('POST', '/api/notification-channels', {
      token: B.cuentas.admin.token,
      body: { name: 'Guardia B', kind: 'email', target: 'b@example.invalid' },
    });
    comprueba('cada cliente crea su canal', canalA.status === 201 && canalB.status === 201,
              `${canalA.status}/${canalB.status}`);
    const resumen = await api('GET', '/api/alerting', { token: A.cuentas.viewer.token });
    comprueba('viewer ve la configuracion sin revelar el destino completo',
              resumen.status === 200 && resumen.body.channels[0].target.includes('***') &&
              !resumen.body.channels[0].target.includes('guardia@example.invalid'),
              JSON.stringify(resumen.body));

    console.log('\n[3] Politica por sitio y frontera entre clientes');
    const ajeno = await api('POST', '/api/alert-policies', {
      token: B.cuentas.admin.token,
      body: { name: 'Intento cruzado', site: 'principal', steps: [
        { channelId: canalA.body.channel.id, delaySeconds: 0 },
      ] },
    });
    comprueba('un canal de otro tenant es indistinguible de inexistente', ajeno.status === 400,
              ajeno.status);
    const policy = await api('POST', '/api/alert-policies', {
      token: A.cuentas.admin.token,
      body: {
        name: 'Incendio sin acuse', site: 'principal', eventKinds: ['fire-alarm'],
        minSeverity: 'critical', stopOnAck: true,
        steps: [{ channelId: canalA.body.channel.id, delaySeconds: 300 }],
      },
    });
    comprueba('admin crea una politica con escalado durable', policy.status === 201,
              policy.status);

    console.log('\n[4] Encolado idempotente y simulaciones');
    const event = await pg.withTenant(A.id, (t) => t.one(
      `INSERT INTO events
         (tenant_id,node_id,source_event_id,dedup_epoch,kind,severity,status,simulated)
       VALUES ($1,$2,900,1,'fire-alarm','critical','active',false) RETURNING id`,
      [A.id, A.node]));
    const queued = await pg.withTenant(A.id, async (t) => {
      const first = await alerting.enqueueEvent(t, A.id, event.id);
      const second = await alerting.enqueueEvent(t, A.id, event.id);
      const rows = await t.all(
        'SELECT status, scheduled_at > created_at AS delayed FROM notification_deliveries');
      return { first, second, rows };
    });
    comprueba('el primer encolado crea una entrega', queued.first.length === 1,
              queued.first.length);
    comprueba('repetir el encolado no duplica avisos', queued.second.length === 0 &&
              queued.rows.length === 1, queued.rows.length);
    comprueba('el paso conserva su espera de escalado', queued.rows[0].delayed === true);

    const simulated = await pg.withTenant(A.id, (t) => t.one(
      `INSERT INTO events
         (tenant_id,node_id,source_event_id,dedup_epoch,kind,severity,status,simulated)
       VALUES ($1,$2,901,1,'fire-alarm','critical','active',true) RETURNING id`,
      [A.id, A.node]));
    const simQueued = await pg.withTenant(A.id,
      (t) => alerting.enqueueEvent(t, A.id, simulated.id));
    comprueba('una alarma simulada no avisa salvo opt-in', simQueued.length === 0,
              simQueued.length);

    console.log('\n[5] El acuse detiene los pasos pendientes');
    const ack = await api('POST', `/api/alerts/${event.id}/ack`, {
      token: A.cuentas.admin.token,
    });
    const estado = await pg.withTenant(A.id, (t) => t.one(
      'SELECT status, error_code FROM notification_deliveries WHERE event_id=$1', [event.id]),
      { readOnly: true });
    comprueba('el acuse responde ok', ack.status === 200, ack.status);
    comprueba('y suprime el aviso pendiente con motivo auditable',
              estado.status === 'suppressed' && estado.error_code === 'acknowledged',
              JSON.stringify(estado));

    const auditoria = await pg.withTenant(A.id, (t) => t.all(
      `SELECT event FROM audit_log
        WHERE event IN ('canal_notificacion_creado','politica_alerta_creada')`),
      { readOnly: true });
    comprueba('la configuracion operativa deja auditoria tenant-safe',
              new Set(auditoria.map((x) => x.event)).size === 2,
              JSON.stringify(auditoria));

    console.log('\n[6] Prueba de canal y rastro de una alarma');
    // El envio con exito NO se puede comprobar aqui: haria falta un transporte
    // de verdad, y el guardia de SSRF bloquea 127.0.0.1 a proposito. Se
    // verifica todo lo demas: quien puede pedirla, que un fallo NO marca el
    // canal como verificado, y que el boton tiene freno.
    const probaViewer = await api('POST',
      `/api/notification-channels/${canalA.body.channel.id}/test`,
      { token: A.cuentas.viewer.token });
    comprueba('viewer no puede lanzar la prueba de un canal', probaViewer.status === 403,
              probaViewer.status);

    const probaBasura = await api('POST', '/api/notification-channels/no-es-uuid/test',
      { token: A.cuentas.admin.token });
    comprueba('un identificador de canal invalido no llega a la base',
              probaBasura.status === 400, probaBasura.status);

    const probaAjena = await api('POST',
      `/api/notification-channels/${canalA.body.channel.id}/test`,
      { token: B.cuentas.admin.token });
    comprueba('el canal de otro cliente es indistinguible de inexistente',
              probaAjena.status === 404, probaAjena.status);

    // Webhook a un dominio que no resuelve: el fallo es deterministico y no
    // depende de que este maquina tenga SMTP configurado.
    const canalRoto = await api('POST', '/api/notification-channels', {
      token: A.cuentas.admin.token,
      body: { name: 'Webhook inalcanzable', kind: 'webhook',
              target: `https://hook.${DOMINIO}/avisos` },
    });
    const falla = await api('POST',
      `/api/notification-channels/${canalRoto.body.channel.id}/test`,
      { token: A.cuentas.admin.token });
    comprueba('una prueba que no llega devuelve 502 con motivo', falla.status === 502 &&
              typeof falla.body.code === 'string', JSON.stringify(falla.body));
    const sinVerificar = await pg.withTenant(A.id, (t) => t.one(
      'SELECT verified_at FROM notification_channels WHERE id=$1',
      [canalRoto.body.channel.id]), { readOnly: true });
    comprueba('y NO marca el canal como verificado',
              sinVerificar.verified_at === null, JSON.stringify(sinVerificar));
    const falloAuditado = await pg.withTenant(A.id, (t) => t.all(
      `SELECT event FROM audit_log WHERE event='canal_notificacion_prueba_fallida'`),
      { readOnly: true });
    comprueba('el intento fallido queda en la auditoria del cliente',
              falloAuditado.length === 1, falloAuditado.length);

    const repetida = await api('POST',
      `/api/notification-channels/${canalRoto.body.channel.id}/test`,
      { token: A.cuentas.admin.token });
    comprueba('el boton tiene freno: no se puede probar dos veces seguidas',
              repetida.status === 429 && repetida.body.code === 'test_throttled',
              JSON.stringify(repetida.body));

    // Rastro de avisos de UNA alarma: es lo que se ensena en su ficha y lo que
    // demuestra ante un pliego que el aviso salio (o por que no salio).
    const rastro = await api('GET', `/api/notification-deliveries?event=${event.id}`,
      { token: A.cuentas.admin.token });
    comprueba('el rastro de un evento trae solo sus entregas, con el paso',
              rastro.status === 200 && rastro.body.deliveries.length === 1 &&
              rastro.body.deliveries[0].event_id === event.id &&
              rastro.body.deliveries[0].step_order === 1,
              JSON.stringify(rastro.body.deliveries));
    const rastroVacio = await api('GET',
      `/api/notification-deliveries?event=${simulated.id}`,
      { token: A.cuentas.admin.token });
    comprueba('una alarma sin avisos devuelve un rastro vacio, no el de otra',
              rastroVacio.status === 200 && rastroVacio.body.deliveries.length === 0,
              JSON.stringify(rastroVacio.body));
    const rastroBasura = await api('GET', '/api/notification-deliveries?event=no-es-uuid',
      { token: A.cuentas.admin.token });
    comprueba('un identificador de evento invalido no llega a la consulta',
              rastroBasura.status === 400, rastroBasura.status);

    console.log('\n[7] RLS de las tablas nuevas');
    const fuera = await pg.pool.query(
      `SELECT (SELECT count(*) FROM alert_policies)::int AS policies,
              (SELECT count(*) FROM notification_deliveries)::int AS deliveries`);
    comprueba('sin contexto no se ve ninguna politica ni entrega',
              fuera.rows[0].policies === 0 && fuera.rows[0].deliveries === 0,
              JSON.stringify(fuera.rows[0]));
  } finally {
    await limpia();
    await pg.close();
  }
  console.log('\n%s alertas y escalado  %d comprobaciones, %d fallos\n',
              fallos ? '✗' : '✓', ok + fallos, fallos);
  process.exit(fallos ? 1 : 0);
})().catch(async (err) => {
  console.error(err.stack || err.message);
  try { await limpia(); } catch { /* mejor esfuerzo */ }
  try { await pg.close(); } catch { /* ya cerrada */ }
  process.exit(1);
});
