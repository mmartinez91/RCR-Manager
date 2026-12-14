'use strict';
// =====================================================================
// Prueba de la ingesta de DATOS GENERICOS: canales del nucleo de datos
// (MSG_DATA) y tramas del tunel serie (MSG_SERIAL), de punta a punta por
// HTTP, como los subiria un router.
//
// Lo que vigila, y por que:
//
//  · Que los bytes se lean IGUAL que en el firmware. Los vectores de [1] son
//    los mismos que la autoprueba de C++ (firmware lib/datacore/src/
//    selftest.cpp) y que la de tools/banco/banco.py: si alguien toca una
//    escala en un lado y no en el otro, falla aqui.
//  · Que los dos routers no dupliquen nada: ni la muestra de un MSG_DATA, ni
//    una trama serie recompuesta, tampoco subiendo a la vez.
//  · Que un sensor que no contesta no se lea como un 0, y que una trama que
//    trae solo parte de los canales no borre los demas.
//  · Que una trama serie a medias no se entregue nunca como buena.
//
// Trabaja sobre un cliente de usar y tirar y lo borra al terminar.
// Requiere el servidor arrancado (npm start).
// =====================================================================
const path = require('path');
const crypto = require('crypto');
require('dotenv').config({ path: path.join(__dirname, '..', '.env') });
const pg = require('../server/pg');
const T = require('../server/tenants');

const PORT = process.env.PORT || 8080;
const BASE = `http://localhost:${PORT}`;
const SLUG = 'zzz-prueba-datos';
const DOMINIO = 'prueba-datos.invalid';

const MSG_DATA = 8;
const MSG_SERIAL = 9;

let ok = 0;
let fallos = 0;
function comprueba(nombre, cond, detalle) {
  if (cond) { ok++; console.log('  ok   · %s', nombre); }
  else { fallos++; console.error('  FALLO· %s%s', nombre, detalle !== undefined ? ' → ' + detalle : ''); }
}

async function post(token, msg) {
  const res = await fetch(`${BASE}/api/t/${SLUG}/ingest`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-RCR-Token': token },
    body: JSON.stringify(msg),
  });
  const body = await res.json().catch(() => ({}));
  return { status: res.status, ...body };
}

function envoltura(msgType, hex, { msgId = 1, gw = 5, origen = 1 } = {}) {
  return {
    msgType, originId: origen, msgId, nodeType: 0, hopCount: 1, lastRelay: origen,
    gatewayId: gw, rxRssi: -40, rxSnr: 9.5, payload: { hex },
  };
}

// --- codificacion, igual que el firmware ---------------------------------
function el(canal, tipo, raw, bytes, conSigno = false) {
  const b = Buffer.alloc(2 + bytes);
  b[0] = canal; b[1] = tipo;
  let v = BigInt(raw);
  if (v < 0n) v += 1n << BigInt(8 * bytes);
  for (let i = 0; i < bytes; i++) b[2 + i] = Number((v >> BigInt(8 * i)) & 0xffn);
  return b;
}
const datos = (flags, ...els) => Buffer.concat([Buffer.from([flags]), ...els]).toString('hex');

// Fragmentos del tunel: [puerto][seq][indice<<4|total][destino 2B][datos <= 41]
function fragmentos(trama, seq, puerto = 1, destino = 0xffff) {
  const total = Math.ceil(trama.length / 41);
  return Array.from({ length: total }, (_, i) => Buffer.concat([
    Buffer.from([puerto, seq, (i << 4) | total, destino & 0xff, destino >> 8]),
    trama.subarray(i * 41, (i + 1) * 41),
  ]).toString('hex'));
}

// --- siembra ---------------------------------------------------------------
async function siembra() {
  const t = await T.crearTenant({ slug: SLUG, name: 'Cliente de prueba de datos' });
  const dentro = await pg.withTenant(t.id, async (c) => {
    const sitio = await c.one(
      `INSERT INTO sites (tenant_id, slug, name) VALUES ($1,'principal','Principal') RETURNING id`,
      [t.id]);
    const red = await c.one(
      `INSERT INTO networks (tenant_id, site_id, slug, name, kind, protocol_version)
       VALUES ($1,$2,'red-1','Red 1','rcr-mesh',3) RETURNING id`, [t.id, sitio.id]);
    const perfil = await c.one(
      `SELECT id FROM device_profiles WHERE slug = 'rcr-camara-termica' AND tenant_id IS NULL`);
    const perfilRtr = await c.one(
      `SELECT id FROM device_profiles WHERE slug = 'rcr-router' AND tenant_id IS NULL`);
    const nodo = await c.one(
      `INSERT INTO nodes (tenant_id, network_id, node_addr, profile_id, name, role)
       VALUES ($1,$2,1,$3,'Nodo de campo','sensor') RETURNING id`, [t.id, red.id, perfil.id]);
    for (const gw of [5, 6]) {
      await c.query(
        `INSERT INTO nodes (tenant_id, network_id, node_addr, profile_id, name, role)
         VALUES ($1,$2,$3,$4,$5,'router')`, [t.id, red.id, gw, perfilRtr.id, `Router ${gw}`]);
    }
    return { red: red.id, nodo: nodo.id };
  });
  const tokens = {};
  for (const gw of [5, 6]) {
    tokens[gw] = (await T.emitirCredencial({
      tenantId: t.id, networkId: dentro.red, nodeAddr: gw, label: `prueba gw ${gw}` })).token;
  }
  const email = `viewer@${DOMINIO}`;
  const clave = crypto.randomBytes(18).toString('base64url');
  const u = await T.crearUsuario({ email, password: clave });
  await T.asignarRol({ userId: u.id, tenantId: t.id, role: 'viewer' });
  return { id: t.id, ...dentro, tokens, email, clave };
}

async function limpia() {
  await pg.control('DELETE FROM tenants WHERE slug = $1', [SLUG]);
  await pg.control('DELETE FROM users WHERE email LIKE $1', ['%' + DOMINIO]);
}

const enCliente = (id, sql, args) => pg.withTenant(id, (c) => c.all(sql, args), { readOnly: true });

(async () => {
  await limpia();
  const C = await siembra();
  const [t5, t6] = [C.tokens[5], C.tokens[6]];
  const muestras = (kind) => enCliente(C.id,
    `SELECT payload FROM telemetry_samples WHERE node_id = $1 AND payload->>'kind' = $2
      ORDER BY ts`, [C.nodo, kind]);
  const canales = async () => (await enCliente(C.id,
    'SELECT state FROM node_state WHERE node_id = $1', [C.nodo]))[0].state.canales || {};

  // -------------------------------------------------------------------
  console.log('\n[1] MSG_DATA: se lee igual que en el firmware');
  const hex1 = datos(0x00,
    el(1, 0x10, -125, 2, true),         // -12,5 C
    el(2, 0x03, 4000000000, 4),         // contador de 32 bits sin signo
    el(3, 0x00, 1, 1),                  // canal 3: sin respuesta
    el(4, 0x21, -2147483648, 4, true),  // minimo de RAW_I32
    el(5, 0x11, 126, 1));               // 63 %
  let r = await post(t5, envoltura(MSG_DATA, hex1, { msgId: 100 }));
  comprueba('se acepta como datos', r.status === 200 && r.action === 'data', JSON.stringify(r));
  let ch = await canales();
  comprueba('temperatura negativa', ch['1'] && ch['1'].valor === -12.5 && ch['1'].unidad === 'C',
            JSON.stringify(ch['1']));
  comprueba('contador de 32 bits sin signo', ch['2'] && ch['2'].valor === 4000000000);
  comprueba('minimo de RAW_I32', ch['4'] && ch['4'].valor === -2147483648);
  comprueba('humedad en pasos de 0,5 %', ch['5'] && ch['5'].valor === 63);
  comprueba('un sensor que no contesta es un ERROR, no un 0',
            ch['3'] && ch['3'].error === 1 && ch['3'].valor === undefined, JSON.stringify(ch['3']));

  // -------------------------------------------------------------------
  console.log('\n[2] Los dos routers suben la misma trama');
  r = await post(t6, envoltura(MSG_DATA, hex1, { msgId: 100, gw: 6 }));
  comprueba('la segunda entrega se reconoce como duplicada', r.action === 'deduplicated',
            JSON.stringify(r));
  comprueba('y solo hay UNA muestra', (await muestras('datos')).length === 1);
  const simultaneas = await Promise.all([
    post(t5, envoltura(MSG_DATA, datos(0, el(1, 0x10, 210, 2, true)), { msgId: 101 })),
    post(t6, envoltura(MSG_DATA, datos(0, el(1, 0x10, 210, 2, true)), { msgId: 101, gw: 6 })),
  ]);
  comprueba('a la vez, una se guarda y la otra se descarta',
            simultaneas.map((x) => x.action).sort().join(',') === 'data,deduplicated',
            JSON.stringify(simultaneas));
  comprueba('dos muestras en total', (await muestras('datos')).length === 2);

  // -------------------------------------------------------------------
  console.log('\n[3] Una trama con PARTE de los canales no borra los demas');
  ch = await canales();
  comprueba('el canal 1 se actualiza (21,0 C)', ch['1'].valor === 21);
  comprueba('el canal 2 sigue ahi aunque no venia', ch['2'] && ch['2'].valor === 4000000000);
  await post(t5, envoltura(MSG_DATA, datos(0, el(1, 0x00, 2, 1)), { msgId: 102 }));
  ch = await canales();
  comprueba('un fallo conserva el ultimo valor bueno al lado',
            ch['1'].error === 2 && ch['1'].valor === 21, JSON.stringify(ch['1']));
  // El canal 3 esta en error desde [1]; ahora contesta
  await post(t5, envoltura(MSG_DATA, datos(0, el(3, 0x10, 199, 2, true)), { msgId: 103 }));
  ch = await canales();
  comprueba('y una lectura buena borra el error anterior',
            ch['3'].valor === 19.9 && ch['3'].error === undefined, JSON.stringify(ch['3']));

  // -------------------------------------------------------------------
  console.log('\n[4] Lo mal formado se rechaza, no se guarda a medias');
  r = await post(t5, envoltura(MSG_DATA, '000110', { msgId: 104 }));
  comprueba('elemento truncado: 400', r.status === 400, JSON.stringify(r));
  r = await post(t5, envoltura(MSG_DATA, '00017f00', { msgId: 105 }));
  comprueba('tipo desconocido: 400', r.status === 400, JSON.stringify(r));
  r = await post(t5, envoltura(MSG_DATA, 'zz', { msgId: 106 }));
  comprueba('hex invalido: 400', r.status === 400, JSON.stringify(r));
  r = await post(t5, envoltura(MSG_DATA, '00'.repeat(47), { msgId: 107 }));
  comprueba('mas largo que un payload de la malla: 400', r.status === 400, JSON.stringify(r));

  // -------------------------------------------------------------------
  console.log('\n[5] MSG_SERIAL: recomposicion de una trama de 3 fragmentos');
  // 100 B exactos: 41 + 41 + 18, tres fragmentos
  const trama1 = Buffer.from(
    'C1;SEQ=7;LEN=100;Z0=T41.0,X120,Y0;Z1=T42.1,X161,Y29;Z2=T43.2,X202,Y58;Z3=T44.3,X243'
      .padEnd(98, '.') + '\r\n');
  const f1 = fragmentos(trama1, 7);
  comprueba('la trama de prueba son 3 fragmentos', f1.length === 3, f1.length);
  // Desordenados y repartidos entre los dos routers, como en una malla
  r = await post(t5, envoltura(MSG_SERIAL, f1[2], { msgId: 200 }));
  comprueba('el ultimo fragmento primero: espera', r.action === 'serial-fragment' && r.have === 1,
            JSON.stringify(r));
  r = await post(t6, envoltura(MSG_SERIAL, f1[0], { msgId: 198, gw: 6 }));
  comprueba('el primero por el otro router: espera', r.action === 'serial-fragment' && r.have === 2);
  r = await post(t5, envoltura(MSG_SERIAL, f1[1], { msgId: 199 }));
  comprueba('con el que faltaba se entrega la trama', r.action === 'serial-frame' &&
            r.bytes === trama1.length && r.frags === 3, JSON.stringify(r));
  let ser = await muestras('serie');
  comprueba('la trama guardada es IDENTICA byte a byte',
            ser.length === 1 && ser[0].payload.hex === trama1.toString('hex'));
  comprueba('y anota por que routers entro',
            JSON.stringify((ser[0].payload.gateways || []).sort()) === '[5,6]',
            JSON.stringify(ser[0] && ser[0].payload.gateways));

  // -------------------------------------------------------------------
  console.log('\n[6] Reenvios y segundo router despues de entregada');
  r = await post(t6, envoltura(MSG_SERIAL, f1[1], { msgId: 199, gw: 6 }));
  comprueba('un fragmento de una trama ya entregada es duplicado', r.action === 'serial-duplicate',
            JSON.stringify(r));
  comprueba('y no se entrega dos veces', (await muestras('serie')).length === 1);

  // -------------------------------------------------------------------
  console.log('\n[7] Los dos routers suben TODOS los fragmentos a la vez');
  const trama2 = crypto.randomBytes(120);
  const f2 = fragmentos(trama2, 8);
  const todas = await Promise.all(f2.flatMap((h, i) => [
    post(t5, envoltura(MSG_SERIAL, h, { msgId: 300 + i })),
    post(t6, envoltura(MSG_SERIAL, h, { msgId: 300 + i, gw: 6 })),
  ]));
  comprueba('ninguna peticion falla', todas.every((x) => x.status === 200), JSON.stringify(todas));
  comprueba('exactamente UNA entrega de la trama',
            todas.filter((x) => x.action === 'serial-frame').length === 1,
            todas.map((x) => x.action).join(','));
  ser = await muestras('serie');
  comprueba('y es la trama correcta', ser.length === 2 && ser[1].payload.hex === trama2.toString('hex'));

  // -------------------------------------------------------------------
  console.log('\n[8] Una trama a medias no se entrega');
  const trama3 = Buffer.alloc(100, 0x41);
  const f3 = fragmentos(trama3, 9);
  await post(t5, envoltura(MSG_SERIAL, f3[0], { msgId: 400 }));
  await post(t5, envoltura(MSG_SERIAL, f3[2], { msgId: 402 }));
  comprueba('falta el fragmento 1: no hay trama nueva', (await muestras('serie')).length === 2);
  const fila = (await enCliente(C.id,
    'SELECT completed_at, fragments FROM serial_frames WHERE node_id = $1 AND seq = 9', [C.nodo]))[0];
  comprueba('queda como incompleta con los fragmentos 0 y 2',
            fila && fila.completed_at === null &&
            JSON.stringify(Object.keys(fila.fragments).sort()) === '["0","2"]');

  // -------------------------------------------------------------------
  console.log('\n[9] El seq da la vuelta: una fila vieja es otra trama');
  // Se envejece la trama del seq 7 en vez de esperar 5 minutos de verdad
  await pg.withTenant(C.id, (c) => c.query(
    `UPDATE serial_frames SET started_at = now() - interval '6 minutes'
      WHERE node_id = $1 AND seq = 7`, [C.nodo]));
  const trama4 = Buffer.from('otra trama distinta con el mismo seq\r\n');
  r = await post(t5, envoltura(MSG_SERIAL, fragmentos(trama4, 7)[0], { msgId: 500 }));
  comprueba('se entrega como trama nueva, no como duplicado', r.action === 'serial-frame',
            JSON.stringify(r));
  ser = await muestras('serie');
  comprueba('con su propio contenido',
            ser.length === 3 && ser[2].payload.hex === trama4.toString('hex'));

  // -------------------------------------------------------------------
  console.log('\n[10] Fragmentos mal formados');
  const corto = Buffer.from([1, 10, (0 << 4) | 2, 0xff, 0xff, 1, 2, 3]).toString('hex');
  r = await post(t5, envoltura(MSG_SERIAL, corto, { msgId: 600 }));
  comprueba('un fragmento intermedio que no va lleno: 400', r.status === 400, JSON.stringify(r));
  const indiceMalo = Buffer.from([1, 11, (3 << 4) | 2, 0xff, 0xff, 1]).toString('hex');
  r = await post(t5, envoltura(MSG_SERIAL, indiceMalo, { msgId: 601 }));
  comprueba('indice fuera del total: 400', r.status === 400, JSON.stringify(r));

  // -------------------------------------------------------------------
  console.log('\n[11] Lo que ve el panel (GET /api/nodes/1/datos)');
  const login = await fetch(`${BASE}/api/auth/login`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: C.email, password: C.clave }) });
  const sesion = await login.json().catch(() => ({}));
  const api = await fetch(`${BASE}/api/nodes/1/datos?network=red-1`,
    { headers: { Authorization: 'Bearer ' + sesion.token } });
  const vista = await api.json().catch(() => ({}));
  comprueba('responde con sesion de lectura', api.status === 200, `${api.status} ${JSON.stringify(vista)}`);
  comprueba('los canales, ordenados',
            Array.isArray(vista.canales) && vista.canales.map((x) => x.canal).join(',') === '1,2,3,4,5',
            JSON.stringify(vista.canales && vista.canales.map((x) => x.canal)));
  comprueba('las tramas serie completas', Array.isArray(vista.tramas) && vista.tramas.length === 3);
  // La incompleta tiene menos de un minuto: todavia puede estar en camino
  comprueba('una trama a medias de hace segundos aun no cuenta como perdida',
            Array.isArray(vista.incompletas) && vista.incompletas.length === 0);
  await pg.withTenant(C.id, (c) => c.query(
    `UPDATE serial_frames SET started_at = now() - interval '2 minutes'
      WHERE node_id = $1 AND seq = 9`, [C.nodo]));
  const vista2 = await (await fetch(`${BASE}/api/nodes/1/datos?network=red-1`,
    { headers: { Authorization: 'Bearer ' + sesion.token } })).json();
  comprueba('pasado el minuto, se ensena como incompleta (2 de 3)',
            vista2.incompletas.length === 1 && vista2.incompletas[0].recibidos === 2 &&
            vista2.incompletas[0].total === 3, JSON.stringify(vista2.incompletas));

  // -------------------------------------------------------------------
  console.log('\n[13] MSG_SERIAL recompuesto por el router (firmware ed6d9d6)');
  // Desde ed6d9d6 el router sube la trama ENTERA: { puerto, seq, frags, n, hex }.
  // msgId es el del ultimo fragmento y NO identifica la trama.
  const trama = (bytes, seq, msgId, gw = 5, extra = {}) => ({
    msgType: MSG_SERIAL, originId: 1, msgId, nodeType: 0, hopCount: 1, lastRelay: 1,
    gatewayId: gw, rxRssi: -40, rxSnr: 9.5,
    payload: { puerto: 1, seq, frags: Math.ceil(bytes.length / 41), n: bytes.length,
               hex: bytes.toString('hex'), ...extra },
  });
  const t256 = crypto.randomBytes(256);
  const antes = (await muestras('serie')).length;
  r = await post(t5, trama(t256, 21, 700));
  comprueba('una trama de 256 B entra entera', r.action === 'serial-frame' && r.bytes === 256 &&
            r.frags === 7, JSON.stringify(r));
  r = await post(t6, trama(t256, 21, 712, 6));
  comprueba('la copia del segundo router es duplicada (aunque traiga otro msgId)',
            r.action === 'serial-duplicate', JSON.stringify(r));
  ser = await muestras('serie');
  comprueba('una sola muestra, identica byte a byte',
            ser.length === antes + 1 && ser[ser.length - 1].payload.hex === t256.toString('hex'));
  const filaRec = (await enCliente(C.id,
    'SELECT gateways FROM serial_frames WHERE node_id = $1 AND seq = 21', [C.nodo]))[0];
  comprueba('y anota los dos routers', JSON.stringify((filaRec.gateways || []).sort()) === '[5,6]',
            JSON.stringify(filaRec && filaRec.gateways));

  const tPar = crypto.randomBytes(90);
  const par = await Promise.all([post(t5, trama(tPar, 22, 720)), post(t6, trama(tPar, 22, 721, 6))]);
  comprueba('las dos copias a la vez: una se guarda y otra se descarta',
            par.map((x) => x.action).sort().join(',') === 'serial-duplicate,serial-frame',
            JSON.stringify(par));

  // El nodo reinicia: su seq vuelve a empezar y repite numero con otros bytes
  const tReinicio = Buffer.from('trama nueva tras reiniciar el nodo, mismo seq\r\n');
  r = await post(t5, trama(tReinicio, 21, 730));
  comprueba('mismo seq con OTRO contenido es una trama nueva, no un duplicado',
            r.action === 'serial-frame', JSON.stringify(r));
  ser = await muestras('serie');
  comprueba('con su contenido', ser[ser.length - 1].payload.hex === tReinicio.toString('hex'));

  r = await post(t5, trama(Buffer.from('abc'), 23, 740, 5, { n: 4 }));
  comprueba('n que no cuadra con el hex: 400', r.status === 400, JSON.stringify(r));
  r = await post(t5, trama(crypto.randomBytes(301), 24, 741));
  comprueba('mas de 300 B: 400', r.status === 400, JSON.stringify(r));
  r = await post(t5, trama(Buffer.from('abc'), 256, 742));
  comprueba('seq fuera de 8 bits: 400', r.status === 400, JSON.stringify(r));

  // -------------------------------------------------------------------
  console.log('\n[14] linkType: por donde sale a Internet el router');
  const estadoRouter = async (addr) => {
    const f = await enCliente(C.id,
      `SELECT s.state FROM node_state s JOIN nodes n ON n.id = s.node_id
        WHERE n.network_id = $1 AND n.node_addr = $2`, [C.red, addr]);
    return f[0] ? f[0].state : null;
  };
  // La telemetria del propio router (publishDirect) trae su enlace
  r = await post(t5, { msgType: 3, originId: 5, msgId: 800, nodeType: 2, hopCount: 0,
                       lastRelay: 5, gatewayId: 5, rxRssi: -60, rxSnr: 0, linkType: '4g',
                       payload: { batteryPct: 95 } });
  comprueba('la telemetria del router se acepta', r.status === 200, JSON.stringify(r));
  let er = await estadoRouter(5);
  comprueba('el router 5 queda como 4G desde su PRIMER mensaje', er && er.link_type === '4g',
            JSON.stringify(er));
  await post(t5, { ...envoltura(MSG_DATA, datos(0, el(1, 0x10, 215, 2, true)), { msgId: 801 }),
                   linkType: 'wifi' });
  er = await estadoRouter(5);
  comprueba('un dato de otro nodo que entra por el 5 actualiza el enlace DEL ROUTER',
            er.link_type === 'wifi', JSON.stringify(er));
  const nodoCampo = await estadoRouter(1);
  comprueba('y no se anota en el nodo de campo', nodoCampo && nodoCampo.link_type === undefined);
  await post(t5, { ...envoltura(MSG_DATA, datos(0, el(1, 0x10, 216, 2, true)), { msgId: 802 }),
                   linkType: 'satelite' });
  await post(t5, envoltura(MSG_DATA, datos(0, el(1, 0x10, 217, 2, true)), { msgId: 803 }));
  er = await estadoRouter(5);
  comprueba('un valor desconocido o ausente no lo cambia (firmware anterior)',
            er.link_type === 'wifi', JSON.stringify(er));

  // -------------------------------------------------------------------
  console.log('\n[15] ALARM_STATE: un evento por canal (firmware 92af0f3)');
  // [canal][0x30][estado]: bit0 entra/sale, bit1 bajo/alto, bits 2-3 prioridad
  const estadoAlarma = (canal, activa, bajo, prio) =>
    el(canal, 0x30, (activa ? 1 : 0) | (bajo ? 2 : 0) | (prio << 2), 1);
  const eventosCanal = () => enCliente(C.id,
    `SELECT status, severity, deliveries, payload FROM events
      WHERE node_id = $1 AND kind = 'umbral-canal' ORDER BY first_seen`, [C.nodo]);

  // El ejemplo real del banco: 06 0110 5401 0130 09
  r = await post(t5, envoltura(MSG_DATA, datos(0x06, el(1, 0x10, 340, 2, true),
                                               estadoAlarma(1, true, false, 2)), { msgId: 900 }));
  comprueba('la entrada en alarma abre un evento', r.action === 'data' &&
            r.events && r.events.abiertos === 1, JSON.stringify(r));
  let evs = await eventosCanal();
  comprueba('activo, critico, con canal, valor y unidad',
            evs.length === 1 && evs[0].status === 'active' && evs[0].severity === 'critical' &&
            evs[0].payload.canal === 1 && evs[0].payload.valor === 34 &&
            evs[0].payload.unidad === 'C' && evs[0].payload.umbral === 'alto',
            JSON.stringify(evs));
  r = await post(t6, envoltura(MSG_DATA, datos(0x06, el(1, 0x10, 340, 2, true),
                                               estadoAlarma(1, true, false, 2)), { msgId: 900, gw: 6 }));
  comprueba('la copia del segundo router no abre otro', r.action === 'deduplicated' &&
            (await eventosCanal()).length === 1, JSON.stringify(r));
  await post(t5, envoltura(MSG_DATA, datos(0x06, el(1, 0x10, 351, 2, true),
                                           estadoAlarma(1, true, false, 2)), { msgId: 901 }));
  evs = await eventosCanal();
  comprueba('una entrada repetida se consolida en el abierto',
            evs.length === 1 && evs[0].deliveries === 2 && evs[0].payload.ultimo_valor === 35.1,
            JSON.stringify(evs));

  r = await post(t5, envoltura(MSG_DATA, datos(0x04, el(1, 0x10, 280, 2, true),
                                               estadoAlarma(1, false, false, 2)), { msgId: 902 }));
  evs = await eventosCanal();
  comprueba('la salida lo cierra', r.events && r.events.cerrados === 1 && evs.length === 1 &&
            evs[0].status === 'cleared' && evs[0].payload.valor_salida === 28,
            JSON.stringify({ r, evs }));

  r = await post(t5, envoltura(MSG_DATA, datos(0x04, el(9, 0x19, 260, 2),
                                               estadoAlarma(9, false, true, 1)), { msgId: 903 }));
  evs = await eventosCanal();
  const huerfana = evs.find((x) => x.payload.canal === 9);
  comprueba('una salida sin entrada queda registrada, ya cerrada',
            huerfana && huerfana.status === 'cleared' && huerfana.payload.salida_sin_entrada === true,
            JSON.stringify(evs));
  comprueba('con la gravedad de la trama (aviso -> warning) y umbral bajo',
            huerfana && huerfana.severity === 'warning' && huerfana.payload.umbral === 'bajo');

  await post(t5, envoltura(MSG_DATA, datos(0x04, el(2, 0x11, 120, 1)), { msgId: 904 }));
  comprueba('firmware sin ALARM_STATE (solo el flag): no se inventa un evento',
            (await eventosCanal()).length === 2);

  // Los eventos de canal no pisan los de fuego: los eventId del firmware son
  // 0..65535 y estos van con source_event_id negativo
  const ids = await enCliente(C.id,
    `SELECT min(source_event_id)::text AS m FROM events WHERE node_id = $1 AND kind = 'umbral-canal'`,
    [C.nodo]);
  comprueba('source_event_id fuera del rango de los eventId del firmware',
            Number(ids[0].m) < 0, ids[0].m);

  // -------------------------------------------------------------------
  console.log('\n[16] FRAME_ID: reintentos con msgId nuevo (acuse de MSG_DATA)');
  // [flags][00 31 id_lo id_hi][elementos]: canal 0, justo detras de los flags.
  // El reintento son EXACTAMENTE los mismos bytes de payload con msgId nuevo.
  const fid = (id) => el(0, 0x31, id, 2);
  const entra7 = datos(0x06, fid(0xbeef), el(7, 0x10, 410, 2, true), estadoAlarma(7, true, false, 2));
  r = await post(t5, envoltura(MSG_DATA, entra7, { msgId: 2000 }));
  comprueba('una trama con FRAME_ID abre su evento', r.action === 'data' &&
            r.events && r.events.abiertos === 1, JSON.stringify(r));
  r = await post(t5, envoltura(MSG_DATA, entra7, { msgId: 2001 }));
  comprueba('su reintento (msgId nuevo, mismos bytes) es duplicado', r.action === 'deduplicated',
            JSON.stringify(r));
  r = await post(t6, envoltura(MSG_DATA, entra7, { msgId: 2002, gw: 6 }));
  comprueba('y la copia del otro router de otro reintento, tambien', r.action === 'deduplicated',
            JSON.stringify(r));
  const muestras7 = (await muestras('datos')).filter((x) => x.payload.frame_id === 0xbeef);
  comprueba('una sola muestra, con frame_id', muestras7.length === 1, muestras7.length);

  const sale7 = datos(0x06, fid(0xbef0), el(7, 0x10, 300, 2, true), estadoAlarma(7, false, false, 2));
  r = await post(t5, envoltura(MSG_DATA, sale7, { msgId: 2003 }));
  comprueba('la salida cierra el evento', r.events && r.events.cerrados === 1, JSON.stringify(r));
  r = await post(t5, envoltura(MSG_DATA, sale7, { msgId: 2004 }));
  comprueba('el reintento de la SALIDA es duplicado', r.action === 'deduplicated', JSON.stringify(r));
  evs = (await eventosCanal()).filter((x) => x.payload.canal === 7);
  comprueba('y NO crea una "salida sin entrada" falsa',
            evs.length === 1 && evs[0].status === 'cleared' && !evs[0].payload.salida_sin_entrada,
            JSON.stringify(evs));

  // Caso medido en banco: el nodo no oye acuse en 5 intentos y reenvia el
  // estado ACTUAL con FRAME_ID nuevo. Es otra trama, pero la MISMA salida.
  const sale7bis = datos(0x06, fid(0xbef1), el(7, 0x10, 299, 2, true), estadoAlarma(7, false, false, 2));
  r = await post(t5, envoltura(MSG_DATA, sale7bis, { msgId: 2005 }));
  evs = (await eventosCanal()).filter((x) => x.payload.canal === 7);
  comprueba('una salida repetida con FRAME_ID nuevo se anota en el evento cerrado',
            r.action === 'data' && evs.length === 1 && evs[0].payload.salidas_repetidas === 1 &&
            !(r.events && r.events.cerrados), JSON.stringify({ r, evs }));
  // Pasados los 10 minutos ya no es repeticion: es una salida sin entrada
  await pg.withTenant(C.id, (c) => c.query(
    `UPDATE events SET cleared_at = now() - interval '11 minutes'
      WHERE node_id = $1 AND kind = 'umbral-canal' AND payload->>'canal' = '7'`, [C.nodo]));
  r = await post(t5, envoltura(MSG_DATA, datos(0x06, fid(0xbef2), el(7, 0x10, 298, 2, true),
                                               estadoAlarma(7, false, false, 2)), { msgId: 2006 }));
  evs = (await eventosCanal()).filter((x) => x.payload.canal === 7);
  comprueba('pasados 10 min, la salida suelta si queda como "salida sin entrada"',
            evs.length === 2 && evs[1].payload.salida_sin_entrada === true, JSON.stringify(evs));

  // El contador arranca en un valor aleatorio en cada reinicio: el mismo
  // FRAME_ID con otros bytes es OTRA trama
  const otra = datos(0x06, fid(0xbeef), el(7, 0x10, 420, 2, true), estadoAlarma(7, true, false, 2));
  r = await post(t5, envoltura(MSG_DATA, otra, { msgId: 5 }));
  comprueba('mismo FRAME_ID con otro contenido (tras reiniciar) es trama nueva',
            r.action === 'data' && r.events && r.events.abiertos === 1, JSON.stringify(r));

  // Agotados los intentos, el nodo reenvia el estado ACTUAL con FRAME_ID nuevo:
  // una entrada repetida, que se consolida en el abierto
  const reenvio = datos(0x06, fid(0x0101), el(7, 0x10, 425, 2, true), estadoAlarma(7, true, false, 2));
  r = await post(t5, envoltura(MSG_DATA, reenvio, { msgId: 6 }));
  evs = (await eventosCanal()).filter((x) => x.payload.canal === 7 && x.status !== 'cleared');
  comprueba('el reenvio con FRAME_ID nuevo tras agotar intentos se consolida',
            r.action === 'data' && evs.length === 1 && evs[0].deliveries === 2, JSON.stringify(evs));

  r = await post(t5, envoltura(MSG_DATA, datos(0x06, el(3, 0x31, 1, 2)), { msgId: 7 }));
  comprueba('FRAME_ID fuera del canal 0: 400', r.status === 400, JSON.stringify(r));

  // -------------------------------------------------------------------
  // Mismos vectores que la autoprueba del firmware (selftest.cpp, "Tipos
  // compuestos (v3)") y los ejemplos de docs/datos-genericos.md §1.
  console.log('\n[16b] Tipos v3: compuestos, GPS y errores nuevos');
  const pos = Buffer.alloc(10);
  pos[0] = 10; pos[1] = 0x40;
  pos.writeInt32LE(384612345, 2);       // lat 38,4612345
  pos.writeInt32LE(-7012345, 6);        // lon -0,7012345: negativa
  const foco = Buffer.alloc(8);
  foco[0] = 11; foco[1] = 0x41;
  foco.writeUInt16LE(320, 2); foco.writeUInt16LE(255, 4); foco.writeInt16LE(-125, 6);
  const hexV3 = datos(0x00, pos, foco,
    el(12, 0x1A, 87, 1),                // 87 %
    el(13, 0x1B, -12, 2, true),         // altitud bajo el nivel del mar
    el(14, 0x1C, 123, 2),               // 12,3 km/h
    el(15, 0x1D, 2500, 4));             // 2.500 m a la base
  r = await post(t5, envoltura(MSG_DATA, hexV3, { msgId: 150 }));
  comprueba('trama con todos los tipos v3 aceptada', r.status === 200 && r.action === 'data',
            JSON.stringify(r));
  ch = await canales();
  comprueba('posicion en grados, longitud negativa',
            ch['10'] && ch['10'].tipo === 'POSITION' && ch['10'].valor.lat === 38.4612345 &&
            ch['10'].valor.lon === -0.7012345, JSON.stringify(ch['10']));
  comprueba('foco termico: pixel y temperatura negativa',
            ch['11'] && ch['11'].valor.x === 320 && ch['11'].valor.y === 255 &&
            ch['11'].valor.t === -12.5, JSON.stringify(ch['11']));
  comprueba('porcentaje, altitud con signo, velocidad y distancia',
            ch['12'].valor === 87 && ch['13'].valor === -12 && ch['14'].valor === 12.3 &&
            ch['15'].valor === 2500 && ch['15'].unidad === 'm',
            JSON.stringify([ch['12'], ch['13'], ch['14'], ch['15']]));
  await post(t5, envoltura(MSG_DATA, datos(0, el(10, 0x00, 6, 1), el(16, 0x00, 5, 1)),
                           { msgId: 151 }));
  ch = await canales();
  comprueba('sin fix: error 6 y se conserva la ultima posicion buena',
            ch['10'].error === 6 && ch['10'].valor.lat === 38.4612345, JSON.stringify(ch['10']));
  comprueba('lazo 4-20 mA abierto: error 5 con su texto',
            ch['16'].error === 5 && /lazo/.test(ch['16'].texto), JSON.stringify(ch['16']));
  const malaPos = Buffer.from(pos);
  malaPos.writeInt32LE(1800000000, 2);  // 180 grados de latitud
  r = await post(t5, envoltura(MSG_DATA, datos(0, malaPos), { msgId: 152 }));
  comprueba('una latitud imposible rechaza la trama: 400', r.status === 400, JSON.stringify(r));
  // Geovalla: el canal de distancia sale del radio y la trama trae la posicion.
  r = await post(t5, envoltura(MSG_DATA, datos(0x06, pos, el(15, 0x1D, 2731, 4),
                                               estadoAlarma(15, true, false, 2)), { msgId: 153 }));
  evs = (await eventosCanal()).filter((x) => x.payload.canal === 15);
  comprueba('la alarma de geovalla lleva la posicion GPS de la trama',
            r.action === 'data' && evs.length === 1 && evs[0].payload.valor === 2731 &&
            evs[0].payload.posicion && evs[0].payload.posicion.lat === 38.4612345,
            JSON.stringify(evs));

  // -------------------------------------------------------------------
  console.log('\n[17] Limpieza');
  await limpia();
  const resto = await pg.control('SELECT count(*)::int n FROM tenants WHERE slug = $1', [SLUG]);
  comprueba('el cliente de prueba se ha borrado en cascada', resto.rows[0].n === 0);

  console.log('\n%s  %d comprobaciones, %d fallos\n',
              fallos ? '✗ LA INGESTA DE DATOS HA CAMBIADO DE COMPORTAMIENTO' : '✓ datos genericos verificados',
              ok + fallos, fallos);
  await pg.close();
  process.exit(fallos ? 1 : 0);
})().catch(async (err) => {
  console.error('\n[test] error inesperado:', err.message);
  console.error(err.stack);
  try { await limpia(); await pg.close(); } catch { /* nada que hacer */ }
  process.exit(1);
});
