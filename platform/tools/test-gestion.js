'use strict';
// =====================================================================
// Prueba de regresion del modulo de GESTION: redes, nodos, camaras,
// credenciales y paquete de provision.
//
// Habla HTTP como el navegador y comprueba el resultado en la base. Crea
// sus propios clientes y cuentas de usar y tirar y los borra al terminar.
//
// Lo que vigila, y por que cada cosa:
//
//  · Que un nodo nuevo nazca PLANIFICADO y solo pase a activo con su primer
//    mensaje. Si naciera activo, un poste sin instalar y uno caido se verian
//    igual en el mapa, y para quien esta de guardia son cosas distintas.
//  · Que editar el nombre de un nodo NO recalibre sus camaras. Mover un
//    poste marca como no comparable todo su historico de estimaciones: que
//    eso pueda pasar por corregir una errata es el fallo mas facil de
//    introducir en esta pantalla.
//  · Que reposicionar EXIJA motivo y deje sellada la procedencia.
//  · Que archivar una red revoque sus credenciales de verdad. Si no, el
//    operador cree haber apagado un despliegue que sigue emitiendo.
//  · Que el paquete de provision NO lleve la clave de malla y SI un token
//    por router.
//  · Que una red NO se pueda crear sin emplazamiento: sus postes no
//    saldrian bajo ningun sitio y en una interfaz que navega por sitios eso
//    significa nodos que existen, emiten y no aparecen en ninguna pantalla.
//  · Que una plantilla monte el andamio completo y RECHACE lo que no puede
//    traer: posiciones, clave de malla, tokens y calibracion real.
//  · Que nadie pueda revocar la credencial de otro cliente: eso dejaria un
//    despliegue ajeno sin poder subir alarmas de incendio.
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
const SLUG_A = 'zzz-prueba-gestion-a';
const SLUG_B = 'zzz-prueba-gestion-b';
const DOMINIO = 'zzz-prueba-gestion.invalid';

let ok = 0;
let fallos = 0;

function comprueba(nombre, cond, detalle) {
  if (cond) { ok++; console.log('  ok   · %s', nombre); }
  else { fallos++; console.error('  FALLO· %s%s', nombre, detalle !== undefined ? ' → ' + detalle : ''); }
}

async function api(metodo, ruta, { token, cuerpo } = {}) {
  const h = {};
  if (token) h.Authorization = 'Bearer ' + token;
  if (cuerpo !== undefined) h['Content-Type'] = 'application/json';
  const res = await fetch(BASE + ruta, {
    method: metodo, headers: h,
    body: cuerpo === undefined ? undefined : JSON.stringify(cuerpo),
  });
  let body = null;
  try { body = await res.json(); } catch { /* sin cuerpo */ }
  return { status: res.status, body };
}

function pass() { return crypto.randomBytes(18).toString('base64url'); }

async function alta(slug, roles) {
  const t = await T.crearTenant({ slug, name: 'Cliente de gestion ' + slug });
  const cuentas = {};
  for (const rol of roles) {
    const email = `${rol}@${slug}.${DOMINIO}`;
    const clave = pass();
    const u = await T.crearUsuario({ email, password: clave });
    await T.asignarRol({ userId: u.id, tenantId: t.id, role: rol });
    const r = await api('POST', '/api/auth/login', { cuerpo: { email, password: clave } });
    cuentas[rol] = { email, clave, id: u.id, token: r.body && r.body.token };
  }
  return { id: t.id, slug, cuentas };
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

  console.log('\n[1] Alta de clientes y cuentas por rol');
  const A = await alta(SLUG_A, ['admin', 'operator', 'installer', 'viewer']);
  const B = await alta(SLUG_B, ['admin']);
  comprueba('las cuentas entran y traen token', !!A.cuentas.admin.token && !!B.cuentas.admin.token);
  const adm = A.cuentas.admin.token;

  // -------------------------------------------------------------------
  console.log('\n[2] El emplazamiento es el ambito: primero el sitio, luego la red');
  const sinSitio = await api('POST', '/api/networks',
    { token: adm, cuerpo: { slug: 'red-0', name: 'Sin sitio' } });
  comprueba('una red sin emplazamiento se rechaza con un motivo legible',
            sinSitio.status === 400 && /emplazamiento/i.test(sinSitio.body.error || ''),
            `${sinSitio.status} ${sinSitio.body && sinSitio.body.error}`);

  const sitio = await api('POST', '/api/sites',
    { token: adm, cuerpo: { name: 'Monte de Prueba', notes: 'para la suite' } });
  comprueba('el emplazamiento se crea', sitio.status === 201,
            `${sitio.status} ${sitio.body && sitio.body.error}`);
  comprueba('y se le calcula un slug a partir del nombre',
            sitio.body.site.slug === 'monte-de-prueba', sitio.body.site.slug);

  const mala = await api('POST', '/api/networks',
    { token: adm, cuerpo: { slug: 'Red_Mala!', name: 'x', site: 'monte-de-prueba' } });
  comprueba('un slug de red invalido se rechaza antes de tocar la base', mala.status === 400,
            String(mala.status));

  const red = await api('POST', '/api/networks',
    { token: adm, cuerpo: { slug: 'red-1', name: 'Red de prueba', kind: 'rcr-mesh',
                            site: 'monte-de-prueba' } });
  comprueba('la red se crea dentro del sitio', red.status === 201,
            `${red.status} ${red.body && red.body.error}`);
  comprueba('y la respuesta dice de que sitio es', red.body.network.site === 'monte-de-prueba',
            red.body.network.site);

  const sitioFantasma = await api('POST', '/api/networks',
    { token: adm, cuerpo: { slug: 'red-x', name: 'x', site: 'no-existe' } });
  comprueba('una red en un sitio inexistente se rechaza', sitioFantasma.status === 400,
            String(sitioFantasma.status));

  const dup = await api('POST', '/api/networks',
    { token: adm, cuerpo: { slug: 'red-1', name: 'Otra', site: 'monte-de-prueba' } });
  comprueba('un slug repetido devuelve 409, no 500', dup.status === 409, String(dup.status));

  const cambioSlug = await api('PATCH', '/api/networks/red-1',
    { token: adm, cuerpo: { slug: 'red-2' } });
  comprueba('el slug de una red NO se puede cambiar (va en la URL de ingesta)',
            cambioSlug.status === 409, String(cambioSlug.status));

  const editada = await api('PATCH', '/api/networks/red-1',
    { token: adm, cuerpo: { name: 'Red de prueba (editada)' } });
  comprueba('el nombre si se puede cambiar', editada.status === 200, String(editada.status));

  const porOperador = await api('POST', '/api/networks',
    { token: A.cuentas.operator.token,
      cuerpo: { slug: 'red-9', name: 'x', site: 'monte-de-prueba' } });
  comprueba('un operator NO puede crear redes', porOperador.status === 403,
            String(porOperador.status));

  // -------------------------------------------------------------------
  console.log('\n[3] Dar de alta nodos: nacen PLANIFICADOS');
  const n2 = await api('POST', '/api/nodes', { token: A.cuentas.installer.token, cuerpo: {
    network: 'red-1', nodeAddr: 2, name: 'Poste de prueba', role: 'sensor', cameras: 2,
  } });
  comprueba('un installer puede dar de alta un nodo', n2.status === 201,
            `${n2.status} ${n2.body && n2.body.error}`);
  comprueba('y nace planificado', n2.body.node.status === 'planned', n2.body.node.status);
  comprueba('con sus huecos de camara', n2.body.node.cameras === 2);

  const repetido = await api('POST', '/api/nodes', { token: adm, cuerpo: {
    network: 'red-1', nodeAddr: 2, name: 'otro', role: 'router' } });
  comprueba('dos nodos con el mismo numero en la misma red → 409', repetido.status === 409,
            String(repetido.status));

  await api('POST', '/api/nodes', { token: adm, cuerpo: {
    network: 'red-1', nodeAddr: 5, name: 'Router 1', role: 'router' } });

  const porViewer = await api('POST', '/api/nodes', { token: A.cuentas.viewer.token, cuerpo: {
    network: 'red-1', nodeAddr: 9, name: 'x', role: 'sensor' } });
  comprueba('un viewer NO puede dar de alta nodos', porViewer.status === 403,
            String(porViewer.status));

  const lista = await api('GET', '/api/nodes?all=1', { token: adm });
  const planificados = lista.body.filter((n) => n.lifecycle === 'planned');
  comprueba('los dos nodos aparecen como planificados', planificados.length === 2,
            String(planificados.length));
  comprueba('y sin posicion, no inventada', planificados.every((n) => n.lat === null));

  // -------------------------------------------------------------------
  console.log('\n[4] Editar la ficha NO recalibra las camaras');
  const antes = await pg.withTenant(A.id, (t) => t.all(
    `SELECT c.camera_id, c.calib_version FROM cameras c
       JOIN nodes n ON n.id = c.node_id WHERE n.node_addr = 2 ORDER BY c.camera_id`),
    { readOnly: true });

  const patch = await api('PATCH', '/api/nodes/2?network=red-1',
    { token: A.cuentas.installer.token, cuerpo: { name: 'Poste con el nombre corregido' } });
  comprueba('se puede corregir el nombre', patch.status === 200,
            `${patch.status} ${patch.body && patch.body.error}`);

  const despues = await pg.withTenant(A.id, (t) => t.all(
    `SELECT c.camera_id, c.calib_version FROM cameras c
       JOIN nodes n ON n.id = c.node_id WHERE n.node_addr = 2 ORDER BY c.camera_id`),
    { readOnly: true });
  comprueba('y NINGUNA camara se ha recalibrado por ello',
            JSON.stringify(antes) === JSON.stringify(despues),
            JSON.stringify(despues));

  const conPos = await api('PATCH', '/api/nodes/2?network=red-1',
    { token: adm, cuerpo: { lat: 41.5, lon: 2.1 } });
  comprueba('esta ruta se niega a mover el poste (es otra accion)', conPos.status === 400,
            String(conPos.status));

  // -------------------------------------------------------------------
  console.log('\n[5] Reposicionar: exige motivo y deja sellada la procedencia');
  const sinMotivo = await api('POST', '/api/nodes/2/reposition?network=red-1',
    { token: A.cuentas.operator.token, cuerpo: { lat: 41.4240, lon: 2.1125 } });
  comprueba('sin motivo se rechaza', sinMotivo.status === 400, String(sinMotivo.status));

  const porInstalador = await api('POST', '/api/nodes/2/reposition?network=red-1',
    { token: A.cuentas.installer.token,
      cuerpo: { lat: 41.4240, lon: 2.1125, motivo: 'x' } });
  comprueba('un installer NO puede reposicionar desde el panel',
            porInstalador.status === 403, String(porInstalador.status));

  const pos1 = await api('POST', '/api/nodes/2/reposition?network=red-1',
    { token: A.cuentas.operator.token,
      cuerpo: { lat: 41.4240, lon: 2.1125, motivo: 'replanteo del poste' } });
  comprueba('con motivo, se acepta', pos1.status === 200,
            `${pos1.status} ${pos1.body && pos1.body.error}`);
  comprueba('y avisa de que el nodo no se entera',
            /no se entera|sigue creyendo/i.test(pos1.body.aviso || ''), pos1.body.aviso);

  const marcado = await pg.withTenant(A.id, (t) => t.one(
    `SELECT position_source, position_note, lat FROM nodes WHERE node_addr = 2`),
    { readOnly: true });
  comprueba('queda marcada como editada en el panel', marcado.position_source === 'panel',
            marcado.position_source);
  comprueba('con su motivo guardado', marcado.position_note === 'replanteo del poste');

  const detalle = await api('GET', '/api/nodes/2?network=red-1', { token: adm });
  comprueba('la ficha expone la procedencia de la posicion',
            detalle.body.node.position_source === 'panel');

  // Segundo movimiento: ahora SI hay posicion anterior, asi que recalibra.
  const antes2 = await pg.withTenant(A.id, (t) => t.one(
    `SELECT min(c.calib_version) AS v FROM cameras c JOIN nodes n ON n.id = c.node_id
      WHERE n.node_addr = 2`), { readOnly: true });
  const pos2 = await api('POST', '/api/nodes/2/reposition?network=red-1',
    { token: A.cuentas.operator.token,
      cuerpo: { lat: 41.4250, lon: 2.1135, motivo: 'corregido con GPS' } });
  comprueba('mover un poste ya situado recalibra sus camaras',
            pos2.body.camarasRecalibradas === 2, String(pos2.body.camarasRecalibradas));
  comprueba('y dice cuantos metros se ha movido', typeof pos2.body.metros === 'number',
            String(pos2.body.metros));
  const despues2 = await pg.withTenant(A.id, (t) => t.one(
    `SELECT min(c.calib_version) AS v FROM cameras c JOIN nodes n ON n.id = c.node_id
      WHERE n.node_addr = 2`), { readOnly: true });
  comprueba('la version de calibracion ha subido', despues2.v === antes2.v + 1,
            `${antes2.v} → ${despues2.v}`);

  // -------------------------------------------------------------------
  console.log('\n[6] Credenciales desde el panel');
  const cred = await api('POST', '/api/ingest-credentials', { token: adm, cuerpo: {
    network: 'red-1', nodeAddr: 5, label: 'Router 1' } });
  comprueba('se emite y devuelve el token UNA vez', cred.status === 201 && !!cred.body.token,
            String(cred.status));

  const listaCred = await api('GET', '/api/ingest-credentials', { token: adm });
  comprueba('el listado NUNCA devuelve el token ni su hash',
            listaCred.body.credentials.every((c) => !('token' in c) && !('token_hash' in c)));

  const porOper = await api('POST', '/api/ingest-credentials',
    { token: A.cuentas.operator.token, cuerpo: { network: 'red-1', nodeAddr: 5 } });
  comprueba('un operator NO puede emitir credenciales', porOper.status === 403,
            String(porOper.status));

  // La credencial de A, revocada desde B: es el fallo que dejaria mudo el
  // despliegue de un tercero.
  const idA = listaCred.body.credentials[0].id;
  const cruzada = await api('POST', `/api/ingest-credentials/${idA}/revoke`,
                            { token: B.cuentas.admin.token, cuerpo: {} });
  comprueba('el admin de OTRO cliente no puede revocarla', cruzada.status === 404,
            String(cruzada.status));
  const sigueViva = await pg.control(
    'SELECT revoked_at FROM ingest_credentials WHERE id = $1', [idA]);
  comprueba('y la credencial sigue viva', sigueViva.rows[0].revoked_at === null);

  // -------------------------------------------------------------------
  console.log('\n[7] El nodo planificado se activa con su primer mensaje');
  const envio = await fetch(`${BASE}/api/t/${A.slug}/ingest`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-RCR-Token': cred.body.token },
    body: JSON.stringify({
      msgType: 3, originId: 5, msgId: 1, nodeType: 2, hopCount: 1, lastRelay: 0,
      gatewayId: 5, rxRssi: -80, rxSnr: 7,
      payload: { batteryPct: 90, batteryMv: 4100, lastRssiDbm: -80, uptimeMin: 10,
                 rxCount: 1, dutyPermille: 5, dutyRemainingS: 350, resetReason: 1 },
    }),
  });
  comprueba('el uplink del router se acepta', envio.status === 200, String(envio.status));
  const activado = await pg.withTenant(A.id, (t) => t.one(
    'SELECT status, activated_at FROM nodes WHERE node_addr = 5'), { readOnly: true });
  comprueba('y el nodo pasa de planificado a ACTIVO', activado.status === 'active',
            activado.status);
  comprueba('con la fecha de su primer mensaje', !!activado.activated_at);

  // -------------------------------------------------------------------
  console.log('\n[8] Un nodo que habla sin estar dado de alta se ve en el panel');
  await fetch(`${BASE}/api/t/${A.slug}/ingest`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-RCR-Token': cred.body.token },
    body: JSON.stringify({
      msgType: 1, originId: 33, msgId: 7, nodeType: 0, hopCount: 2, lastRelay: 4,
      gatewayId: 5, payload: { eventId: 1, cameraId: 1, alarmType: 1, flags: 1 },
    }),
  });
  const rech = await api('GET', '/api/uplinks/rechazados?hours=24', { token: adm });
  const el33 = (rech.body.resumen || []).find((r) => r.node_addr === 33);
  comprueba('el nodo desconocido aparece en la lista de rechazados', !!el33,
            JSON.stringify(rech.body.resumen));
  comprueba('con el motivo escrito', el33 && /no registrado/i.test(el33.reject_reason || ''),
            el33 && el33.reject_reason);

  // -------------------------------------------------------------------
  console.log('\n[9] Paquete de provision');
  const paq = await api('GET', '/api/networks/red-1/provision', { token: adm });
  comprueba('se genera', paq.status === 200, String(paq.status));
  const texto = JSON.stringify(paq.body);
  comprueba('NO lleva la clave de malla',
            !/"key"\s*:/.test(texto) && !/RCR_NETWORK_KEY/.test(texto));
  const plantilla = paq.body.templates[0];
  comprueba('lleva la lista de nodos con su papel', plantilla.nodes.length === 2,
            String(plantilla.nodes.length));
  const router5 = plantilla.nodes.find((n) => n.id === 5);
  comprueba('y un token PROPIO para el router', !!router5.ingestToken);
  comprueba('el sensor no lleva token (no sube nada)',
            !plantilla.nodes.find((n) => n.id === 2).ingestToken);
  comprueba('la URL de ingesta es la del cliente',
            plantilla.httpPostUrl.includes('/api/t/' + A.slug + '/ingest'),
            plantilla.httpPostUrl);
  comprueba('avisa de que las credenciales anteriores siguen vivas',
            (paq.body._panel.credencialesAnteriores || []).length >= 1);

  const hist = await api('GET', '/api/networks/red-1/provision-history', { token: adm });
  comprueba('queda registrado quien lo genero', hist.body.packages.length === 1 &&
            hist.body.packages[0].por === A.cuentas.admin.email,
            JSON.stringify(hist.body.packages[0] || {}));

  const porViewer2 = await api('GET', '/api/networks/red-1/provision',
                               { token: A.cuentas.viewer.token });
  comprueba('un viewer no puede generarlo (lleva tokens en claro)',
            porViewer2.status === 403, String(porViewer2.status));

  // -------------------------------------------------------------------
  console.log('\n[10] Retirar y borrar');
  const retirar5 = await api('POST', '/api/nodes/5/retire?network=red-1',
    { token: A.cuentas.operator.token, cuerpo: {} });
  comprueba('un operator puede retirar un nodo', retirar5.status === 200,
            String(retirar5.status));

  const borrar5 = await api('DELETE', '/api/nodes/5?network=red-1', { token: adm });
  comprueba('pero NO se puede borrar: ya ha emitido', borrar5.status === 409,
            String(borrar5.status));

  await api('POST', '/api/nodes', { token: adm, cuerpo: {
    network: 'red-1', nodeAddr: 17, name: 'error de tecleo', role: 'sensor' } });
  const borrar17 = await api('DELETE', '/api/nodes/17?network=red-1', { token: adm });
  comprueba('un nodo planificado que nunca hablo si se puede borrar',
            borrar17.status === 200, String(borrar17.status));

  // -------------------------------------------------------------------
  console.log('\n[11] Archivar una red apaga su ingesta DE VERDAD');
  const arch = await api('POST', '/api/networks/red-1/archive', { token: adm, cuerpo: {} });
  comprueba('archivar responde con lo que se lleva por delante',
            arch.status === 200 && arch.body.credenciales >= 1,
            JSON.stringify(arch.body));

  const trasArchivar = await fetch(`${BASE}/api/t/${A.slug}/ingest`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-RCR-Token': cred.body.token },
    body: JSON.stringify({
      msgType: 3, originId: 5, msgId: 2, gatewayId: 5, payload: { batteryPct: 50 } }),
  });
  comprueba('sus credenciales dejan de valer (401), no siguen entrando alarmas',
            trasArchivar.status === 401, String(trasArchivar.status));

  const overview = await api('GET', '/api/overview', { token: adm });
  comprueba('y sus postes desaparecen del mapa', overview.body.nodes.length === 0,
            String(overview.body.nodes.length));

  // -------------------------------------------------------------------
  console.log('\n[11b] Que firmware lleva cada nodo');
  // Se usa una red nueva porque la seccion anterior archiva red-1.
  await api('POST', '/api/networks', { token: adm, cuerpo: {
    slug: 'red-fw', name: 'Red firmware', site: 'monte-de-prueba' } });
  await api('POST', '/api/nodes', { token: adm, cuerpo: {
    network: 'red-fw', nodeAddr: 3, name: 'Poste con firmware', role: 'sensor' } });

  const shaA = 'a'.repeat(64);
  const manifiesto = {
    schema: 1, firmwareVersion: '2.1.0', firmwareCommit: 'abc1234def5678',
    environment: 'heltec_wifi_lora_32_V3', transport: 'usb-serial', ota: false,
    port: 'COM7', flashedAt: new Date(Date.now() - 3600000).toISOString(),
    binaryBytes: 918272, sha256: shaA,
  };

  const sinSha = await api('POST', '/api/nodes/3/firmware?network=red-fw', {
    token: A.cuentas.installer.token,
    cuerpo: { manifest: { ...manifiesto, sha256: 'corto' } } });
  comprueba('sin el sha256 del binario no se registra nada', sinSha.status === 400,
            `${sinSha.status} ${sinSha.body && sinSha.body.error}`);

  const futuro = await api('POST', '/api/nodes/3/firmware?network=red-fw', {
    token: A.cuentas.installer.token,
    cuerpo: { manifest: { ...manifiesto,
      flashedAt: new Date(Date.now() + 86400000).toISOString() } } });
  comprueba('una fecha de grabacion en el futuro se rechaza (reloj mal puesto)',
            futuro.status === 400, String(futuro.status));

  const porViewerFw = await api('POST', '/api/nodes/3/firmware?network=red-fw', {
    token: A.cuentas.viewer.token, cuerpo: { manifest: manifiesto } });
  comprueba('un viewer no registra firmware', porViewerFw.status === 403,
            String(porViewerFw.status));

  const altaFw = await api('POST', '/api/nodes/3/firmware?network=red-fw', {
    token: A.cuentas.installer.token, cuerpo: { manifest: manifiesto } });
  comprueba('el manifiesto del flasher se acepta tal cual lo escribe',
            altaFw.status === 201 && altaFw.body.firmware.version === '2.1.0',
            `${altaFw.status} ${JSON.stringify(altaFw.body).slice(0, 120)}`);

  const repetida = await api('POST', '/api/nodes/3/firmware?network=red-fw', {
    token: A.cuentas.installer.token, cuerpo: { manifest: manifiesto } });
  comprueba('pegar el mismo manifiesto dos veces no duplica la fila',
            repetida.status === 200 && repetida.body.yaEstaba === true,
            `${repetida.status} ${JSON.stringify(repetida.body)}`);

  const nueva = await api('POST', '/api/nodes/3/firmware?network=red-fw', {
    token: adm, cuerpo: { manifest: { ...manifiesto, firmwareVersion: '2.2.0',
      sha256: 'b'.repeat(64), flashedAt: new Date().toISOString() } } });
  const histFw = await api('GET', '/api/nodes/3/firmware?network=red-fw', { token: adm });
  comprueba('el historial conserva las dos grabaciones, la ultima primero',
            nueva.status === 201 && histFw.body.firmware.length === 2 &&
            histFw.body.actual.version === '2.2.0',
            JSON.stringify(histFw.body.firmware.map((f) => f.version)));
  comprueba('y dice quien lo registro', !!histFw.body.actual.recorded_by,
            String(histFw.body.actual.recorded_by));

  const ficha = await api('GET', '/api/nodes/3?network=red-fw', { token: adm });
  comprueba('la ficha del nodo dice que firmware lleva y desde cuando',
            ficha.body.firmware && ficha.body.firmware.version === '2.2.0' &&
            !!ficha.body.firmware.flashed_at,
            JSON.stringify(ficha.body.firmware));

  const otroCliente = await api('GET', '/api/nodes/3/firmware?network=red-fw',
    { token: B.cuentas.admin.token });
  comprueba('el firmware de un nodo ajeno es indistinguible de inexistente',
            otroCliente.status === 400 || otroCliente.status === 404,
            String(otroCliente.status));

  // -------------------------------------------------------------------
  console.log('\n[12] Plantillas de emplazamiento (andamio)');
  const cat = await api('GET', '/api/templates', { token: adm });
  comprueba('el catalogo del proveedor trae plantillas', cat.body.templates.length >= 2,
            String(cat.body.templates.length));
  const poc = cat.body.templates.find((x) => x.slug === 'monte-6-nodos');
  comprueba('la plantilla de la PoC monta 6 nodos',
            poc && (poc.resumen.porPapel.sensor === 3 && poc.resumen.porPapel.router === 2 &&
                    poc.resumen.porPapel.repeater === 1),
            poc && JSON.stringify(poc.resumen));
  comprueba('y 12 huecos de camara', poc && poc.resumen.camaras === 12,
            poc && String(poc.resumen.camaras));
  comprueba('el catalogo se marca como del proveedor', poc && poc.del_catalogo === true);
  comprueba('y se declara aplicable', poc && poc.aplicable === true);

  // Aplicar al crear el sitio: es el camino normal.
  const conPlantilla = await api('POST', '/api/sites', { token: adm, cuerpo: {
    name: 'Monte Con Plantilla', template: 'monte-6-nodos' } });
  comprueba('se crea un sitio aplicando la plantilla', conPlantilla.status === 201,
            `${conPlantilla.status} ${conPlantilla.body && conPlantilla.body.error}`);
  comprueba('y dice lo que ha montado',
            conPlantilla.body.aplicada && conPlantilla.body.aplicada.nodos === 6,
            JSON.stringify(conPlantilla.body.aplicada));
  comprueba('avisa de que los nodos no tienen posicion ni las camaras calibracion',
            /sin posicion|SIN CALIBRAR/i.test(conPlantilla.body.aviso || ''),
            (conPlantilla.body.aviso || '').slice(0, 80));
  comprueba('y de que no ha creado ninguna credencial',
            /credencial/i.test(conPlantilla.body.aviso || ''));

  // El slug de la red lo deriva la plantilla del sitio: "monte-con-plantilla-red-1".
  const montados = await api('GET', '/api/nodes?all=1', { token: adm });
  const dePlantilla = montados.body.filter((n) => n.network === 'monte-con-plantilla-red-1' &&
                                                  n.lifecycle === 'planned');
  comprueba('los nodos de la plantilla nacen PLANIFICADOS', dePlantilla.length === 6,
            String(dePlantilla.length));
  comprueba('y sin posicion inventada', dePlantilla.every((n) => n.lat === null));
  const conCam = dePlantilla.filter((n) => n.camera_count > 0);
  comprueba('los tres sensores traen sus 4 camaras',
            conCam.length === 3 && conCam.every((n) => n.camera_count === 4),
            JSON.stringify(conCam.map((n) => n.camera_count)));
  comprueba('todas SIN calibrar',
            conCam.every((n) => n.cameras_sin_calibrar === n.camera_count));

  const traza = (await api('GET', '/api/sites', { token: adm })).body.sites
    .find((x) => x.slug === 'monte-con-plantilla');
  comprueba('el sitio guarda de que plantilla salio',
            traza && traza.created_from_template === 'monte-6-nodos',
            traza && traza.created_from_template);
  comprueba('y el conteo de nodos del selector cuadra', traza && traza.nodes === 6,
            traza && String(traza.nodes));

  // Aplicar dos veces la misma plantilla choca a proposito: mezclaria nodos.
  const otraVez = await api('POST', '/api/sites/monte-con-plantilla/apply-template',
    { token: adm, cuerpo: { template: 'monte-6-nodos' } });
  comprueba('aplicar la MISMA plantilla a OTRO sitio si funciona (slug por sitio)',
            (await api('POST', '/api/sites', { token: adm, cuerpo: {
              name: 'Segundo Monte', template: 'monte-6-nodos' } })).status === 201);
  comprueba('aplicarla otra vez al MISMO sitio se rechaza para no mezclar nodos',
            otraVez.status === 409,
            `${otraVez.status} ${otraVez.body && otraVez.body.error}`);

  // Lo que una plantilla NO puede traer.
  const prohibida = await api('POST', '/api/templates', { token: adm, cuerpo: {
    slug: 'con-secretos', name: 'Con secretos', blueprint: { networks: [{
      slug: 'red-9', name: 'R', ingestToken: 'no-deberia',
      nodes: [{ nodeAddr: 1, role: 'sensor', lat: 41.4, lon: 2.1 }] }] } } });
  comprueba('una plantilla con token de ingesta y coordenadas se rechaza',
            prohibida.status === 422, String(prohibida.status));
  comprueba('y dice exactamente que campos no puede traer',
            /ingestToken/.test(prohibida.body.error || '') &&
            /lat/.test(prohibida.body.error || ''),
            (prohibida.body.error || '').slice(0, 120));

  const propia = await api('POST', '/api/templates/monte-minimo/duplicate',
    { token: adm, cuerpo: { slug: 'mi-monte' } });
  comprueba('se puede duplicar una del catalogo para tener una propia',
            propia.status === 201, String(propia.status));
  const editaCatalogo = await api('PATCH', '/api/templates/monte-6-nodos',
    { token: adm, cuerpo: { name: 'no' } });
  comprueba('pero las del catalogo no se editan, y se dice por que',
            editaCatalogo.status === 403, String(editaCatalogo.status));
  const editaPropia = await api('PATCH', '/api/templates/mi-monte',
    { token: adm, cuerpo: { name: 'Mi monte' } });
  comprueba('la propia si', editaPropia.status === 200, String(editaPropia.status));

  const porViewer3 = await api('POST', '/api/sites',
    { token: A.cuentas.viewer.token, cuerpo: { name: 'x' } });
  comprueba('un viewer no puede crear emplazamientos', porViewer3.status === 403,
            String(porViewer3.status));

  console.log('\n[13] Limpieza');
  await limpia();
  const resto = await pg.control(
    'SELECT count(*)::int n FROM tenants WHERE slug IN ($1,$2)', [SLUG_A, SLUG_B]);
  comprueba('clientes de prueba borrados', resto.rows[0].n === 0);

  console.log('\n%s  %d comprobaciones, %d fallos\n',
              fallos ? '✗ LA GESTION HA CAMBIADO DE COMPORTAMIENTO' : '✓ gestion verificada',
              ok + fallos, fallos);
  await pg.close();
  process.exit(fallos ? 1 : 0);
})().catch(async (err) => {
  console.error('\n[test] error inesperado:', err.message);
  console.error(err.stack);
  try { await limpia(); await pg.close(); } catch { /* nada */ }
  process.exit(1);
});
