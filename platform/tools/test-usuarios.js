'use strict';
// =====================================================================
// Prueba de regresion de la GESTION DE PERSONAS desde el panel
// (server/usuarios.js).
//
// Lo que vigila, y por que cada cosa:
//
//  · Que un admin NO pueda nombrar ni gestionar owners: si pudiera, se
//    autoascenderia con una cuenta de paja y el rol owner no valdria nada.
//  · Que el ULTIMO owner no se pueda degradar ni quitar, NI SIQUIERA con
//    dos peticiones concurrentes: dos degradaciones cruzadas que vean las
//    dos "hay dos owners" dejarian al cliente sin nadie que gestione, y
//    arreglarlo exige al proveedor. Es la prueba del FOR UPDATE.
//  · Que nadie se toque a si mismo: quitarse el propio rol es la forma mas
//    tonta de quedarse fuera.
//  · Que la contrasena de una cuenta NUEVA salga UNA vez, y que invitar a
//    una cuenta que ya existia NO la cambie (un instalador que trabaja
//    para varios clientes conserva la suya).
//  · Que quitar a un miembro revoque sus sesiones de verdad: un tecnico
//    despedido con un token vivo seguiria viendo las alarmas del cliente.
//  · Que operar sobre el uuid de una persona de OTRO cliente de un 404,
//    no una pista de que existe.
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
const SLUG_A = 'zzz-prueba-usuarios-a';
const SLUG_B = 'zzz-prueba-usuarios-b';
const DOMINIO = 'zzz-prueba-usuarios.invalid';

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
  const t = await T.crearTenant({ slug, name: 'Cliente de usuarios ' + slug });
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

async function login(email, clave) {
  const r = await api('POST', '/api/auth/login', { cuerpo: { email, password: clave } });
  return r.body && r.body.token;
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
  const A = await alta(SLUG_A, ['owner', 'admin', 'operator']);
  const B = await alta(SLUG_B, ['admin']);
  comprueba('las cuentas entran y traen token',
            !!A.cuentas.owner.token && !!A.cuentas.admin.token && !!B.cuentas.admin.token);
  const own = A.cuentas.owner.token;
  const adm = A.cuentas.admin.token;

  // -------------------------------------------------------------------
  console.log('\n[2] Quien puede mirar la lista');
  const comoOperador = await api('GET', '/api/users', { token: A.cuentas.operator.token });
  comprueba('un operador NO ve la lista de personas', comoOperador.status === 403,
            String(comoOperador.status));
  const lista = await api('GET', '/api/users', { token: adm });
  comprueba('un admin si', lista.status === 200, String(lista.status));
  comprueba('ve a los tres miembros y a nadie mas', lista.body.users.length === 3,
            String(lista.body.users.length));
  comprueba('ordenados por rol (el owner primero)', lista.body.users[0].role === 'owner',
            lista.body.users[0].role);
  comprueba('y la respuesta dice quien es el que mira',
            lista.body.you === A.cuentas.admin.id);

  // -------------------------------------------------------------------
  console.log('\n[3] Invitaciones');
  const emailGuardia = 'guardia@' + SLUG_A + '.' + DOMINIO;
  const inv = await api('POST', '/api/users',
    { token: adm, cuerpo: { email: emailGuardia, role: 'operator', name: 'Guardia' } });
  comprueba('el admin invita a un operador nuevo', inv.status === 201,
            `${inv.status} ${inv.body && inv.body.error}`);
  comprueba('la cuenta nueva trae contrasena de un solo uso',
            typeof inv.body.password === 'string' && inv.body.password.length >= 15);
  const repetida = await api('POST', '/api/users',
    { token: adm, cuerpo: { email: emailGuardia, role: 'viewer' } });
  comprueba('invitar a quien ya es miembro da 409 y no le cambia el rol',
            repetida.status === 409, String(repetida.status));
  const ambicion = await api('POST', '/api/users',
    { token: adm, cuerpo: { email: 'paja@' + DOMINIO, role: 'owner' } });
  comprueba('un admin NO puede nombrar owners (ni con cuenta de paja)',
            ambicion.status === 403, String(ambicion.status));
  const segundo = await api('POST', '/api/users',
    { token: own, cuerpo: { email: 'segundo@' + SLUG_A + '.' + DOMINIO, role: 'owner' } });
  comprueba('un owner si puede nombrar otro owner', segundo.status === 201,
            `${segundo.status} ${segundo.body && segundo.body.error}`);
  const cruzada = await api('POST', '/api/users',
    { token: adm, cuerpo: { email: B.cuentas.admin.email, role: 'viewer' } });
  comprueba('invitar a una cuenta que ya existia (de otro cliente) se acepta',
            cruzada.status === 201, String(cruzada.status));
  comprueba('pero NO trae contrasena: esa persona conserva la suya',
            cruzada.body.password === null && /ya ten/i.test(cruzada.body.aviso || ''),
            cruzada.body.aviso);
  // Con dos clientes, el login ya no da token directo: pide elegir. Es
  // exactamente lo que promete el aviso de la invitacion ("este cliente le
  // aparecera al iniciar sesion").
  const sigueEntrando = await api('POST', '/api/auth/login',
    { cuerpo: { email: B.cuentas.admin.email, password: B.cuentas.admin.clave } });
  comprueba('su contrasena de siempre sigue entrando y ahora le pide elegir cliente',
            sigueEntrando.status === 200 && sigueEntrando.body.needsTenant === true,
            JSON.stringify(sigueEntrando.body).slice(0, 120));
  comprueba('y el cliente que lo invito le aparece en el selector',
            (sigueEntrando.body.tenants || []).some((t) => t.slug === SLUG_A));

  // -------------------------------------------------------------------
  console.log('\n[4] Cambio de rol');
  const guardia = (await api('GET', '/api/users', { token: adm }))
    .body.users.find((u) => u.email === emailGuardia);
  const sube = await api('PATCH', `/api/users/${guardia.id}/role`,
    { token: adm, cuerpo: { role: 'installer' } });
  comprueba('el admin cambia el rol de un operador', sube.status === 200, String(sube.status));
  const tocaOwner = await api('PATCH', `/api/users/${A.cuentas.owner.id}/role`,
    { token: adm, cuerpo: { role: 'viewer' } });
  comprueba('pero NO toca a un owner', tocaOwner.status === 403, String(tocaOwner.status));
  const asciende = await api('PATCH', `/api/users/${guardia.id}/role`,
    { token: adm, cuerpo: { role: 'owner' } });
  comprueba('ni asciende a nadie a owner', asciende.status === 403, String(asciende.status));
  const aSiMismo = await api('PATCH', `/api/users/${A.cuentas.owner.id}/role`,
    { token: own, cuerpo: { role: 'viewer' } });
  comprueba('nadie se cambia el rol a si mismo', aSiMismo.status === 409, String(aSiMismo.status));
  const ajeno = await api('PATCH', `/api/users/${A.cuentas.operator.id}/role`,
    { token: B.cuentas.admin.token, cuerpo: { role: 'viewer' } });
  comprueba('el uuid de una persona de otro cliente da 404, no una pista',
            ajeno.status === 404, String(ajeno.status));

  // -------------------------------------------------------------------
  console.log('\n[5] El ultimo owner esta protegido');
  const claveSegundo = segundo.body.password;
  const tokenSegundo = await login(segundo.body.email, claveSegundo);
  const baja = await api('PATCH', `/api/users/${segundo.body.id}/role`,
    { token: own, cuerpo: { role: 'admin' } });
  comprueba('con DOS owners, degradar a uno se permite', baja.status === 200,
            `${baja.status} ${baja.body && baja.body.error}`);
  const ultimo = await api('PATCH', `/api/users/${A.cuentas.owner.id}/role`,
    { token: tokenSegundo, cuerpo: { role: 'admin' } });
  comprueba('degradar al ULTIMO owner se niega... aunque lo pida un ex-owner',
            ultimo.status === 403 || ultimo.status === 409, String(ultimo.status));
  const quitarUltimo = await api('DELETE', `/api/users/${A.cuentas.owner.id}/role`,
    { token: adm });
  comprueba('y quitarlo tampoco lo puede un admin', quitarUltimo.status === 403,
            String(quitarUltimo.status));

  // -------------------------------------------------------------------
  console.log('\n[6] La carrera del ultimo owner (dos degradaciones cruzadas a la vez)');
  const repuesto = await api('PATCH', `/api/users/${segundo.body.id}/role`,
    { token: own, cuerpo: { role: 'owner' } });
  comprueba('se repone el segundo owner para la carrera', repuesto.status === 200,
            String(repuesto.status));
  const tokenSegundo2 = await login(segundo.body.email, claveSegundo);
  // O1 degrada a O2 y O2 degrada a O1, disparadas a la vez. Sin FOR UPDATE
  // ambas verian dos owners, ambas pasarian, y quedarian CERO.
  const [r1, r2] = await Promise.all([
    api('PATCH', `/api/users/${segundo.body.id}/role`,
        { token: own, cuerpo: { role: 'viewer' } }),
    api('PATCH', `/api/users/${A.cuentas.owner.id}/role`,
        { token: tokenSegundo2, cuerpo: { role: 'viewer' } }),
  ]);
  // Dos desenlaces validos segun quien llegue antes a que: 409 si la
  // perdedora quedo esperando el FOR UPDATE y al soltarse vio un solo
  // owner, o 403 si la ganadora committeo antes de que la perdedora pasara
  // por requireAuth (que relee el rol: ya era viewer). Lo prohibido es que
  // ganen LAS DOS.
  const estados = [r1.status, r2.status].sort();
  comprueba('exactamente UNA gana y la otra se niega',
            estados[0] === 200 && (estados[1] === 409 || estados[1] === 403),
            estados.join(','));
  const quedan = await pg.withTenant(A.id, (t) => t.one(
    `SELECT count(*)::int AS n FROM memberships
      WHERE tenant_id = $1 AND role = 'owner'`, [A.id]), { readOnly: true });
  comprueba('y en la base queda EXACTAMENTE un owner', quedan.n === 1, String(quedan.n));

  // -------------------------------------------------------------------
  console.log('\n[7] Quitar a un miembro revoca sus sesiones');
  const tokenGuardia = await login(emailGuardia, inv.body.password);
  comprueba('el invitado entra con su contrasena de un solo uso', !!tokenGuardia);
  const antes = await api('GET', '/api/overview', { token: tokenGuardia });
  comprueba('y ve el panel', antes.status === 200, String(antes.status));
  const propio = await api('DELETE', `/api/users/${A.cuentas.admin.id}/role`, { token: adm });
  comprueba('nadie se quita a si mismo', propio.status === 409, String(propio.status));
  const fuera = await api('DELETE', `/api/users/${guardia.id}/role`, { token: adm });
  comprueba('el admin quita al invitado', fuera.status === 200, String(fuera.status));
  const despues = await api('GET', '/api/overview', { token: tokenGuardia });
  comprueba('y su sesion abierta muere en la siguiente llamada', despues.status === 401,
            String(despues.status));
  const listaFinal = await api('GET', '/api/users', { token: adm });
  comprueba('la lista ya no lo incluye',
            !listaFinal.body.users.find((u) => u.email === emailGuardia));

  // -------------------------------------------------------------------
  await limpia();
  console.log('\n%d comprobaciones, %d fallos', ok + fallos, fallos);
  if (fallos > 0) process.exit(1);
  console.log('La gestion de personas desde el panel se comporta.');
  process.exit(0);
})().catch(async (err) => {
  console.error('[test] error inesperado:', err);
  try { await limpia(); await pg.close(); } catch { /* nada */ }
  process.exit(1);
});
