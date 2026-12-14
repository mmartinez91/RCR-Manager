'use strict';
// =====================================================================
// Prueba de la entrada LoRaWAN estandar (server/lorawan.js), de punta a
// punta por HTTP, con cuerpos con la forma de los webhooks reales:
//
//   ChirpStack v4, integracion HTTP: POST ...?event=up, uplink en el cuerpo
//   The Things Stack v3, webhook:    uplink_message dentro del cuerpo
//
// Lo que vigila:
//  · Que el cliente y la red los decida la CREDENCIAL y el dispositivo el
//    DevEUI dado de alta, nunca el cuerpo.
//  · Que los valores que decodifico el servidor de red lleguen como canales,
//    y que un nodo propio con nuestro formato de canales tambien.
//  · Que un reintento del webhook no duplique la muestra, y que el fCnt que
//    vuelve a 0 tras un join no se tome por reintento.
//  · Que lo que no es un uplink se acepte sin guardar nada (un 4xx haria que
//    el servidor de red diera la integracion por rota).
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
const SLUG = 'zzz-prueba-lorawan';
const DOMINIO = 'prueba-lorawan.invalid';

const EUI_SENSOR = '70b3d57ed0011aa1';   // sensor comercial: decodifica el servidor de red
const EUI_PROPIO = '70b3d57ed0011aa2';   // nodo propio: canales del firmware
const EUI_SIN_CODEC = '70b3d57ed0011aa3';

let ok = 0;
let fallos = 0;
function comprueba(nombre, cond, detalle) {
  if (cond) { ok++; console.log('  ok   · %s', nombre); }
  else { fallos++; console.error('  FALLO· %s%s', nombre, detalle !== undefined ? ' → ' + detalle : ''); }
}

async function webhook(proveedor, token, cuerpo, query = '') {
  const res = await fetch(`${BASE}/api/t/${SLUG}/lorawan/${proveedor}${query}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-RCR-Token': token },
    body: JSON.stringify(cuerpo),
  });
  const body = await res.json().catch(() => ({}));
  return { status: res.status, ...body };
}

// ChirpStack v4 (integracion HTTP, evento "up")
function chirpstack({ devEui, fCnt, data, object, rx = [[-97, 8.5], [-110, -2]] }) {
  return {
    deduplicationId: crypto.randomUUID(), time: new Date().toISOString(),
    deviceInfo: { tenantName: 'x', applicationName: 'app', deviceProfileName: 'perfil',
                  deviceName: 'sensor', devEui },
    devAddr: '00f1e2d3', adr: true, dr: 5, fCnt, fPort: 2, confirmed: false,
    data: data === undefined ? 'AQID' : data,
    ...(object ? { object } : {}),
    rxInfo: rx.map(([rssi, snr], i) => ({ gatewayId: `a84041ffff00000${i}`, uplinkId: i, rssi, snr })),
    txInfo: { frequency: 868100000 },
  };
}

// The Things Stack v3 (webhook, mensaje de uplink)
function ttn({ devEui, fCnt, frm, decoded }) {
  return {
    end_device_ids: { device_id: 'eui-' + devEui, application_ids: { application_id: 'app' },
                      dev_eui: devEui.toUpperCase(), dev_addr: '260B1234' },
    received_at: new Date().toISOString(),
    uplink_message: {
      f_port: 1, f_cnt: fCnt, frm_payload: frm,
      ...(decoded ? { decoded_payload: decoded } : {}),
      rx_metadata: [
        { gateway_ids: { gateway_id: 'gw-uno', eui: 'B827EBFFFE000001' }, rssi: -88, channel_rssi: -88, snr: 9.25 },
        { gateway_ids: { gateway_id: 'gw-dos' }, rssi: -104, snr: 1.5 },
      ],
      settings: { data_rate: { lora: { bandwidth: 125000, spreading_factor: 7 } } },
    },
  };
}

async function siembra() {
  const t = await T.crearTenant({ slug: SLUG, name: 'Cliente de prueba LoRaWAN' });
  const dentro = await pg.withTenant(t.id, async (c) => {
    const sitio = await c.one(
      `INSERT INTO sites (tenant_id, slug, name) VALUES ($1,'principal','Principal') RETURNING id`, [t.id]);
    const lw = await c.one(
      `INSERT INTO networks (tenant_id, site_id, slug, name, kind)
       VALUES ($1,$2,'campo-lw','Sensores LoRaWAN','lorawan') RETURNING id`, [t.id, sitio.id]);
    const malla = await c.one(
      `INSERT INTO networks (tenant_id, site_id, slug, name, kind, protocol_version)
       VALUES ($1,$2,'malla','Malla RCR','rcr-mesh',3) RETURNING id`, [t.id, sitio.id]);
    return { lw: lw.id, malla: malla.id };
  });
  const tok = async (red, label) =>
    (await T.emitirCredencial({ tenantId: t.id, networkId: red, label })).token;
  const email = `admin@${DOMINIO}`;
  const clave = crypto.randomBytes(18).toString('base64url');
  const u = await T.crearUsuario({ email, password: clave });
  await T.asignarRol({ userId: u.id, tenantId: t.id, role: 'admin' });
  return { id: t.id, ...dentro, tokLw: await tok(dentro.lw, 'chirpstack'),
           tokMalla: await tok(dentro.malla, 'router malla'), email, clave };
}

async function limpia() {
  await pg.control('DELETE FROM tenants WHERE slug = $1', [SLUG]);
  await pg.control('DELETE FROM users WHERE email LIKE $1', ['%' + DOMINIO]);
}

(async () => {
  await limpia();
  const C = await siembra();
  const enCliente = (sql, args) => pg.withTenant(C.id, (c) => c.all(sql, args), { readOnly: true });

  // Sesion del panel para dar de alta por la API, como lo haria una persona
  const login = await fetch(`${BASE}/api/auth/login`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: C.email, password: C.clave }) });
  const sesion = (await login.json()).token;
  const api = async (metodo, ruta, cuerpo) => {
    const r = await fetch(BASE + ruta, { method: metodo,
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + sesion },
      body: cuerpo ? JSON.stringify(cuerpo) : undefined });
    return { status: r.status, ...(await r.json().catch(() => ({}))) };
  };

  // -------------------------------------------------------------------
  console.log('\n[1] Alta de dispositivos LoRaWAN por la API del panel');
  let r = await api('POST', '/api/nodes', { network: 'campo-lw', devEui: '70-B3-D5-7E-D0-01-1A-A1',
                                            name: 'Sonda de suelo' });
  comprueba('se da de alta por su DevEUI (y se normaliza)', r.status === 201 &&
            r.node.dev_eui === EUI_SENSOR && r.node.id === 1 && r.node.profile === 'lorawan-objeto',
            JSON.stringify(r));
  r = await api('POST', '/api/nodes', { network: 'campo-lw', devEui: EUI_PROPIO,
                                        profile: 'lorawan-datacore' });
  comprueba('el siguiente recibe el numero 2 y el perfil pedido',
            r.status === 201 && r.node.id === 2 && r.node.profile === 'lorawan-datacore',
            JSON.stringify(r));
  r = await api('POST', '/api/nodes', { network: 'campo-lw', devEui: EUI_SIN_CODEC });
  comprueba('tercer dispositivo', r.status === 201, JSON.stringify(r));
  r = await api('POST', '/api/nodes', { network: 'campo-lw', devEui: EUI_SENSOR });
  comprueba('el mismo DevEUI dos veces: 409', r.status === 409, JSON.stringify(r));
  r = await api('POST', '/api/nodes', { network: 'campo-lw', name: 'sin eui' });
  comprueba('en una red LoRaWAN sin DevEUI: 400', r.status === 400, JSON.stringify(r));
  r = await api('POST', '/api/nodes', { network: 'campo-lw', devEui: '1234' });
  comprueba('DevEUI mal formado: 400', r.status === 400, JSON.stringify(r));
  r = await api('POST', '/api/nodes', { network: 'malla', nodeAddr: 7, role: 'sensor',
                                        devEui: EUI_SENSOR });
  comprueba('un DevEUI en una red de la malla: 400', r.status === 400, JSON.stringify(r));

  // -------------------------------------------------------------------
  console.log('\n[2] ChirpStack: valores decodificados por el servidor de red');
  const obj = { temperature: 21.4, humidity: 63, battery: { voltage: 3.61, low: false },
                label: 'texto que no es un canal', lista: [1, 2] };
  r = await webhook('chirpstack', C.tokLw, chirpstack({ devEui: EUI_SENSOR, fCnt: 10, object: obj }),
                    '?event=up');
  comprueba('se acepta', r.status === 200 && r.action === 'data' && r.items === 4, JSON.stringify(r));
  let st = (await enCliente(
    `SELECT s.state, s.last_rssi_dbm, n.status FROM nodes n JOIN node_state s ON s.node_id = n.id
      WHERE n.dev_eui = $1`, [EUI_SENSOR]))[0];
  const ch = (st && st.state.canales) || {};
  comprueba('los numeros son canales', ch.temperature && ch.temperature.valor === 21.4 &&
            ch.humidity.valor === 63, JSON.stringify(ch));
  comprueba('lo anidado, con su ruta', ch['battery.voltage'] && ch['battery.voltage'].valor === 3.61 &&
            ch['battery.low'].valor === 0);
  comprueba('textos y listas no se inventan como canal', !ch.label && !ch.lista);
  comprueba('el RSSI es el del mejor gateway', st.last_rssi_dbm === -97, st.last_rssi_dbm);
  comprueba('el primer uplink lo pasa a activo', st.status === 'active', st.status);

  r = await webhook('chirpstack', C.tokLw, chirpstack({ devEui: EUI_SENSOR, fCnt: 10, object: obj }),
                    '?event=up');
  comprueba('el mismo uplink reenviado por el webhook es duplicado', r.action === 'deduplicated',
            JSON.stringify(r));
  r = await webhook('chirpstack', C.tokLw,
                    chirpstack({ devEui: EUI_SENSOR, fCnt: 10, data: 'BAUG', object: { temperature: 19 } }),
                    '?event=up');
  comprueba('mismo fCnt con otros bytes (fCnt a 0 tras un join) es un uplink nuevo',
            r.action === 'data', JSON.stringify(r));
  const nMuestras = (await enCliente(
    `SELECT count(*)::int n FROM telemetry_samples s JOIN nodes n ON n.id = s.node_id
      WHERE n.dev_eui = $1`, [EUI_SENSOR]))[0].n;
  comprueba('dos muestras, no tres', nMuestras === 2, nMuestras);

  r = await webhook('chirpstack', C.tokLw, { deviceInfo: { devEui: EUI_SENSOR } }, '?event=join');
  comprueba('un evento que no es uplink se acepta sin guardar nada', r.status === 200 &&
            r.action === 'ignored', JSON.stringify(r));

  // -------------------------------------------------------------------
  console.log('\n[3] The Things Stack: decoded_payload');
  r = await webhook('ttn', C.tokLw, ttn({ devEui: EUI_SENSOR, fCnt: 11, frm: 'AQI=',
                                          decoded: { temperature: 22.0, co2: 612 } }));
  comprueba('se acepta (DevEUI en mayusculas se normaliza)', r.status === 200 && r.action === 'data',
            JSON.stringify(r));
  st = (await enCliente(
    `SELECT s.state, s.last_rssi_dbm FROM nodes n JOIN node_state s ON s.node_id = n.id
      WHERE n.dev_eui = $1`, [EUI_SENSOR]))[0];
  comprueba('actualiza los canales que trae y conserva los demas',
            st.state.canales.co2.valor === 612 && st.state.canales.temperature.valor === 22 &&
            st.state.canales.humidity.valor === 63, JSON.stringify(st.state.canales));
  comprueba('RSSI del mejor gateway de rx_metadata', st.last_rssi_dbm === -88, st.last_rssi_dbm);
  r = await webhook('ttn', C.tokLw, { end_device_ids: { dev_eui: EUI_SENSOR }, join_accept: {} });
  comprueba('un join_accept se ignora', r.action === 'ignored', JSON.stringify(r));

  // -------------------------------------------------------------------
  console.log('\n[4] Nodo propio con el formato de canales del firmware');
  // [flags][canal][tipo][valor]: canal 1 TEMPERATURE -12,5 C, canal 2 COUNTER 4.000.000.000
  const datacore = Buffer.from('000110' + '83ff' + '0203' + '00286bee', 'hex').toString('base64');
  r = await webhook('chirpstack', C.tokLw, chirpstack({ devEui: EUI_PROPIO, fCnt: 1, data: datacore }),
                    '?event=up');
  comprueba('se decodifica en la plataforma', r.action === 'data' && r.items === 2, JSON.stringify(r));
  st = (await enCliente(
    `SELECT s.state FROM nodes n JOIN node_state s ON s.node_id = n.id WHERE n.dev_eui = $1`,
    [EUI_PROPIO]))[0];
  comprueba('con los mismos valores que la autoprueba del firmware',
            st.state.canales['1'].valor === -12.5 && st.state.canales['2'].valor === 4000000000,
            JSON.stringify(st.state.canales));
  r = await webhook('chirpstack', C.tokLw,
                    chirpstack({ devEui: EUI_PROPIO, fCnt: 2, data: Buffer.from('00017f00', 'hex').toString('base64') }),
                    '?event=up');
  comprueba('un tipo desconocido: 400', r.status === 400, JSON.stringify(r));

  // -------------------------------------------------------------------
  console.log('\n[5] Sin codec en el servidor de red');
  r = await webhook('chirpstack', C.tokLw, chirpstack({ devEui: EUI_SIN_CODEC, fCnt: 5, data: 'CgsM' }),
                    '?event=up');
  comprueba('se acepta y se avisa', r.status === 200 && r.items === 0 && /codec/.test(r.warning || ''),
            JSON.stringify(r));
  const crudo = (await enCliente(
    `SELECT s.payload FROM telemetry_samples s JOIN nodes n ON n.id = s.node_id
      WHERE n.dev_eui = $1`, [EUI_SIN_CODEC]))[0];
  comprueba('el payload crudo se guarda igualmente', crudo && crudo.payload.hex === '0a0b0c' &&
            crudo.payload.sin_codec === true, JSON.stringify(crudo));

  // -------------------------------------------------------------------
  console.log('\n[6] Quien es: la credencial y el DevEUI, nunca el cuerpo');
  r = await webhook('chirpstack', C.tokLw, chirpstack({ devEui: 'ffffffffffffffff', fCnt: 1 }),
                    '?event=up');
  comprueba('un DevEUI no dado de alta: 404', r.status === 404, JSON.stringify(r));
  r = await webhook('chirpstack', C.tokMalla, chirpstack({ devEui: EUI_SENSOR, fCnt: 99 }),
                    '?event=up');
  comprueba('con la credencial de la red de la malla: 409', r.status === 409, JSON.stringify(r));
  r = await webhook('chirpstack', 'token-inventado', chirpstack({ devEui: EUI_SENSOR, fCnt: 99 }),
                    '?event=up');
  comprueba('sin credencial valida: 401', r.status === 401, JSON.stringify(r));
  r = await webhook('loriot', C.tokLw, {}, '');
  comprueba('proveedor desconocido: 404', r.status === 404, JSON.stringify(r));
  r = await webhook('chirpstack', C.tokLw, chirpstack({ devEui: EUI_SENSOR, fCnt: 3, data: '%%%' }),
                    '?event=up');
  comprueba('datos que no son base64: 400', r.status === 400, JSON.stringify(r));
  const log = await enCliente(
    `SELECT count(*) FILTER (WHERE accepted)::int si, count(*) FILTER (WHERE NOT accepted)::int no
       FROM uplink_log WHERE body ? 'lorawan'`);
  comprueba('cada uplink deja rastro en el registro, aceptado o no',
            log[0].si >= 6 && log[0].no >= 1, JSON.stringify(log[0]));

  // -------------------------------------------------------------------
  console.log('\n[7] Lo que ve el panel');
  const vista = await api('GET', '/api/nodes/1/datos?network=campo-lw');
  comprueba('los canales con nombre, ordenados', Array.isArray(vista.canales) &&
            vista.canales.map((x) => x.canal).join(',') ===
              'battery.low,battery.voltage,co2,humidity,temperature',
            JSON.stringify(vista.canales && vista.canales.map((x) => x.canal)));
  const ficha = await api('GET', '/api/nodes/1?network=campo-lw');
  comprueba('la ficha trae el DevEUI', ficha.node && ficha.node.dev_eui === EUI_SENSOR &&
            ficha.node.network_kind === 'lorawan', JSON.stringify(ficha.node && ficha.node.dev_eui));

  // -------------------------------------------------------------------
  console.log('\n[8] Limpieza');
  await limpia();
  const resto = await pg.control('SELECT count(*)::int n FROM tenants WHERE slug = $1', [SLUG]);
  comprueba('el cliente de prueba se ha borrado en cascada', resto.rows[0].n === 0);

  console.log('\n%s  %d comprobaciones, %d fallos\n',
              fallos ? '✗ LA ENTRADA LORAWAN HA CAMBIADO DE COMPORTAMIENTO' : '✓ entrada LoRaWAN verificada',
              ok + fallos, fallos);
  await pg.close();
  process.exit(fallos ? 1 : 0);
})().catch(async (err) => {
  console.error('\n[test] error inesperado:', err.message);
  console.error(err.stack);
  try { await limpia(); await pg.close(); } catch { /* nada que hacer */ }
  process.exit(1);
});
