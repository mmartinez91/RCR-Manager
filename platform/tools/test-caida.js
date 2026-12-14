'use strict';
// =====================================================================
// Regresion de las peticiones que tumbaban el proceso entero (informe OWASP
// 2026-10-20, [CRI-01] y [ALT-01]).
//
// El proceso caido es el que recibe las alarmas de incendio de TODOS los
// clientes, y bastaba UNA peticion:
//
//  [CRI-01] Sin autenticar: un NUL en el correo del login. Postgres responde
//           22021, la ruta async no lo capturaba, Express 4 no encamina el
//           rechazo a next() y Node 22 termina ante una promesa sin capturar.
//  [ALT-01] Con cualquier credencial de ingesta, de cualquier cliente:
//           POST /api/t/<slug>/lorawan/valueOf. PROVEEDORES[proveedor]
//           devolvia lo heredado de Object.prototype y la llamada lanzaba.
//
// ARRANCA SU PROPIO SERVIDOR en un puerto libre, en vez de usar el de PORT
// como las demas suites: si el arreglo se pierde, lo que se cae es esta
// instancia de usar y tirar y no la del banco ni la de npm start. Y que el
// proceso hijo termine es la senal de fallo mas directa que hay. Si un
// apartado lo tumba, el siguiente arranca otro, para que cada fallo se vea
// por separado.
//
// Trabaja sobre un cliente de usar y tirar y lo borra al terminar.
// =====================================================================
const path = require('path');
const net = require('net');
const crypto = require('crypto');
const { spawn } = require('child_process');
require('dotenv').config({ path: path.join(__dirname, '..', '.env') });
const pg = require('../server/pg');
const T = require('../server/tenants');

const RAIZ = path.join(__dirname, '..');
const SLUG = 'zzz-prueba-caida';
const DOMINIO = 'prueba-caida.invalid';

let ok = 0;
let fallos = 0;
function comprueba(nombre, cond, detalle) {
  if (cond) { ok++; console.log('  ok   · %s', nombre); }
  else { fallos++; console.error('  FALLO· %s%s', nombre, detalle !== undefined ? ' → ' + detalle : ''); }
}

const espera = (ms) => new Promise((r) => setTimeout(r, ms));

function puertoLibre() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.unref();
    s.on('error', reject);
    s.listen(0, '127.0.0.1', () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });
}

// ---------------------------------------------------------------------
// Servidor de usar y tirar. Mismo codigo y misma base que npm start, pero
// sin MQTT (no debe competir con el puente del banco por los mensajes) y sin
// DATABASE_ADMIN_URL, como en produccion y en el CI.
// ---------------------------------------------------------------------
async function arrancaServidor() {
  const puerto = await puertoLibre();
  const proc = spawn(process.execPath, ['server/index.js'], {
    cwd: RAIZ,
    env: { ...process.env, PORT: String(puerto), MQTT_URL: '', DATABASE_ADMIN_URL: '' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const s = { proc, base: `http://127.0.0.1:${puerto}`, salida: [], murio: null };
  const guarda = (d) => {
    s.salida.push(...String(d).split(/\r?\n/).filter(Boolean));
    if (s.salida.length > 200) s.salida.splice(0, s.salida.length - 200);
  };
  proc.stdout.on('data', guarda);
  proc.stderr.on('data', guarda);
  s.fin = new Promise((resolve) => proc.on('exit', (code, signal) => {
    s.murio = { code, signal };
    resolve();
  }));

  const limite = Date.now() + 20000;
  while (Date.now() < limite) {
    if (s.murio) {
      throw new Error(`el servidor de prueba no arranca (exit ${s.murio.code}):\n  ` +
                      s.salida.slice(-15).join('\n  '));
    }
    try {
      const r = await fetch(s.base + '/healthz');
      if (r.ok) return s;
    } catch { /* aun no escucha */ }
    await espera(200);
  }
  proc.kill();
  throw new Error('el servidor de prueba no responde en 20 s');
}

async function paraServidor(s) {
  if (!s || s.murio) return;
  s.proc.kill();
  await Promise.race([s.fin, espera(5000)]);
}

// Una caida no es sincrona con la respuesta (o con la falta de ella): se da
// un margen para que el proceso termine antes de preguntar si sigue ahi.
async function sigueVivo(s) {
  await espera(500);
  if (s.murio) return false;
  try {
    const r = await fetch(s.base + '/healthz', { signal: AbortSignal.timeout(5000) });
    return r.status === 200;
  } catch {
    return false;
  }
}

function porQueMurio(s) {
  if (!s.murio) return 'sigue en marcha pero /healthz no responde 200';
  return `el proceso termino (exit ${s.murio.code}). Ultimas lineas:\n    ` +
         s.salida.slice(-8).join('\n    ');
}

// status 0 = sin respuesta: conexion cortada (proceso caido) o colgada.
async function pide(s, metodo, ruta, { cuerpo, cabeceras = {} } = {}) {
  try {
    const res = await fetch(s.base + ruta, {
      method: metodo,
      headers: { 'Content-Type': 'application/json', ...cabeceras },
      body: cuerpo === undefined ? undefined : JSON.stringify(cuerpo),
      signal: AbortSignal.timeout(5000),
    });
    let body = null;
    try { body = await res.json(); } catch { /* sin cuerpo */ }
    return { status: res.status, body };
  } catch (err) {
    return { status: 0, body: { error: (err.cause && err.cause.code) || err.name } };
  }
}

const muestra = (r) => `${r.status} ${JSON.stringify(r.body)}`;

// ---------------------------------------------------------------------
async function siembra() {
  const t = await T.crearTenant({ slug: SLUG, name: 'Cliente de prueba de caidas' });
  const red = await pg.withTenant(t.id, async (c) => {
    const sitio = await c.one(
      `INSERT INTO sites (tenant_id, slug, name) VALUES ($1,'principal','Principal') RETURNING id`, [t.id]);
    // Una red de la MALLA, no LoRaWAN: el tipo de red no se mira hasta despues
    // de normalizar, asi que el token de un router robado de un poste basta.
    return c.one(
      `INSERT INTO networks (tenant_id, site_id, slug, name, kind, protocol_version)
       VALUES ($1,$2,'malla','Malla RCR','rcr-mesh',3) RETURNING id`, [t.id, sitio.id]);
  });
  const { token } = await T.emitirCredencial({ tenantId: t.id, networkId: red.id,
                                               label: 'router malla' });
  const email = `admin@${DOMINIO}`;
  const clave = crypto.randomBytes(18).toString('base64url');
  const u = await T.crearUsuario({ email, password: clave });
  await T.asignarRol({ userId: u.id, tenantId: t.id, role: 'admin' });
  // Personal del proveedor SIN membresia: al pedir un cliente por slug, el
  // login lo busca en la base. Es el camino para provocar un error de Postgres
  // DESPUES de la validacion del correo.
  const staffEmail = `soporte@${DOMINIO}`;
  const staffClave = crypto.randomBytes(18).toString('base64url');
  await T.crearUsuario({ email: staffEmail, password: staffClave, isProviderStaff: true });
  return { id: t.id, token, email, clave, staffEmail, staffClave };
}

async function limpia() {
  await pg.control('DELETE FROM tenants WHERE slug = $1', [SLUG]);
  await pg.control('DELETE FROM users WHERE email LIKE $1', ['%' + DOMINIO]);
}

let servidor = null;

(async () => {
  await limpia();
  const C = await siembra();
  servidor = await arrancaServidor();
  console.log('[test] servidor de prueba en %s (pid %d)', servidor.base, servidor.proc.pid);

  // -------------------------------------------------------------------
  console.log('\n[1] Login sin autenticar [CRI-01]');
  const login = (cuerpo) => pide(servidor, 'POST', '/api/auth/login', { cuerpo });

  let r = await login({ email: 'a\u0000', password: 'x' });
  comprueba('un NUL en el correo es un 400, no un error de Postgres', r.status === 400, muestra(r));
  comprueba('y el servidor sigue vivo (/healthz 200)', await sigueVivo(servidor),
            porQueMurio(servidor));

  if (!servidor.murio) {
    for (const [nombre, email] of [['\\u001f', `x\u001f@${DOMINIO}`],
                                   ['\\u007f', `x\u007f@${DOMINIO}`],
                                   ['salto de linea dentro', `x\ny@${DOMINIO}`]]) {
      r = await login({ email, password: 'x' });
      comprueba(`caracter de control en el correo, ${nombre}: 400`, r.status === 400, muestra(r));
    }
    r = await login({ email: 'a'.repeat(255 - DOMINIO.length - 1) + '@' + DOMINIO, password: 'x' });
    comprueba('correo de 255 caracteres: 400', r.status === 400, muestra(r));

    // El filtro no puede tapar el login legitimo.
    r = await login({ email: ` ${C.email}\n`, password: 'mala' });
    comprueba('correo bien formado (con espacios alrededor) y clave mala: 401',
              r.status === 401, muestra(r));
    r = await login({ email: C.email.toUpperCase(), password: C.clave });
    comprueba('el login correcto sigue entrando', r.status === 200 && !!(r.body && r.body.token),
              muestra(r));
    const sesion = r.body && r.body.token;
    if (sesion) {
      const me = await pide(servidor, 'GET', '/api/auth/me',
                            { cabeceras: { Authorization: 'Bearer ' + sesion } });
      comprueba('y /me (otra ruta envuelta) responde', me.status === 200 &&
                me.body.tenant && me.body.tenant.slug === SLUG, muestra(me));
    }

    // Un error de Postgres DESPUES de validar el correo: es lo que de verdad
    // demuestra que la ruta ya no deja escapar el rechazo. Antes, esto
    // tambien tumbaba el proceso.
    r = await login({ email: C.staffEmail, password: C.staffClave, tenant: 'x\u0000' });
    comprueba('soporte pidiendo un cliente con NUL: el manejador central responde 400',
              r.status === 400, muestra(r));
    comprueba('y el servidor sigue vivo', await sigueVivo(servidor), porQueMurio(servidor));
  }

  if (servidor.murio) {
    console.log('  [test] el servidor ha caido: se arranca otro para el apartado siguiente');
    servidor = await arrancaServidor();
  }

  // -------------------------------------------------------------------
  console.log('\n[2] Entrada LoRaWAN con una credencial valida [ALT-01]');
  const webhook = (proveedor, cuerpo) => pide(servidor, 'POST',
    `/api/t/${SLUG}/lorawan/${proveedor}`, { cuerpo, cabeceras: { 'X-RCR-Token': C.token } });

  r = await webhook('valueOf', {});
  comprueba('/lorawan/valueOf es un proveedor desconocido: 404', r.status === 404, muestra(r));
  comprueba('y el servidor sigue vivo (/healthz 200)', await sigueVivo(servidor),
            porQueMurio(servidor));

  if (!servidor.murio) {
    for (const p of ['__proto__', 'hasOwnProperty', 'constructor', 'toString']) {
      r = await webhook(p, {});
      comprueba(`/lorawan/${p}: 404`, r.status === 404, muestra(r));
    }
    comprueba('el servidor sigue vivo tras todos ellos', await sigueVivo(servidor),
              porQueMurio(servidor));

    r = await webhook('chirpstack', {});
    comprueba('un proveedor de verdad sigue respondiendo (cuerpo vacio: 400)',
              r.status === 400, muestra(r));

    // Un cuerpo con la forma que la normalizacion no espera: String() de un
    // objeto cuyo toString no es una funcion lanza. Lo recoge la ruta y no
    // el proceso.
    r = await webhook('ttn', {
      end_device_ids: { dev_eui: '70b3d57ed0011aa1' },
      uplink_message: { f_cnt: 1, f_port: 1, frm_payload: '',
                        rx_metadata: [{ gateway_ids: { eui: { toString: 1 } } }] },
    });
    comprueba('un cuerpo que hace lanzar a la normalizacion recibe un error HTTP',
              r.status >= 400, muestra(r));
    comprueba('y el servidor sigue vivo', await sigueVivo(servidor), porQueMurio(servidor));
  }

  // -------------------------------------------------------------------
  console.log('\n[3] Limpieza');
  await paraServidor(servidor);
  await limpia();
  const resto = await pg.control('SELECT count(*)::int n FROM tenants WHERE slug = $1', [SLUG]);
  comprueba('el cliente de prueba se ha borrado en cascada', resto.rows[0].n === 0);

  console.log('\n%s  %d comprobaciones, %d fallos\n',
              fallos ? '✗ UNA PETICION PUEDE TUMBAR LA PLATAFORMA' : '✓ ninguna peticion tumba la plataforma',
              ok + fallos, fallos);
  await pg.close();
  process.exit(fallos ? 1 : 0);
})().catch(async (err) => {
  console.error('\n[test] error inesperado:', err.message);
  console.error(err.stack);
  try { await paraServidor(servidor); } catch { /* mejor esfuerzo */ }
  try { await limpia(); await pg.close(); } catch { /* nada que hacer */ }
  process.exit(1);
});
