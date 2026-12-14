'use strict';
// =====================================================================
// Regresion de las rutas de custodia de la clave de malla.
//
// tools/test-escrow.js ya prueba el sobre AES-256-GCM sin base de datos. Lo
// que faltaba era la parte que de verdad puede hacer daño: quien puede leer
// la frase, si el acceso queda registrado ANTES de entregarla, y si retirar la
// copia borra el rastro (no debe).
//
// Necesita que el SERVIDOR tenga ESCROW_KEY en su entorno; la clave vive en el
// proceso del servidor, no aquí. Si no la tiene, esta suite comprueba que el
// modulo falla CERRADO (503 y no guarda nada) y se salta el resto diciendolo
// en voz alta: un salto silencioso es como mueren las suites.
//
//   ESCROW_KEY=$(node -e "console.log(require('crypto').randomBytes(32).toString('hex'))")
//   ESCROW_KEY=$ESCROW_KEY PORT=8081 node server/index.js
// =====================================================================
const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '..', '.env') });
const crypto = require('crypto');
const pg = require('../server/pg');
const T = require('../server/tenants');

const BASE = `http://localhost:${process.env.PORT || 8080}`;
const SLUG_A = 'zzz-prueba-escrow-a';
const SLUG_B = 'zzz-prueba-escrow-b';
const DOMINIO = 'zzz-prueba-escrow.invalid';
const FRASE = 'monte-alto-2026!';
const FRASE_2 = 'otra-frase-distinta-99';
let ok = 0;
let fallos = 0;

function comprueba(nombre, cond, detalle) {
  if (cond) { ok++; console.log('  ok   · %s', nombre); }
  else { fallos++; console.error('  FALLO· %s%s', nombre,
    detalle === undefined ? '' : ' → ' + detalle); }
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

async function alta(slug) {
  const tenant = await T.crearTenant({ slug, name: 'Cliente custodia ' + slug });
  const cuentas = {};
  for (const role of ['admin', 'viewer']) {
    const email = `${role}@${slug}.${DOMINIO}`;
    const password = crypto.randomBytes(18).toString('base64url');
    const user = await T.crearUsuario({ email, password });
    await T.asignarRol({ userId: user.id, tenantId: tenant.id, role });
    const login = await api('POST', '/api/auth/login', { cuerpo: { email, password } });
    cuentas[role] = { id: user.id, token: login.body && login.body.token };
  }
  await pg.withTenant(tenant.id, async (t) => {
    const site = await t.one(
      `INSERT INTO sites (tenant_id,slug,name,service_status)
       VALUES ($1,'monte','Monte','operational') RETURNING id`, [tenant.id]);
    await t.one(
      `INSERT INTO networks (tenant_id,site_id,slug,name,kind,protocol_version)
       VALUES ($1,$2,'malla','Malla','rcr-mesh',3) RETURNING id`, [tenant.id, site.id]);
  });
  return { ...tenant, cuentas };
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
    console.log('\n[1] Estado del modulo y permisos');
    const A = await alta(SLUG_A);
    const B = await alta(SLUG_B);
    const adm = A.cuentas.admin.token;
    const viewer = A.cuentas.viewer.token;

    const estadoModulo = await api('GET', '/api/escrow/estado', { token: adm });
    comprueba('el modulo dice si el servidor puede custodiar',
              estadoModulo.status === 200 && typeof estadoModulo.body.disponible === 'boolean',
              JSON.stringify(estadoModulo.body));
    const preparado = estadoModulo.body.disponible === true;

    const verViewer = await api('GET', '/api/networks/malla/escrow/estado', { token: viewer });
    comprueba('un viewer no consulta la custodia', verViewer.status === 403, verViewer.status);

    const ajena = await api('GET', '/api/networks/malla/escrow/estado', {
      token: B.cuentas.admin.token });
    // B tiene su propia red 'malla': ve la SUYA, no la de A. Que no reviente y
    // que no filtre la de A es lo que hay que comprobar.
    comprueba('cada cliente ve la custodia de su propia red',
              ajena.status === 200 && ajena.body.existe === false, JSON.stringify(ajena.body));

    if (!preparado) {
      console.log('\n[2] Sin ESCROW_KEY: el modulo falla CERRADO');
      const guarda = await api('PUT', '/api/networks/malla/escrow', { token: adm, cuerpo: {
        passphrase: FRASE, netName: 'RCR-TEST', netFingerprint: 'A3F1', reason: 'prueba' } });
      comprueba('guardar una frase se rechaza con 503, no se guarda en claro',
                guarda.status === 503 && guarda.body.code === 'SIN_ESCROW',
                `${guarda.status} ${JSON.stringify(guarda.body)}`);
      const lee = await api('GET', '/api/networks/malla/escrow?motivo=prueba', { token: adm });
      comprueba('y leerla tambien', lee.status === 503, lee.status);
      const trasIntento = await pg.withTenant(A.id, (t) => t.one(
        'SELECT count(*)::int AS n FROM network_key_escrow'), { readOnly: true });
      comprueba('la tabla de custodia sigue vacia', trasIntento.n === 0, trasIntento.n);
      console.log('');
      console.log('  ###############################################################');
      console.log('  #  El resto de la suite se SALTA: este servidor no tiene      #');
      console.log('  #  ESCROW_KEY, asi que no puede cifrar ni descifrar nada.     #');
      console.log('  #  Arrancalo con ESCROW_KEY para cubrir el camino completo.   #');
      console.log('  ###############################################################');
      console.log('');
      return;
    }

    console.log('\n[2] Guardar, consultar estado y sustituir');
    const malFrase = await api('PUT', '/api/networks/malla/escrow', { token: adm, cuerpo: {
      passphrase: 'corta', netName: 'RCR-TEST', netFingerprint: 'A3F1', reason: 'x' } });
    comprueba('una frase que el firmware rechazaria no se guarda', malFrase.status === 400,
              malFrase.status);
    const malAcento = await api('PUT', '/api/networks/malla/escrow', { token: adm, cuerpo: {
      passphrase: 'monte-años-2026', netName: 'RCR-TEST', netFingerprint: 'A3F1',
      reason: 'x' } });
    comprueba('con acentos tampoco: PBKDF2 daria dos claves distintas',
              malAcento.status === 400, malAcento.status);

    const porViewer = await api('PUT', '/api/networks/malla/escrow', { token: viewer, cuerpo: {
      passphrase: FRASE, netName: 'RCR-TEST', netFingerprint: 'A3F1', reason: 'x' } });
    comprueba('un viewer no guarda frases', porViewer.status === 403, porViewer.status);

    const guarda = await api('PUT', '/api/networks/malla/escrow', { token: adm, cuerpo: {
      passphrase: FRASE, netName: 'RCR-TEST', netFingerprint: 'A3F1',
      source: 'web', reason: 'alta de la red' } });
    comprueba('el admin guarda la frase y queda como "store"',
              guarda.status === 200 && guarda.body.accion === 'store',
              JSON.stringify(guarda.body));

    const estado = await api('GET', '/api/networks/malla/escrow/estado', { token: adm });
    comprueba('el estado dice que existe, con huella y fecha, SIN la frase',
              estado.status === 200 && estado.body.existe === true &&
              estado.body.netFingerprint === 'A3F1' && !!estado.body.guardadaEl &&
              !('passphrase' in estado.body), JSON.stringify(estado.body));

    // La razon de que esta ruta exista: consultar el estado NO puede ensuciar
    // el registro de accesos con lecturas que nadie pidio.
    const trasEstado = await pg.withTenant(A.id, (t) => t.all(
      `SELECT action FROM network_key_access ORDER BY ts`), { readOnly: true });
    comprueba('consultar el estado no registra ningun acceso de lectura',
              trasEstado.filter((x) => x.action === 'read').length === 0,
              JSON.stringify(trasEstado.map((x) => x.action)));

    console.log('\n[3] Leer la frase deja rastro ANTES de entregarla');
    const lee = await api('GET', '/api/networks/malla/escrow?motivo=cambio%20de%20placa',
      { token: adm });
    comprueba('la frase vuelve tal cual se guardo',
              lee.status === 200 && lee.body.passphrase === FRASE, lee.status);
    comprueba('y se avisa a quien la lee de que ha quedado registrado',
              typeof lee.body.aviso === 'string' && /registrado/.test(lee.body.aviso),
              lee.body.aviso);
    const accesos = await api('GET', '/api/networks/malla/escrow/accesos', { token: adm });
    const lectura = (accesos.body.accesos || []).find((x) => x.action === 'read');
    comprueba('el registro guarda quien leyo, con su motivo y su IP',
              !!lectura && lectura.actor_email === `admin@${SLUG_A}.${DOMINIO}` &&
              lectura.reason === 'cambio de placa' && !!lectura.ip,
              JSON.stringify(lectura));

    const leeViewer = await api('GET', '/api/networks/malla/escrow?motivo=curiosidad',
      { token: viewer });
    comprueba('un viewer no lee la frase', leeViewer.status === 403, leeViewer.status);

    console.log('\n[4] Sustituir se distingue de guardar');
    const rota = await api('PUT', '/api/networks/malla/escrow', { token: adm, cuerpo: {
      passphrase: FRASE_2, netName: 'RCR-TEST', netFingerprint: 'B7C2',
      source: 'web', reason: 'rotacion anual' } });
    comprueba('cambiar la frase queda como "rotate", no como "store"',
              rota.status === 200 && rota.body.accion === 'rotate' &&
              rota.body.sustituyeHuella === 'A3F1', JSON.stringify(rota.body));
    const lee2 = await api('GET', '/api/networks/malla/escrow?motivo=verificacion',
      { token: adm });
    comprueba('y a partir de ahi devuelve la nueva', lee2.body.passphrase === FRASE_2);

    console.log('\n[5] Retirar la copia NO borra el rastro');
    const retira = await api('DELETE',
      '/api/networks/malla/escrow?motivo=el%20cliente%20lo%20pide', { token: adm });
    comprueba('el admin retira la custodia', retira.status === 200, retira.status);
    const estadoFinal = await api('GET', '/api/networks/malla/escrow/estado', { token: adm });
    comprueba('el estado pasa a "no existe"', estadoFinal.body.existe === false,
              JSON.stringify(estadoFinal.body));
    const trasBorrar = await api('GET', '/api/networks/malla/escrow', { token: adm });
    comprueba('pedir la frase devuelve SIN_CUSTODIA, no un 500',
              trasBorrar.status === 404 && trasBorrar.body.code === 'SIN_CUSTODIA',
              `${trasBorrar.status} ${JSON.stringify(trasBorrar.body)}`);
    const accesosFinal = await api('GET', '/api/networks/malla/escrow/accesos', { token: adm });
    const acciones = (accesosFinal.body.accesos || []).map((x) => x.action);
    comprueba('el registro conserva store, read, rotate y delete',
              ['store', 'read', 'rotate', 'delete'].every((a) => acciones.includes(a)),
              JSON.stringify(acciones));

    console.log('\n[6] La frase no se puede leer desde fuera del cliente');
    const fuera = await pg.pool.query('SELECT count(*)::int AS n FROM network_key_escrow');
    comprueba('sin contexto de cliente no se ve ninguna fila de custodia',
              fuera.rows[0].n === 0, fuera.rows[0].n);
  } finally {
    await limpia();
    await pg.close();
  }
  console.log('\n%s custodia por HTTP  %d comprobaciones, %d fallos\n',
              fallos ? '✗' : '✓', ok + fallos, fallos);
  process.exit(fallos ? 1 : 0);
})().catch(async (err) => {
  console.error(err.stack || err.message);
  try { await limpia(); } catch { /* mejor esfuerzo */ }
  try { await pg.close(); } catch { /* ya cerrada */ }
  process.exit(1);
});
