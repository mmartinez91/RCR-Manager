'use strict';
// =====================================================================
// Entrada LoRaWAN estandar: webhooks del servidor de red.
//
//   POST /api/t/<cliente>/lorawan/chirpstack   (integracion HTTP, ChirpStack v4)
//   POST /api/t/<cliente>/lorawan/ttn          (webhook, The Things Stack v3)
//   X-RCR-Token: <credencial de ingesta de una red de tipo 'lorawan'>
//
// En LoRaWAN la plataforma no habla con la radio. El servidor de red ya ha
// deduplicado lo que oyeron varios gateways, ha comprobado el MIC y el
// contador de tramas, y nos reenvia el uplink. Lo que queda aqui es:
//
//  1. Quien es: la CREDENCIAL dice de que cliente y de que red (igual que en
//     la malla: nunca el cuerpo). El DevEUI dice que dispositivo dentro de
//     esa red. Un DevEUI no dado de alta se rechaza: aceptarlo seria
//     inventarse un nodo con lo que diga el cuerpo.
//  2. Que dice: segun el perfil del dispositivo, o los valores que ya
//     decodifico el servidor de red con su codec (lorawan-objeto), o nuestro
//     formato de canales (lorawan-datacore).
//  3. Guardarlo igual que un MSG_DATA de la malla (ingest.guardaElementos):
//     el mismo panel, la misma API, el mismo historico.
//
// Las dos integraciones permiten anadir cabeceras propias al webhook, y por
// eso la credencial viaja igual que la de un router de la malla.
// =====================================================================
const pg = require('./pg');
const DC = require('./datacore');
const D = require('./decoders');
const { guardaElementos, cuenta, registraRechazo } = require('./ingest');

// El payload de aplicacion mas largo de LoRaWAN EU868 es de 222 B (DR5..7);
// se deja margen para otras regiones sin aceptar cualquier cosa.
const PAYLOAD_MAX = 242;
const MAX_CANALES_OBJETO = 32;

function eui(v) {
  if (typeof v !== 'string') return null;
  const s = v.replace(/[-:\s]/g, '').toLowerCase();
  return /^[0-9a-f]{16}$/.test(s) ? s : null;
}

// base64 estricto -> Buffer, o null. Vacio es valido (uplink sin datos).
function deBase64(v) {
  if (v === undefined || v === null || v === '') return Buffer.alloc(0);
  if (typeof v !== 'string' || !/^[A-Za-z0-9+/]*={0,2}$/.test(v) || v.length % 4 !== 0) return null;
  const b = Buffer.from(v, 'base64');
  return b.length <= PAYLOAD_MAX ? b : null;
}

const entero = (v) => (Number.isInteger(v) && v >= 0 ? v : null);

// ---------------------------------------------------------------------
// Normalizacion por proveedor -> { devEui, fCnt, fPort, datos, objeto, gateways }
// o { ignorar: motivo } para lo que no es un uplink.
// ---------------------------------------------------------------------
const PROVEEDORES = {
  // ChirpStack v4, integracion HTTP: el tipo de evento va en ?event=
  // (up, join, status, ack, txack, log, location, integration).
  chirpstack(b, query) {
    const evento = String((query && query.event) || 'up');
    if (evento !== 'up') return { ignorar: `evento ${evento}` };
    const di = b.deviceInfo || {};
    return {
      devEui: eui(di.devEui),
      fCnt: entero(b.fCnt),
      fPort: entero(b.fPort),
      datos: deBase64(b.data),
      objeto: b.object && typeof b.object === 'object' ? b.object : null,
      gateways: (Array.isArray(b.rxInfo) ? b.rxInfo : []).map((g) => ({
        id: g && typeof g.gatewayId === 'string' ? g.gatewayId.slice(0, 40) : null,
        rssi: D.num(g && g.rssi, -200, 20),
        snr: D.num(g && g.snr, -100, 100),
      })),
    };
  },

  // The Things Stack v3: un uplink trae uplink_message; los demas mensajes
  // del webhook (join_accept, downlink_*, location_solved...) no.
  ttn(b) {
    const up = b.uplink_message;
    if (!up || typeof up !== 'object') return { ignorar: 'no es un uplink' };
    const ids = b.end_device_ids || {};
    return {
      devEui: eui(ids.dev_eui),
      fCnt: entero(up.f_cnt === undefined ? 0 : up.f_cnt),
      fPort: entero(up.f_port),
      datos: deBase64(up.frm_payload),
      objeto: up.decoded_payload && typeof up.decoded_payload === 'object'
        ? up.decoded_payload : null,
      gateways: (Array.isArray(up.rx_metadata) ? up.rx_metadata : []).map((g) => {
        const gid = (g && g.gateway_ids) || {};
        return {
          id: String(gid.eui || gid.gateway_id || '').slice(0, 40) || null,
          rssi: D.num(g && (g.rssi !== undefined ? g.rssi : g.channel_rssi), -200, 20),
          snr: D.num(g && g.snr, -100, 100),
        };
      }),
    };
  },
};

// ---------------------------------------------------------------------
// Valores ya decodificados por el servidor de red -> elementos de canal.
// Cada hoja numerica (o booleana) es un canal, con la ruta como nombre:
// {"temperature": 21.4, "battery": {"voltage": 3.6}} -> "temperature",
// "battery.voltage". Los textos y las listas no se guardan como canal: no
// hay forma honesta de dibujarlos como una serie.
// ---------------------------------------------------------------------
function aplana(obj, prefijo = '', out = [], profundidad = 0) {
  for (const [k, v] of Object.entries(obj)) {
    if (out.length >= MAX_CANALES_OBJETO) break;
    const nombre = (prefijo ? `${prefijo}.${k}` : k).slice(0, 40);
    if (typeof v === 'number' && Number.isFinite(v)) {
      out.push({ canal: nombre, tipo: 'OBJETO', valor: v, unidad: '' });
    } else if (typeof v === 'boolean') {
      out.push({ canal: nombre, tipo: 'OBJETO', valor: v ? 1 : 0, unidad: '' });
    } else if (v && typeof v === 'object' && !Array.isArray(v) && profundidad < 3) {
      aplana(v, nombre, out, profundidad + 1);
    }
  }
  return out;
}

// ---------------------------------------------------------------------
// Punto de entrada. Devuelve {status, body}. Los fallos de base de datos al
// procesar se traducen a 503, pero un cuerpo con forma inesperada PUEDE hacer
// lanzar a la normalizacion: la ruta de index.js lo captura.
//
// El proveedor llega de la URL. Object.hasOwn y no PROVEEDORES[proveedor] a
// secas: con 'valueOf', '__proto__' o 'hasOwnProperty' la busqueda devolvia lo
// heredado de Object.prototype, la guarda lo daba por bueno y la llamada
// lanzaba un TypeError que tumbaba el proceso.
// ---------------------------------------------------------------------
async function handleUplink(proveedor, body, query, ctx) {
  const normaliza = Object.hasOwn(PROVEEDORES, proveedor) ? PROVEEDORES[proveedor] : null;
  if (!normaliza) {
    return { status: 404, body: { error: 'proveedor desconocido: chirpstack | ttn' } };
  }
  if (!body || typeof body !== 'object') {
    return { status: 400, body: { error: 'cuerpo JSON ausente' } };
  }
  const n = normaliza(body, query);
  if (n.ignorar) {
    // 200 a proposito: un 4xx haria que el servidor de red lo reintentara o
    // diera la integracion por rota por algo que simplemente no nos importa.
    return { status: 200, body: { ok: true, action: 'ignored', reason: n.ignorar } };
  }
  if (!n.devEui || n.datos === null || n.fCnt === null) {
    await registraRechazo(ctx, { lorawan: proveedor, body }, 'uplink LoRaWAN mal formado');
    return { status: 400, body: {
      error: 'uplink mal formado: hace falta DevEUI de 16 hex, fCnt y datos en base64' } };
  }
  if (!ctx.networkId) {
    await registraRechazo(ctx, { lorawan: proveedor, devEui: n.devEui },
                          'credencial LoRaWAN sin red');
    return { status: 409, body: {
      error: 'la credencial no esta ligada a una red. Emite una credencial de la red LoRaWAN' } };
  }

  try {
    return await pg.withTenant(ctx.tenantId, (t) => procesa(t, proveedor, n, body, ctx));
  } catch (err) {
    console.error('[lorawan] fallo procesando %s de %s: %s', proveedor, ctx.tenantSlug, err.message);
    return { status: 503, body: { error: 'error interno al procesar el uplink' } };
  }
}

async function procesa(t, proveedor, n, body, ctx) {
  const red = await t.one(
    'SELECT id, slug, kind, archived_at FROM networks WHERE id = $1', [ctx.networkId]);
  const log = (nodeAddr, aceptado, motivo) => t.query(
    `INSERT INTO uplink_log (tenant_id, network_id, received_at, node_addr, gateway_addr,
                             msg_type, msg_id, transport, accepted, reject_reason, body)
     VALUES ($1,$2,now(),$3,NULL,NULL,$4,'http',$5,$6,$7::jsonb)`,
    [ctx.tenantId, ctx.networkId, nodeAddr, n.fCnt, aceptado, motivo,
     JSON.stringify({ lorawan: proveedor, devEui: n.devEui, fCnt: n.fCnt, fPort: n.fPort,
                      gateways: n.gateways.length, body })]);

  if (!red || red.archived_at) {
    await log(null, false, 'red archivada');
    await cuenta(t, ctx.tenantId, 'rejected');
    return { status: 410, body: { error: 'esa red esta archivada' } };
  }
  if (red.kind !== 'lorawan') {
    // Una credencial de la malla usada para LoRaWAN: los DevEUI no tienen
    // sentido en esa red, y mezclar las dos cosas es un error de configuracion.
    await log(null, false, `credencial de una red ${red.kind}`);
    await cuenta(t, ctx.tenantId, 'rejected');
    return { status: 409, body: {
      error: `la credencial es de la red "${red.slug}", que es ${red.kind} y no lorawan` } };
  }

  const nodo = await t.one(
    `SELECT n.*, COALESCE(p.decoder, 'lorawan-objeto') AS decoder
       FROM nodes n LEFT JOIN device_profiles p ON p.id = n.profile_id
      WHERE n.network_id = $1 AND n.dev_eui = $2`, [red.id, n.devEui]);
  await log(nodo ? nodo.node_addr : null, !!nodo, nodo ? null : 'DevEUI no dado de alta');
  await cuenta(t, ctx.tenantId, nodo ? 'uplinks' : 'rejected');
  if (!nodo) {
    // Misma respuesta para "no existe" y "es de otro cliente": ver ingest.js.
    return { status: 404, body: { error: `DevEUI ${n.devEui} no dado de alta en esta red` } };
  }

  // El servidor de red ya deduplico los gateways; lo que puede repetirse es
  // el propio webhook (reintento tras un timeout). fCnt + contenido, en una
  // ventana corta: el fCnt vuelve a 0 tras un join, y el mismo fCnt con
  // otros bytes despues de reunirse es un uplink nuevo.
  const hex = n.datos.toString('hex');
  await t.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`lorawan:${nodo.id}:${n.fCnt}`]);
  const dup = await t.one(
    `SELECT 1 AS si FROM telemetry_samples
      WHERE tenant_id = $1 AND node_id = $2 AND ts > now() - interval '10 minutes'
        AND payload->>'kind' = 'datos' AND payload->>'fcnt' = $3 AND payload->>'hex' = $4
      LIMIT 1`, [ctx.tenantId, nodo.id, String(n.fCnt), hex]);
  if (dup) return { status: 200, body: { ok: true, action: 'deduplicated' } };

  // --- que dice ----------------------------------------------------------
  let elementos;
  let sinCodec = false;
  if (nodo.decoder === 'lorawan-datacore') {
    const d = DC.decodificaDatos(hex, PAYLOAD_MAX);
    if (d.error) return { status: 400, body: { error: 'payload datacore: ' + d.error } };
    elementos = d.elementos;
  } else {
    elementos = n.objeto ? aplana(n.objeto) : [];
    // Sin codec en el servidor de red no hay valores: se guarda el payload
    // crudo igualmente (es la prueba de que el dispositivo vive) y se dice.
    sinCodec = !n.objeto;
  }

  // --- senal de vida -----------------------------------------------------
  const mejor = n.gateways.filter((g) => g.rssi != null)
    .sort((a, b) => b.rssi - a.rssi)[0] || null;
  await t.query(
    `INSERT INTO node_state (node_id, tenant_id, last_seen, last_rssi_dbm, last_msg_id)
     VALUES ($1,$2,now(),$3,$4)
     ON CONFLICT (node_id) DO UPDATE SET
       last_seen = now(), last_rssi_dbm = EXCLUDED.last_rssi_dbm,
       last_msg_id = EXCLUDED.last_msg_id, updated_at = now()`,
    [nodo.id, ctx.tenantId, mejor ? Math.round(mejor.rssi) : null, n.fCnt]);
  if (nodo.status === 'planned') {
    await t.query(
      `UPDATE nodes SET status = 'active', activated_at = now(), updated_at = now()
        WHERE id = $1 AND status = 'planned'`, [nodo.id]);
  }

  await guardaElementos(t, ctx.tenantId, nodo.id, null,
                        mejor ? mejor.rssi : null, mejor ? mejor.snr : null, elementos, {
                          lorawan: proveedor, fcnt: n.fCnt, fport: n.fPort, hex,
                          gateways: n.gateways.length, gateway: mejor ? mejor.id : null,
                          sin_codec: sinCodec,
                        });
  return { status: 200, body: {
    ok: true, action: 'data', items: elementos.length,
    ...(sinCodec ? { warning: 'el servidor de red no decodifico el payload (sin codec): ' +
                              'se guarda en crudo, sin canales' } : {}),
  } };
}

module.exports = { handleUplink, PROVEEDORES, aplana, eui };
